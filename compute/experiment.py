"""Bounded Modal jobs for the protein-span study. Outputs persist on the study volume."""

import os
import modal

with_native = os.environ.get("RESIDUE_NATIVE") == "1"
app = modal.App("residue-flash-native" if with_native else "residue-flash-experiment")
volume = modal.Volume.from_name("residue-clairic-study-v1")
release = "36ad68b999560f56b57ef16a22180f8cb83c6d77"
requirements = f"https://huggingface.co/Cloudflare/clairic-flash/resolve/{release}/requirements.txt"
core = (
    modal.Image.from_registry("nvidia/cuda:13.0.2-cudnn-devel-ubuntu24.04", add_python="3.12")
    .uv_pip_install("torch==2.13.0", "transformers==5.10.2", "accelerate>=1.13.0,<2", "huggingface_hub>=1.18,<2",
                 "safetensors>=0.8,<1", "einops", "tomlkit")
    .env({"HF_HUB_OFFLINE": "1", "TOKENIZERS_PARALLELISM": "false",
          "PYTHONUNBUFFERED": "1", "PYTORCH_ALLOC_CONF": "expandable_segments:True"})
)
image = core.run_commands(f"python -m pip install -r {requirements}") if with_native else core


@app.function(image=image, timeout=240, max_containers=1)
def check_image():
    import torch
    import transformers
    return {"torch": str(torch.__version__), "transformers": str(transformers.__version__)}


def execute(arguments):
    import json
    import os
    import subprocess
    import sys
    import time
    from pathlib import Path

    if not arguments:
        raise ValueError("Empty training command")
    if arguments[0] in {"refine", "refine_cache", "refine_train", "refine_eval", "refine_run"}:
        module, cli = "training." + arguments[0], arguments[1:]
    elif arguments[0] in {"self-check", "train", "evaluate", "predict", "inspect"}:
        module, cli = "training.run", arguments
    else:
        raise ValueError("Unsupported training command")
    os.chdir("/root")
    start = time.time()
    try:
        proc = subprocess.run([sys.executable, "-u", "-m", module, *cli])
        return proc.returncode
    finally:
        ledger = Path("/study/runs/ledger")
        ledger.mkdir(parents=True, exist_ok=True)
        (ledger / f"{modal.current_function_call_id()}.json").write_text(json.dumps(
            {"started_unix": start, "finished_unix": time.time(), "argv": arguments,
             "app_id": app.app_id, "gpu": "H100"}, indent=2))
        volume.commit()


@app.function(image=image.add_local_dir(os.environ.get("RESIDUE_TRAINING_SRC", "training"), "/root/training",
                                       ignore=["**/__pycache__/**"]),
              gpu="H100", volumes={"/study": volume}, cpu=4, memory=32768,
              timeout=7200, max_containers=1, retries=0)
def paired_job(arguments):
    if arguments[0] == "probe":
        from training.model import FlashTagger, ModelConfig
        tagger = FlashTagger.load("/study/models/clairic-flash", ModelConfig())
        print("Loaded the complete Flash checkpoint. Unchanged head:", tagger.predict(arguments[1], arguments[2], adapted=False), flush=True)
        return 0
    return execute(arguments)


@app.local_entrypoint()
def main(task: str = "prepare", args: str = "[]"):
    import json
    if task == "prepare":
        print(check_image.remote())
    elif task in {"paired", "native"}:
        job = paired_job
        code = job.remote(json.loads(args))
        if code:
            raise SystemExit(code)
    else:
        raise ValueError(task)
