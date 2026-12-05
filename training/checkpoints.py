"""Immutable, atomically published adapter checkpoints for training and serving."""

from __future__ import annotations

import json
import os
import shutil
import tempfile
from pathlib import Path

from .localization import PROMPT_VERSION
from .release import REPO, REVISION, file_sha256
from .storage import write_json


def latest_checkpoint(run):
    checkpoints = [p for p in Path(run).glob("step-*") if p.is_dir() and p.name[5:].isdigit()]
    return max(checkpoints, key=lambda p: int(p.name[5:]), default=None)


def open_checkpoint(path, *, repo=REPO, revision=REVISION):
    path = Path(path)
    directory = path if (path / "adapter.json").is_file() else latest_checkpoint(path)
    if directory is None:
        raise FileNotFoundError(f"no adapter checkpoint in {path}")
    manifest = json.loads((directory / "adapter.json").read_text())
    if (manifest["format"], manifest["repo"], manifest["revision"], manifest["prompt_version"]) != (
        1, repo, revision, PROMPT_VERSION
    ):
        raise ValueError("incompatible adapter release or prompt version")
    if manifest["sha256"] != file_sha256(directory / "adapter.safetensors"):
        raise ValueError("adapter digest does not match its manifest")
    return directory, manifest


def save_checkpoint(directory, model, optimizer, progress, *, run_identity):
    import torch
    from safetensors.torch import save_file
    from dataclasses import asdict

    step = progress["step"]
    target = directory / f"step-{step:08d}"
    temporary = Path(tempfile.mkdtemp(dir=directory, prefix=".checkpoint-"))
    try:
        weights = {k: p.detach().cpu().contiguous() for k, p in model.parameters().items()}
        adapter = temporary / "adapter.safetensors"
        save_file(weights, str(adapter))
        write_json(temporary / "adapter.json", {
            "format": 1, "repo": run_identity["repo"], "revision": run_identity["revision"],
            "prompt_version": PROMPT_VERSION, "config": asdict(model.config), "step": step,
            "trainable_parameters": sum(p.numel() for p in weights.values()),
            "adapter_bytes": adapter.stat().st_size, "sha256": file_sha256(adapter),
        })
        state = {"optimizer": optimizer.state_dict(), "rng": torch.get_rng_state(), "progress": progress}
        if model.device.type == "cuda":
            state["cuda_rng"] = torch.cuda.get_rng_state(model.device)
        torch.save(state, temporary / "training.pt")
        os.rename(temporary, target)
    finally:
        if temporary.exists():
            shutil.rmtree(temporary)
    write_json(directory / "latest.json", {"checkpoint": target.name, "step": step})
    return target
