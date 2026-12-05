"""Reproducible head-only fitting, iteration-set selection and checkpoint resumption."""

from __future__ import annotations

import json
import math
import random
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, replace
from importlib.metadata import version
from pathlib import Path

import torch
from safetensors.torch import load_file

from .checkpoints import latest_checkpoint, open_checkpoint, save_checkpoint
from .fit import seed_torch
from .metrics import score
from .refine_cache import FeatureCache, study_split
from .refine_head import (DECODERS, POINT_SET_DECODERS, RefineConfig, ResidueReadout, decode, form_names, forward, inputs,
                          letter_ids, loss_for_batch, targets)
from .refine_metrics import EndpointScores
from .release import REPO, REVISION
from .storage import bind_run, run_lock, write_json


class AdapterWeights:
    """Implement the existing checkpoint writer's named-tensor adapter interface."""

    def __init__(self, config, device):
        self.config = config
        self.device = torch.device(device)
        if self.device.type == "cuda" and not torch.cuda.is_bf16_supported():
            raise RuntimeError("the refined Flash readout requires a BF16-capable GPU")
        self.net = ResidueReadout(config).to(self.device)

    def parameters(self):
        return dict(self.net.named_parameters())

    def restore(self, path):
        tensors = load_file(str(path / "adapter.safetensors"), device="cpu")
        if any(not torch.isfinite(p).all().item() for p in tensors.values()):
            raise FloatingPointError("checkpoint contains nonfinite readout parameters")
        self.net.load_state_dict(tensors, strict=True)


class InputBank:
    def __init__(self, cache, examples, device, placement):
        sequences = sorted({r.sequence.upper() for r in examples})
        questions = sorted({r.question for r in examples})
        h = cache.spec.hidden
        self.bytes = (sum(map(len, sequences)) * 2 + len(questions)) * h * 2
        self.device = torch.device(device)
        if placement == "auto":
            room = (min(torch.cuda.mem_get_info(self.device)[0] * 0.4, 12 * 1024**3)
                    if self.device.type == "cuda" else 0)
            placement = "device" if self.bytes <= room else "cpu"
        if placement not in ("cpu", "device"):
            raise ValueError("place cached features on cpu, device or auto")
        destination = self.device if placement == "device" else torch.device("cpu")
        self.placement = str(destination)
        # Overlap remote volume opens, bound pending host tensors to eight, and keep
        # every device transfer on the trainer's main thread.
        def load(kind, values, pool):
            entries = {}
            started = time.monotonic()
            print(json.dumps({"stage": "cache_loading", "kind": kind, "total": len(values),
                              "to": self.placement}), flush=True)
            for start in range(0, len(values), 8):
                chunk = values[start:start + 8]
                pending = [pool.submit(cache.read, kind, value) for value in chunk]
                for value, future in zip(chunk, pending):
                    entries[value] = future.result().to(destination)
                if len(entries) % 128 == 0 or len(entries) == len(values):
                    print(json.dumps({"stage": "cache_loaded", "kind": kind, "done": len(entries),
                                      "total": len(values), "seconds": time.monotonic() - started}), flush=True)
            return entries

        with ThreadPoolExecutor(max_workers=4) as pool:
            self.seq = load("sequence", sequences, pool)
            self.q = load("question", questions, pool)
        self.letters = {s: letter_ids(s).to(destination) for s in sequences}

    def pack(self, sequences, questions):
        seq = [s.upper() for s in sequences]
        return inputs([self.seq[s] for s in seq], [self.q[q] for q in questions],
                      [self.letters[s] for s in seq], self.device)


def batches(rows, row_cap, token_cap, seed, epoch=None):
    """Bucket similar lengths; enforce an actual padded-token budget per batch."""
    order = sorted(range(len(rows)), key=lambda i: len(rows[i].sequence))
    rng = random.Random(f"refined-batches/{seed}/{epoch}")
    schedule = []
    for start in range(0, len(order), row_cap * 8):
        bucket = order[start:start + row_cap * 8]
        if epoch is not None:
            rng.shuffle(bucket)
        batch, longest = [], 0
        for i in bucket:
            n = len(rows[i].sequence)
            if n > token_cap:
                raise ValueError(f"a {n}-residue example exceeds --batch-tokens {token_cap}")
            if batch and (len(batch) == row_cap or max(n, longest) * (len(batch) + 1) > token_cap):
                schedule.append(batch)
                batch, longest = [], 0
            batch.append(i)
            longest = max(n, longest)
        if batch:
            schedule.append(batch)
    if epoch is not None:
        rng.shuffle(schedule)
    return schedule


