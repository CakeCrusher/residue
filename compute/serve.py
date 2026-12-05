"""A CPU gateway authorizes catalog-only requests before starting a single GPU."""
import modal
from compute.runtime import REVISION, VOLUME, flash_image

app = modal.App('residue-sequence-localizer')
volume = modal.Volume.from_name(VOLUME)
usage = modal.Dict.from_name('residue-sequence-demo-allowance-v1', create_if_missing=True)
secret = modal.Secret.from_name('residue-sequence-gateway-v1')
# Reserve a bounded serving window for an active conversation. Follow-up
# questions share it. Slots already consumed by the original gateway still count.
LIFETIME_WINDOWS = 48
WINDOW_SECONDS = 90
CATALOG = ('P42212', 'P00918', 'P01308', 'P0DP23')
MODEL_DIR = '/study/models/clairic-flash'
SELECTION = '/study/serving/selected.json'


def catalog_image():
    return (modal.Image.debian_slim(python_version='3.12').pip_install('fastapi[standard]>=0.115,<1')
            .add_local_python_source('compute')
            .add_local_dir('structures/sources', '/catalog', ignore=['*.pdb', '*.sifts.json', '*.residues.json']))


@app.cls(image=flash_image().add_local_python_source('compute', 'training'), gpu='H100',
         volumes={'/study': volume}, timeout=75, startup_timeout=180, scaledown_window=240,
         max_containers=1, cpu=3, memory=32768, retries=0)
class Predictor:
    @modal.enter()
    def load(self):
        import json
        from functools import lru_cache
        from pathlib import Path
        from training.inference import Localizer
        spec = json.loads(Path(SELECTION).read_text())
        if spec['revision'] != REVISION:
            raise ValueError('Unexpected base model release')
        checkpoint = Path(spec['checkpoint']).resolve(strict=True)
        if not checkpoint.is_relative_to(Path('/study/runs').resolve(strict=True)):
            raise ValueError('Unknown checkpoint')
        if spec['kind'] == 'refined':
            from training.refine_service import RefinedLocalizer
            engine = RefinedLocalizer.load(MODEL_DIR, checkpoint)
            # The question encoder and trained readout still run on every new
            # question. The frozen sequence representation is question-independent.
            engine.extractor.sequence = lru_cache(maxsize=len(CATALOG))(engine.extractor.sequence)
        elif spec['kind'] == 'lora':
            engine = Localizer.load(MODEL_DIR, checkpoint)
        else:
            raise ValueError('Unknown localizer')
        self.engine, self.version = engine, spec['version']

    @modal.method()
    def prepare(self, sequence):
        if hasattr(self.engine, 'extractor'):
            self.engine.extractor.sequence(sequence)

    @modal.method()
    def predict(self, protein_id, sequence, question, visual=False):
        options = {'visual': True} if visual and hasattr(self.engine, 'extractor') else {}
        result = self.engine.predict(protein_id, sequence, question, **options)
        return {'protein_id':protein_id, **result, 'model_version':self.version,
                'coordinate_system':'uniprot_1_based_inclusive'}


@app.function(image=catalog_image(), secrets=[secret], timeout=105, max_containers=1,
              scaledown_window=240, cpu=0.125, memory=256)
@modal.concurrent(max_inputs=1)
@modal.asgi_app()
def gateway():
    import hashlib
    import hmac
    import json
    import os
    import time
    from pathlib import Path
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse

    service = FastAPI(openapi_url=None, docs_url=None, redoc_url=None)
    canonical = {pid:json.loads((Path('/catalog') / f'{pid}.json').read_text())['sequence']['value'] for pid in CATALOG}
    credential = 'Bearer ' + os.environ['TUNED_SECRET']
    checkpoint_tag = os.environ['SERVING_VERSION']

    async def reserve_window():
        bucket = int(time.time()) // WINDOW_SECONDS
        window = f'serving-window-{bucket}'
        if await usage.get.aio(window):
            return True
        cursor = await usage.get.aio('cursor', 0)
        for slot in range(cursor, LIFETIME_WINDOWS):
            if await usage.put.aio(f'gpu-slot-{slot}', True, skip_if_exists=True):
                await usage.put.aio('cursor', slot + 1)
                await usage.put.aio(window, True)
                return True
        return False

    @service.post('/')
    async def predict(request: Request):
        if not hmac.compare_digest(request.headers.get('authorization','').encode(), credential.encode()):
            return JSONResponse({'error':'Unauthorized'}, status_code=401)
        if request.headers.get('content-type','').split(';')[0] != 'application/json':
            return JSONResponse({'error':'JSON required'},status_code=415)
        blob = bytearray()
        async for part in request.stream():
            if len(blob) + len(part) > 4500:
                return JSONResponse({'error':'Request is too large'},status_code=413)
            blob.extend(part)
        try:
            body=json.loads(blob)
            if body.get('prepare') is True:
                pid = body['protein_id']
                if pid not in canonical:
                    raise ValueError('Unknown protein')
                if not await reserve_window():
                    return JSONResponse({'error':'Sequence-model demo allowance reached'}, status_code=429)
                if await usage.put.aio('prepare-' + str(int(time.time()) // 45), True, skip_if_exists=True):
                    await Predictor().prepare.spawn.aio(canonical[pid])
                return {'preparing': True}
            pid, sequence, question=body['protein_id'],body['sequence'],body['question']
            visual = body.get('visual', False)
            if not isinstance(pid,str) or pid not in canonical or sequence!=canonical[pid] or not isinstance(question,str) or not 1 <= len(question.strip()) <= 600:
                raise ValueError('Invalid catalog request')
            if not isinstance(visual, bool):
                raise ValueError('Invalid decoding mode')
        except (ValueError,TypeError,KeyError,AttributeError):
            return JSONResponse({'error':'Invalid catalog request'},status_code=400)
        question = question.strip()
        digest = hashlib.sha256((checkpoint_tag+'\0'+pid+'\0'+question).encode()).hexdigest()
        strict_key = 'cache-' + digest
        key = ('visual-' + digest) if visual else strict_key
        cached = await usage.get.aio(key)
        if cached is not None:
            return cached
        if visual:
            strict = await usage.get.aio(strict_key)
            if strict and strict['spans']:
                return {**strict, 'selection': 'standard'}
        if not await reserve_window():
            return JSONResponse({'error':'Sequence-model demo allowance reached'},status_code=429)
        result=await Predictor().predict.remote.aio(pid,sequence,question,visual)
        if result.get('model_version') != checkpoint_tag:
            return JSONResponse({'error':'The model version is changing'},status_code=503)
        await usage.put.aio(key,result)
        if visual:
            standard = {k:v for k,v in result.items() if k != 'selection'}
            if result.get('selection') == 'best_available':
                standard['spans'] = []
            await usage.put.aio(strict_key, standard)
        return result
    return service
