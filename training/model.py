"""Trainable LoRA deltas on Flash's last MLP projection and released BIO tag head."""

from __future__ import annotations

import math
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import torch
from torch import nn
from torch.nn import functional as F

from .data import spans_to_json
from .localization import gold_tags, tag_record, windows
from .release import inspect_release, release_module


@dataclass(frozen=True)
class ModelConfig:
    rank: int = 16
    window: int = 1024
    halo: int = 64
    depth: int = 1
    attention: bool = False
    balanced_loss: bool = False

    def __post_init__(self):
        if self.rank < 1 or not 0 <= 2 * self.halo < self.window:
            raise ValueError("require positive rank and window > 2 * halo >= 0")
        if self.depth < 1:
            raise ValueError("adapter depth must be positive")


class LoRALinear(nn.Module):
    """The unmodified projection is always available, including after an optimizer step."""

    def __init__(self, original, rank):
        super().__init__()
        self.original = original.requires_grad_(False)
        device = original.weight.device
        self.a = nn.Parameter(torch.empty(rank, original.in_features, dtype=torch.float32, device=device))
        self.b = nn.Parameter(torch.zeros(original.out_features, rank, dtype=torch.float32, device=device))
        nn.init.kaiming_uniform_(self.a, a=math.sqrt(5))
        self.scale = 2.0  # conventional alpha = 2 * rank
        self.enabled = True

    def forward(self, x):
        result = self.original(x)
        if self.enabled:
            update = F.linear(F.linear(x.float(), self.a), self.b)
            result = result + (self.scale * update).to(result.dtype)
        return result


class FlashTagger:
    LOSS_WEIGHTS = (1.0, 12.0, 4.0)

    def __init__(self, backbone, head, tokenizer, cm, config, *, repo, revision):
        self.backbone = backbone.eval().requires_grad_(False)
        self.head = head.eval().requires_grad_(False)
        self.tokenizer, self.cm, self.config = tokenizer, cm, config
        self.repo, self.revision = repo, revision
        layers = self.backbone.model.language_model.layers
        if config.depth > len(layers):
            raise ValueError("adapter depth exceeds the number of backbone layers")
        targets = [("last_mlp", layers[-1].mlp, "down_proj"), ("tag_key", head, "tag_key"),
                   ("tag_query", head, "tag_query")]
        for distance in range(config.depth):
            layer = layers[-1 - distance]
            if distance:
                targets.append((f"mlp_{distance}", layer.mlp, "down_proj"))
            attention = getattr(layer, "self_attn", None)
            if config.attention and attention is not None:
                for attr in ("q_proj", "v_proj", "o_proj"):
                    targets.append((f"attention_{distance}_{attr}", attention, attr))
        self.projections = {}
        for name, parent, attr in targets:
            projection = LoRALinear(getattr(parent, attr), config.rank)
            setattr(parent, attr, projection)
            self.projections[name] = projection
        self.device = self.projections["last_mlp"].a.device

    @classmethod
    def load(cls, model_dir, config, device="cuda"):
        from transformers import AutoTokenizer, Qwen3_5ForConditionalGeneration

        source = inspect_release(model_dir)
        if torch.device(device).type != "cuda" or not torch.cuda.is_available():
            raise RuntimeError("loading the 9B release requires the provisioned CUDA GPU")

        class FlashBackbone(Qwen3_5ForConditionalGeneration):
            _keep_in_fp32_modules_strict = ["A_log"]  # same exception as the release loader

        cm = release_module(model_dir, "clairic_runtime.model")
        readout = release_module(model_dir, "clairic_runtime.readout")
        tokenizer = AutoTokenizer.from_pretrained(model_dir, local_files_only=True)
        backbone, info = FlashBackbone.from_pretrained(
            model_dir, local_files_only=True, dtype=torch.bfloat16, device_map={"": device},
            attn_implementation="sdpa", output_loading_info=True,
        )
        if info.get("missing_keys") or info.get("mismatched_keys") or info.get("error_msgs"):
            raise ValueError(f"incomplete Flash backbone load: {info}")
        head = readout.load_head(Path(model_dir), match_bfloat16=True).to(device)
        return cls(backbone, head, tokenizer, cm, config, repo=source["repo"], revision=source["revision"])

    def parameters(self):
        return {f"{name}.{key}": getattr(layer, key) for name, layer in self.projections.items()
                for key in ("a", "b")}

    def load_adapter(self, state):
        current = self.parameters()
        if set(current) != set(state):
            raise ValueError("adapter projection names do not match")
        with torch.no_grad():
            for name, parameter in current.items():
                if state[name].shape != parameter.shape:
                    raise ValueError(f"incompatible adapter tensor {name}")
                parameter.copy_(state[name])

    @contextmanager
    def adapted(self, enabled):
        previous = {name: p.enabled for name, p in self.projections.items()}
        for p in self.projections.values():
            p.enabled = enabled
        try:
            yield
        finally:
            for name, p in self.projections.items():
                p.enabled = previous[name]

    def _logits(self, sequence, question, window):
        record = tag_record(sequence, question, window)
        item = self.cm.encode_record(self.tokenizer, record, max_length=65273)
        if item is None or item.text != record["input"]:
            raise ValueError("Flash encoder could not retain the entire window and question")
        # A leading space may belong to a token. Each token must cover precisely its own letter.
        size = window.stop - window.start
        if len(item.offsets) != size or any(end != 2 * i + 1 or start not in (2 * i - 1, 2 * i)
                                            for i, (start, end) in enumerate(item.offsets)):
            raise ValueError("the release tokenizer did not preserve one token per residue")
        ids = torch.tensor([item.input_ids], dtype=torch.long, device=self.device)
        hidden = self.backbone.model(input_ids=ids, attention_mask=torch.ones_like(ids),
                                     use_cache=False, return_dict=True).last_hidden_state[0]
        field = item.fields[0]
        views = self.cm.prediction_views([field.kind], [field.query], [field.items], self.device)
        return self.head.forward_record(hidden, item, views)["tags"][0]

    def backward_example(self, example, scale=1.0):
        target = gold_tags(len(example.sequence), example.spans)
        weights = self.LOSS_WEIGHTS
        if self.config.balanced_loss:
            counts = tuple(target.count(i) for i in range(3))
            # Within a protein, a single binding residue should receive a training
            # signal comparable to the hundreds of background positions around it.
            positive = 2 * counts[1] + counts[2]
            weights = (1 / max(1, counts[0]), 2 / max(1, positive), 1 / max(1, positive))
        weight = torch.tensor(weights, device=self.device)
        normalizer = sum(weights[t] for t in target)
        total = 0.0
        for w in windows(len(target), self.config.window, self.config.halo):
            logits = self._logits(example.sequence, example.question, w)[w.owned]
            labels = torch.tensor(target[w.core_start:w.core_stop], dtype=torch.long, device=self.device)
            loss = F.cross_entropy(logits, labels, weight=weight, reduction="sum") / normalizer
            (loss * scale).backward()
            total += loss.detach().item()
        return total

    @torch.inference_mode()
    def predict(self, sequence, question, *, adapted=True):
        labels = []
        with self.adapted(adapted):
            for w in windows(len(sequence), self.config.window, self.config.halo):
                logits = self._logits(sequence, question, w)[w.owned]
                labels.extend(logits.argmax(-1).tolist())
        # Decode globally through core boundaries. Offsets are into the original unspaced input.
        offsets = [(i, i + 1) for i in range(len(sequence))]
        _, hits = self.cm.decode_spans(labels, offsets, sequence)
        return spans_to_json((start + 1, end) for start, end in hits)
