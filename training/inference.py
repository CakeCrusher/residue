"""Synchronous local service and paired evaluation interfaces."""

from __future__ import annotations

import threading
from importlib.metadata import version

from .checkpoints import open_checkpoint
from .data import SplitData, validate_input
from .evaluation import evaluate_pairs
from .localization import PROMPT_VERSION


class Localizer:
    """Keep one instance on the provisioned GPU and call predict for each request."""

    def __init__(self, tagger, manifest):
        self.tagger, self.manifest = tagger, manifest
        self._lock = threading.RLock()

    @classmethod
    def load(cls, model_dir, adapter_dir=None, *, device="cuda"):
        from safetensors.torch import load_file
        from .model import FlashTagger, ModelConfig

        if adapter_dir is None:
            return cls(FlashTagger.load(model_dir, ModelConfig(), device), None)
        path, manifest = open_checkpoint(adapter_dir)
        tagger = FlashTagger.load(model_dir, ModelConfig(**manifest["config"]), device)
        tagger.load_adapter(load_file(str(path / "adapter.safetensors")))
        return cls(tagger, manifest)

    def predict(self, protein_id: str, sequence: str, question: str) -> dict:
        validate_input(protein_id, sequence, question)
        with self._lock:
            return {"spans": self.tagger.predict(sequence, question, adapted=self.manifest is not None)}


class PairedPredictor:
    def __init__(self, localizer, native=None):
        if localizer.manifest is None:
            raise ValueError("paired evaluation requires a saved adapter")
        self.localizer, self.native = localizer, native
        variants = {
            "base": "Unchanged Flash weights, released text-list BIO head, structural BIO decoder",
            "adapted": "Same Flash backbone, text-list head, prompt and decoder with trained LoRA enabled",
        }
        if native is not None:
            variants["native"] = "Unchanged Flash public systemone runtime, indexed state and typed coordinate string"
        packages = ["torch", "transformers", "safetensors"]
        if native is not None:
            packages.append("xgrammar")
        self.identity = {"repo": localizer.manifest["repo"], "revision": localizer.manifest["revision"],
                         "prompt_version": PROMPT_VERSION, "attention_implementation": "sdpa",
                         "adapter": localizer.manifest, "variants": variants,
                         "software": {p: version(p) for p in packages},
                         "paired_decoder": "Cloudflare decode_spans on original residue positions"}

    def predict_variants(self, protein_id, sequence, question):
        validate_input(protein_id, sequence, question)
        with self.localizer._lock:
            tagger = self.localizer.tagger
            result = {name: {"spans": tagger.predict(sequence, question, adapted=enabled)}
                      for name, enabled in (("base", False), ("adapted", True))}
            if self.native is not None:
                result["native"] = self.native.predict_details(sequence, question)
            return result


def evaluate(data_dir, model_dir, adapter_dir, output_dir, *, split="test", limit=32, seed=17,
             paired_only=False, resume=False, device="cuda"):
    """By default the same selected rows receive both paired predictions and public extraction."""
    from .fit import seed_torch
    from .native import NativeExtractor

    seed_torch(seed)
    data = SplitData(data_dir, split, limit, seed)
    localizer = Localizer.load(model_dir, adapter_dir, device=device)
    native = None
    try:
        if not paired_only:
            native = NativeExtractor(model_dir, localizer.tagger.config, device)
        return evaluate_pairs(PairedPredictor(localizer, native), data, output_dir, resume=resume)
    finally:
        if native is not None:
            native.close()
