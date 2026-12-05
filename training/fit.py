"""One-GPU supervised training. The only training input is train.jsonl.gz."""

from __future__ import annotations

import itertools
import json
import random
from dataclasses import asdict
from importlib.metadata import version
from pathlib import Path

from .checkpoints import latest_checkpoint, open_checkpoint, save_checkpoint
from .data import SplitData
from .localization import PROMPT_VERSION
from .storage import bind_run, run_lock, write_json


def seed_torch(seed):
    import torch
    random.seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)


def train(data_dir, model_dir, output_dir, *, limit=256, seed=17, epochs=1, grad_accum=4,
          lr=0.0003, rank=16, window=1024, halo=64, max_steps=None, save_every=8, resume=False,
          device="cuda", depth=1, attention=False, balanced_loss=False):
    from .model import FlashTagger, ModelConfig

    seed_torch(seed)
    data = SplitData(data_dir, "train", limit, seed)
    model = FlashTagger.load(model_dir, ModelConfig(rank=rank, window=window, halo=halo, depth=depth,
                                                    attention=attention, balanced_loss=balanced_loss), device)
    return fit(model, data, output_dir, epochs=epochs, grad_accum=grad_accum, lr=lr,
               max_steps=max_steps, save_every=save_every, resume=resume)


def fit(model, data, output_dir, *, epochs, grad_accum, lr, max_steps, save_every, resume):
    import torch
    from safetensors.torch import load_file

    if data.split != "train" or not data.count:
        raise ValueError("training requires a nonempty train split")
    if min(epochs, grad_accum, save_every) < 1 or not 0 < lr < 1 or (max_steps is not None and max_steps < 1):
        raise ValueError("invalid training size, update limit, checkpoint interval or learning rate")
    out = Path(output_dir)
    parameters = list(model.parameters().values())
    optimizer = torch.optim.AdamW(parameters, lr=lr, weight_decay=0.0)
    identity = {"format": 1, "repo": model.repo, "revision": model.revision, "prompt_version": PROMPT_VERSION,
                "data": data.manifest(), "model": asdict(model.config), "epochs": epochs,
                "grad_accum": grad_accum, "lr": lr, "loss_weights": list(model.LOSS_WEIGHTS),
                "torch": str(torch.__version__), "transformers": version("transformers")}
    with run_lock(out):
        bind_run(out, identity, resume)
        progress = {"step": 0, "rows_seen": 0, "input_residues": 0, "rows_by_source": {}, "loss_sum": 0.0,
                    "empty_gold_rows": 0, "multiple_span_rows": 0}
        last = latest_checkpoint(out)
        if last:
            path, _ = open_checkpoint(last, repo=model.repo, revision=model.revision)
            model.load_adapter(load_file(str(path / "adapter.safetensors")))
            state = torch.load(path / "training.pt", map_location="cpu", weights_only=True)
            optimizer.load_state_dict(state["optimizer"])
            torch.set_rng_state(state["rng"])
            if model.device.type == "cuda":
                torch.cuda.set_rng_state(state["cuda_rng"], model.device)
            progress = state["progress"]
        planned = epochs * data.count
        while progress["rows_seen"] < planned and (max_steps is None or progress["step"] < max_steps):
            epoch, skip = divmod(progress["rows_seen"], data.count)
            stream = itertools.islice(data.rows(epoch), skip, None)
            while batch := list(itertools.islice(stream, grad_accum)):
                optimizer.zero_grad(set_to_none=True)
                loss = 0.0
                for example in batch:
                    loss += model.backward_example(example, 1.0 / len(batch))
                torch.nn.utils.clip_grad_norm_(parameters, 1.0, error_if_nonfinite=True)
                optimizer.step()
                progress["step"] += 1
                progress["loss_sum"] += loss
                progress["rows_seen"] += len(batch)
                for example in batch:
                    counts = progress["rows_by_source"]
                    counts[example.source] = counts.get(example.source, 0) + 1
                    progress["input_residues"] += len(example.sequence)
                    progress["empty_gold_rows"] += not example.spans
                    progress["multiple_span_rows"] += len(example.spans) > 1
                step = progress["step"]
                stopping = progress["rows_seen"] == planned or step == max_steps
                if step == 1 or step % save_every == 0 or stopping:
                    print(json.dumps({"step": step, "rows": progress["rows_seen"],
                                      "batch_loss": loss / len(batch)}), flush=True)
                if step % save_every == 0 or stopping:
                    last = save_checkpoint(out, model, optimizer, progress, run_identity=identity)
                if stopping:
                    break
        result = {"checkpoint": str(last), **progress, "planned_rows": planned, "data": data.manifest(),
                  "average_loss": progress["loss_sum"] / progress["rows_seen"],
                  "trainable_parameters": sum(p.numel() for p in parameters),
                  "lora_b_norms": {name: p.detach().norm().item() for name, p in model.parameters().items()
                                   if name.endswith(".b")}}
        write_json(out / "training_summary.json", result)
        return result
