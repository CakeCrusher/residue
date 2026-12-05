"""Cache the pinned public Clairic Flash release on Modal without a GPU."""

import modal

MODEL_ID = "Cloudflare/clairic-flash"
REVISION = "36ad68b999560f56b57ef16a22180f8cb83c6d77"
VOLUME = "residue-clairic-study-v1"
MODEL_PATH = "/study/models/clairic-flash"

app = modal.App("residue-study-stage")
volume = modal.Volume.from_name(VOLUME, create_if_missing=True)
image = modal.Image.debian_slim(python_version="3.12").pip_install(
    "huggingface_hub==1.18.0", "hf-xet"
)


@app.function(image=image, volumes={"/study": volume}, timeout=2400, memory=4096, cpu=2, max_containers=1)
def stage():
    import hashlib
    import json
    import os
    from pathlib import Path
    from huggingface_hub import snapshot_download

    os.environ["HF_HUB_DISABLE_PROGRESS_BARS"] = "1"
    target = Path(MODEL_PATH)
    target.mkdir(parents=True, exist_ok=True)
    snapshot_download(MODEL_ID, revision=REVISION, local_dir=target, max_workers=6)
    shards = sorted(target.glob("*.safetensors"))
    if len(shards) < 2 or not (target / "clair_head.safetensors").is_file():
        raise RuntimeError("Incomplete Flash checkpoint")
    record = {
        "repo": MODEL_ID,
        "revision": REVISION,
        "weight_bytes": sum(path.stat().st_size for path in shards),
        "weight_files": {p.name: p.stat().st_size for p in shards},
        "configuration_sha256": hashlib.sha256((target / "config.json").read_bytes()).hexdigest(),
    }
    (target / "study-revision.json").write_text(json.dumps(record, indent=2) + "\n")
    volume.commit()
    return record


@app.local_entrypoint()
def main():
    import json
    print(json.dumps(stage.remote()))