def groups(spans):
    if not spans:
        return ("null",)
    if len(spans) == 1:
        return ("single_site",) if spans[0][0] == spans[0][1] else ("single_interval",)
    result = ["multiple_intervals"]
    last = 0
    disjoint = False
    for a, b in sorted(spans):
        disjoint |= bool(last and a > last + 1)
        last = max(last, b)
    if disjoint:
        result.append("disjoint")
    if all(a == b for a, b in spans):
        result.append("multiple_singletons")
    return result


GROUPS = ("all", "single_site", "single_interval", "multiple_intervals", "disjoint",
          "multiple_singletons", "null")


def selection_score(reports):
    items = ((0.55, "all", "residue_f1"), (0.20, "all", "exact_match"),
             (0.15, "single_site", "exact_match"), (0.10, "disjoint", "residue_f1"))
    present = [(w, reports[g][k]) for w, g, k in items if reports[g][k] is not None]
    return sum(w * v for w, v in present) / sum(w for w, _ in present)


@torch.inference_mode()
def tune(model, bank, rows, schedule):
    model.net.eval()
    grid = POINT_SET_DECODERS if model.config.point_sets else DECODERS
    totals = [{g: EndpointScores() for g in GROUPS} for _ in grid]
    form_confusion = defaultdict(Counter)
    site_ranks = []
    for indices in schedule:
        selected = [rows[i] for i in indices]
        packed = bank.pack([r.sequence for r in selected], [r.question for r in selected])
        tokens, forms, counts, _ = forward(model.net, packed)[:4]
        tokens, forms, counts = (x.cpu().numpy() for x in (tokens, forms, counts))
        for j, r in enumerate(selected):
            names = ("all", *groups(r.spans))
            # Development diagnosis only. Join annotations after the input-only pass.
            true_form = ("multiple_singletons" if "multiple_singletons" in names else names[1])
            predicted_form = form_names(forms.shape[1])[int(forms[j].argmax())]
            form_confusion[true_form][predicted_form] += 1
            if true_form == "single_site":
                evidence = tokens[j, :len(r.sequence), 3]
                gold_index = r.spans[0][0] - 1
                high = evidence > evidence[gold_index]
                ties = evidence[:gold_index] == evidence[gold_index]
                site_ranks.append(1 + int(high.sum()) + int(ties.sum()))
            for params, stats in zip(grid, totals):
                predicted = decode(tokens[j, :len(r.sequence)], forms[j], float(counts[j]), params,
                                   point_sets=model.config.point_sets)
                result = score(r.spans, predicted)
                for name in names:
                    stats[name].observe(r.spans, predicted, result)
    reports = [{g: stats[g].summary() for g in GROUPS} for stats in totals]
    scores = [selection_score(r) for r in reports]
    best = max(range(len(scores)), key=scores.__getitem__)
    diagnostics = {"gold_by_predicted_form": {k: dict(v) for k, v in form_confusion.items()},
                   "single_site_rows": len(site_ranks),
                   "point_head_top1": sum(r == 1 for r in site_ranks) / len(site_ranks) if site_ranks else None,
                   "point_head_top5": sum(r <= 5 for r in site_ranks) / len(site_ranks) if site_ranks else None}
    return grid[best], reports[best], scores, diagnostics


def lr_at(lr, epoch_fraction, epochs):
    warmup = min(1.0, epochs / 10)
    if epoch_fraction < warmup:
        return lr * max(0.02, epoch_fraction / warmup)
    fraction = min(1, (epoch_fraction - warmup) / (epochs - warmup))
    return lr * (0.1 + 0.9 * (1 + math.cos(math.pi * fraction)) / 2)


def fit(cache, train_data, dev_data, output_dir, *, device="cuda", placement="auto", seed=17,
        width=128, blocks=5, dropout=0.12, epochs=32, batch_rows=24, batch_tokens=4096,
        lr=0.0008, decay=0.02, rank_weight=0.35, structured=False, point_sets=False,
        selection_batch_rows=None, resume=False, stop_after=None):
    if train_data.split != "train" or dev_data.split != "test" or min(train_data.count, dev_data.count) < 1:
        raise ValueError("fit requires nonempty train and designated test/iteration splits")
    if (min(epochs, batch_rows, batch_tokens) < 1 or (selection_batch_rows is not None and selection_batch_rows < 1)
            or not 0 < lr < 1 or not 0 <= decay <= 1
            or not 0 <= rank_weight <= 5 or (stop_after is not None and not 1 <= stop_after <= epochs)):
        raise ValueError("invalid optimizer, batch or epoch settings")
    out = Path(output_dir)
    spec = cache.spec
    snapshot = getattr(train_data, "refine_snapshot", "")
    if snapshot != getattr(dev_data, "refine_snapshot", ""):
        raise ValueError("training and iteration selection must use one stable snapshot")
    config = RefineConfig(features=spec, width=width, blocks=blocks, dropout=dropout,
                          structured=structured, point_sets=point_sets,
                          study_snapshot=snapshot, train_sha256=train_data.digest, iteration_sha256=dev_data.digest)
    identity = {"format": 1, "repo": spec.repo, "revision": spec.revision, "readout": asdict(config),
                "train": train_data.manifest(), "iteration": dev_data.manifest(), "epochs": epochs,
                "seed": seed, "batch_rows": batch_rows, "batch_tokens": batch_tokens, "lr": lr,
                "weight_decay": decay, "rank_weight": rank_weight, "loss_version": 1,
                "decoder_grid": [asdict(d) for d in (POINT_SET_DECODERS if point_sets else DECODERS)],
                "selection_batch_rows": selection_batch_rows or 1,
                "selection": "0.55 macro F1 + 0.20 exact + 0.15 singleton exact + 0.10 disjoint F1",
                "software": {p: version(p) for p in ("torch", "numpy", "safetensors")}}
    with run_lock(out):
        selection_rows = identity["selection_batch_rows"]
        if resume and (out / "run.json").is_file():
            # Earlier checkpoints used the training batch size for development.
            # Preserve that protocol and default-disabled modes on an exact resume.
            previous = json.loads((out / "run.json").read_text())
            if selection_batch_rows is None:
                selection_rows = previous.get("selection_batch_rows", batch_rows)
                identity["selection_batch_rows"] = selection_rows
            if "selection_batch_rows" not in previous:
                if selection_rows != batch_rows:
                    raise ValueError("this archived run selected with the training batch size")
                identity.pop("selection_batch_rows")
            previous_readout = previous.get("readout", {})
            for name in ("structured", "point_sets"):
                if name not in previous_readout and not identity["readout"][name]:
                    del identity["readout"][name]
            # The split digests are also present in the original run's train and
            # iteration manifests. bind_run still verifies those in full.
            for name in ("study_snapshot", "train_sha256", "iteration_sha256"):
                if name not in previous_readout:
                    del identity["readout"][name]
        bind_run(out, identity, resume)
        seed_torch(seed)
        model = AdapterWeights(config, device)
        optimizer = torch.optim.AdamW(model.net.parameters(), lr=lr, weight_decay=decay)
        progress = {"step": 0, "epochs_done": 0, "rows_seen": 0, "history": [], "best": None}
        last = latest_checkpoint(out)
        if last:
            path, manifest = open_checkpoint(last, repo=spec.repo, revision=spec.revision)
            model.config = RefineConfig.unpack(manifest["config"])
            model.restore(path)
            state = torch.load(path / "training.pt", map_location="cpu", weights_only=True)
            optimizer.load_state_dict(state["optimizer"])
            torch.set_rng_state(state["rng"])
            if model.device.type == "cuda":
                torch.cuda.set_rng_state(state["cuda_rng"], model.device)
            progress = state["progress"]
        rows, dev = list(train_data.rows()), list(dev_data.rows())
        labels = [targets(len(r.sequence), r.spans, structured=structured) for r in rows]
        bank = InputBank(cache, rows + dev, model.device, placement)
        # Mirror the singleton service entry point. BF16 batched kernels produced
        # small score differences between the original selection pass and paired serving.
        dev_schedule = batches(dev, selection_rows, batch_tokens, seed)
        by_module = Counter()
        for name, parameter in model.net.named_parameters():
            by_module[name.partition(".")[0]] += parameter.numel()
        print(json.dumps({"stage": "head_ready", "train_rows": len(rows), "iteration_rows": len(dev),
                          "cached_feature_bytes": bank.bytes, "cache_placement": bank.placement,
                          "trainable_parameters": sum(by_module.values())}), flush=True)
        for epoch in range(progress["epochs_done"], stop_after or epochs):
            start = time.monotonic()
            model.net.train()
            schedule = batches(rows, batch_rows, batch_tokens, seed, epoch)
            total_loss = 0.0
            for j, indices in enumerate(schedule, 1):
                selected = [rows[i] for i in indices]
                packed = bank.pack([r.sequence for r in selected], [r.question for r in selected])
                optimizer.zero_grad(set_to_none=True)
                rate = lr_at(lr, epoch + j / len(schedule), epochs)
                for group in optimizer.param_groups:
                    group["lr"] = rate
                loss = loss_for_batch(forward(model.net, packed), [labels[i] for i in indices], rank_weight=rank_weight)
                loss.backward()
                torch.nn.utils.clip_grad_norm_(model.net.parameters(), 1.0, error_if_nonfinite=True)
                optimizer.step()
                value = loss.detach().item()
                total_loss += value * len(indices)
                progress["step"] += 1
                progress["rows_seen"] += len(indices)
                if j == 1 or j % 200 == 0:
                    print(json.dumps({"stage": "fit", "epoch": epoch + 1, "batch": j,
                                      "batches": len(schedule), "loss": value, "lr": rate}), flush=True)
            decoder, reports, scores, diagnostics = tune(model, bank, dev, dev_schedule)
            model.config = replace(model.config, decoder=decoder)
            epoch_result = {"epoch": epoch + 1, "step": progress["step"], "loss": total_loss / len(rows),
                            "seconds": time.monotonic() - start, "decoder": asdict(decoder),
                            "grid_scores": scores, "selection_score": max(scores), "development": reports,
                            "readout_diagnostics": diagnostics}
            progress["history"].append(epoch_result)
            progress["epochs_done"] = epoch + 1
            if progress["best"] is None or max(scores) > progress["best"]["selection_score"]:
                progress["best"] = {"epoch": epoch + 1, "selection_score": max(scores),
                                    "checkpoint": f"step-{progress['step']:08d}"}
            last = save_checkpoint(out, model, optimizer, progress, run_identity=identity)
            write_json(out / "best.json", progress["best"])
            write_json(out / "epochs.json", progress["history"])
            print(json.dumps({"stage": "selection", "epoch": epoch + 1, "seconds": epoch_result["seconds"],
                              "iteration_f1": reports["all"]["residue_f1"], "exact": reports["all"]["exact_match"],
                              "single_site_exact": reports["single_site"]["exact_match"],
                              "disjoint_f1": reports["disjoint"]["residue_f1"], "best": progress["best"]}), flush=True)
        # Recover sidecars if interrupted after atomically publishing an immutable checkpoint.
        write_json(out / "best.json", progress["best"])
        write_json(out / "epochs.json", progress["history"])
        summary = {"best": progress["best"], "latest": last.name, "epochs_done": progress["epochs_done"],
                   "step": progress["step"], "rows_seen": progress["rows_seen"], "planned_epochs": epochs,
                   "trainable_parameters": sum(by_module.values()), "trainable_by_module": dict(by_module),
                   "trainable_backbone_parameters": 0, "cache_bytes_loaded": bank.bytes,
                   "peak_gpu_allocated_bytes": (torch.cuda.max_memory_allocated(model.device)
                                                if model.device.type == "cuda" else None),
                   "train": train_data.manifest(), "iteration": dev_data.manifest()}
        write_json(out / "training_summary.json", summary)
        return summary


def train(data_dir, cache_dir, output_dir, *, train_limit=None, dev_limit=None, seed=17, data_seed=17, **settings):
    """Train on the staged Flash cache. Only the iteration split is used for selection."""
    cache = FeatureCache(cache_dir)
    if (cache.spec.repo, cache.spec.revision) != (REPO, REVISION):
        raise ValueError("training requires the pinned genuine Flash feature cache")
    torch.set_num_threads(min(torch.get_num_threads(), 4))
    train_data = study_split(data_dir, "train", train_limit, data_seed)
    dev_data = study_split(data_dir, "test", dev_limit, data_seed)
    return fit(cache, train_data, dev_data, output_dir, seed=seed, **settings)
