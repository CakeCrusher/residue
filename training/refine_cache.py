"""Cache label-free representations from the provisioned, pinned Clairic Flash release.

Run with python -m training.refine_cache --help. The same extractor serves live requests.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import tempfile
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
from importlib.metadata import version
from pathlib import Path

import torch
from safetensors import safe_open
from safetensors.torch import save_file
from torch.nn import functional as F

from .data import SPLITS, SplitData
from .localization import FIELD, tag_record, windows
from .model import FlashTagger, ModelConfig
from .release import REPO, REVISION, file_sha256
from .storage import run_lock, write_json

# The published, standardized study snapshot. Opening test for repeated development is
# intentional: manifest.json calls it the iteration split. Audit is sealed until final.
STAGED_FILES = {
    "train": "6eeb4db30f25f3f594762650b0d616500e56cd5c4fb1daef58660c5b846fbe23",
    "test": "84b5140884f63d1f42a218c81959d015e85f137e509848912a5822116f5f2348",
    "validation": "140a671464661cee5145024ff250dbf3d3bacedc39954c7d17e866d1afb3522c",
    "audit": "198a842b2d25fa08b87d8ecdbf58f7d639b1e8efa61dc2d899a73611c2f97e08",
}
FINAL_FILES = {
    "train": "443c7e5ff004c9c69ea2d5dd88ad1cdf5ee8b1856bf65d18cb962936f8f20b08",
    "test": "5bf2eed9dcf3826caac7938f215ac7a57241ad6023e09be606b319581a247ce7",
    "validation": "0d0d4933c31790e50232b977c55135d664e90d6790667f9037f96e9391217000",
    "audit": "4ae5c66846c35c6f92ec5fa2d71ae47d75b9e5bc31da64f9d0896b0292e3714a",
}
FEATURE_VERSION = 1
SEQUENCE_CUE = "Read the amino acid letters in the order shown."
QUESTION_CUE = "Read the question in the input and identify what it asks for."


def study_split(data_dir, split, limit=None, seed=17, *, final=False, cache_only=False):
    if split not in SPLITS:
        raise ValueError(f"unknown study split {split!r}")
    if split in ("validation", "audit") and not final:
        raise ValueError(f"{split} is reserved for final assessment; development uses test")
    path = Path(data_dir) / f"{split}.jsonl.gz"
    manifest = json.loads((path.parent / "manifest.json").read_text())
    declared = {s: info["sha256"] for s, info in manifest["files"].items()}
    permitted = (FINAL_FILES, STAGED_FILES) if cache_only else (FINAL_FILES,)
    if declared not in permitted or file_sha256(path) != declared[split]:
        raise ValueError(f"{path} differs from its approved standardized study snapshot")
    data = SplitData(data_dir, split, limit, seed)
    data.refine_snapshot = key(json.dumps(declared, sort_keys=True))
    return data


@dataclass(frozen=True)
class FeatureSpec:
    version: int = FEATURE_VERSION
    repo: str = REPO
    revision: str = REVISION
    hidden: int = 4096
    window: int = 1024
    halo: int = 64
    directions: int = 2

    def __post_init__(self):
        if (self.version not in (1, 2) or self.hidden < 1 or self.directions != 2
                or not 0 <= 2 * self.halo < self.window <= 2048):
            raise ValueError("unsupported feature version, dimensions or window settings")


def key(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _unit(states):
    states = states.float()
    return F.layer_norm(states, (states.shape[-1],)).clamp(-8.0, 8.0)


class FlashFeatures:
    """Two frozen sequence orientations plus a pooled natural-language question."""

    def __init__(self, tagger, spec):
        self.tagger, self.spec = tagger, spec
        if (tagger.repo, tagger.revision) != (spec.repo, spec.revision):
            raise ValueError("feature spec and Flash release differ")
        language = tagger.backbone.model.language_model
        if language.config.hidden_size != spec.hidden:
            raise ValueError("feature width differs from Flash hidden width")
        self.middle_layer = language.layers[(len(language.layers) - 1) // 2]
        for parameter in tagger.parameters().values():
            parameter.requires_grad_(False)

    @classmethod
    def load(cls, model_dir, spec, device="cuda"):
        # Keep the unchanged paired BIO baseline's original window geometry regardless
        # of the features' orientation windows. Its LoRA wrappers are always disabled.
        tagger = FlashTagger.load(model_dir, ModelConfig(), device)
        return cls(tagger, spec)

    def _encoded(self, record):
        tagger = self.tagger
        # The standardized questions are short. Bound allocation for long service input.
        item = tagger.cm.encode_record(tagger.tokenizer, record, max_length=self.spec.window + 2048)
        if item is None or item.text != record["input"] or not item.offsets:
            raise ValueError("Flash failed to retain every input token")
        return item

    def _features(self, item):
        tagger = self.tagger
        ids = torch.tensor([item.input_ids], dtype=torch.long, device=tagger.device)
        positions = slice(item.input_start, item.input_start + len(item.offsets))
        middle = []

        def capture(layer, args, output):
            tensor = output[0] if isinstance(output, tuple) else output
            middle.append(_unit(tensor[0, positions]))

        hook = self.middle_layer.register_forward_hook(capture)
        try:
            with tagger.adapted(False):
                top = tagger.backbone.model(input_ids=ids, attention_mask=torch.ones_like(ids),
                                            use_cache=False, return_dict=True).last_hidden_state
        finally:
            hook.remove()
        if len(middle) != 1:
            raise RuntimeError("the requested Flash intermediate layer was not observed exactly once")
        features = _unit(middle[0] + _unit(top[0, positions]))
        if not torch.isfinite(features).all().item():
            raise FloatingPointError("nonfinite Flash input representation")
        return features

    @torch.inference_mode()
    def sequence(self, sequence):
        n = len(sequence)
        orientations = []
        for text in (sequence.upper(), sequence.upper()[::-1]):
            parts = []
            for w in windows(n, self.spec.window, self.spec.halo):
                record = tag_record(text, SEQUENCE_CUE, w)
                # In the release tokenizer "M" and " M" have different IDs. v2
                # gives the first residue exactly the same lexical form as its peers.
                shift = int(self.spec.version == 2)
                if shift:
                    record["input"] = " " + record["input"]
                item = self._encoded(record)
                if len(item.offsets) != w.stop - w.start or any(
                    end != 2 * i + 1 + shift or start not in (2 * i - 1 + shift, 2 * i + shift)
                    for i, (start, end) in enumerate(item.offsets)
                ):
                    raise ValueError("one Flash residue token per original position is required")
                parts.append(self._features(item)[w.owned].to(torch.bfloat16))
            orientations.append(torch.cat(parts))
        return torch.cat((orientations[0], orientations[1].flip(0)), dim=-1).contiguous()

    @torch.inference_mode()
    def question(self, question):
        # All question tokens precede pooling. The boilerplate field-query token is
        # intentionally excluded. The extractor never receives a row ID or annotation.
        item = self._encoded({"input": question, "fields": {
            FIELD: {"type": "text", "instructions": QUESTION_CUE}},
            "_meta": {"construction": "evidence-v1"}})
        states = self._features(item)
        return _unit(_unit(states.mean(0)) + states[-1]).to(torch.bfloat16).contiguous()


class FeatureCache:
    """Atomic, content-addressed tensor files shared by all trials of a feature spec."""

    def __init__(self, directory, spec=None):
        self.root = Path(directory)
        manifest_path = self.root / "features.json"
        if spec is not None:
            with run_lock(self.root):
                if not manifest_path.exists():
                    if any(p.name != ".writer.lock" for p in self.root.iterdir()):
                        raise ValueError("choose an empty directory for a new feature cache")
                    write_json(manifest_path, asdict(spec))
        self.spec = FeatureSpec(**json.loads(manifest_path.read_text()))
        if spec is not None and spec != self.spec:
            raise ValueError("cache uses a different Flash feature specification")
        self.namespace = key(json.dumps(asdict(self.spec), sort_keys=True))

    def _entry(self, kind, text):
        if kind not in ("sequence", "question"):
            raise ValueError("unknown feature kind")
        name = key(text)
        shape = ((len(text), self.spec.hidden * self.spec.directions)
                 if kind == "sequence" else (self.spec.hidden,))
        path = self.root / kind / name[:2] / (name + ".safetensors")
        return path, shape, {"feature_spec": self.namespace, "input_sha256": name, "kind": kind}

    def _open(self, path, shape, metadata, *, read=False):
        with safe_open(str(path), framework="pt", device="cpu") as stream:
            feature = stream.get_slice("features")
            if (tuple(feature.get_shape()) != shape or feature.get_dtype() != "BF16"
                    or stream.metadata() != metadata):
                raise ValueError(f"incompatible feature cache entry {path}")
            if read:
                return stream.get_tensor("features")

    def read(self, kind, text):
        path, shape, metadata = self._entry(kind, text)
        try:
            result = self._open(path, shape, metadata, read=True)
        except FileNotFoundError as error:
            raise FileNotFoundError(f"missing {kind} features at {path}; finish the cache command for this split") from error
        if not torch.isfinite(result).all().item():
            raise FloatingPointError(f"nonfinite cached {kind} features at {path}")
        return result

    def contains(self, kind, text):
        path, shape, metadata = self._entry(kind, text)
        try:
            self._open(path, shape, metadata)
        except FileNotFoundError:
            return False
        return True

    def ensure(self, kind, text, extractor):
        path, shape, metadata = self._entry(kind, text)
        if path.is_file():
            self._open(path, shape, metadata)
            return False
        feature = getattr(extractor, kind)(text).cpu().contiguous()
        if tuple(feature.shape) != shape or feature.dtype != torch.bfloat16:
            raise ValueError("extractor and cache shape/dtype disagree")
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, name = tempfile.mkstemp(dir=path.parent, prefix=".writing-")
        os.close(fd)
        try:
            save_file({"features": feature}, name, metadata=metadata)
            os.replace(name, path)
        finally:
            Path(name).unlink(missing_ok=True)
        return True


def prepare(model_dir, data_dir, cache_dir, *, splits=("train", "test"), limit=None,
            seed=17, window=1024, halo=64, device="cuda", final=False, uniform_tokens=False):
    spec = FeatureSpec(version=2 if uniform_tokens else 1, window=window, halo=halo)
    datasets = [study_split(data_dir, split, limit, seed, final=final, cache_only=True) for split in splits]
    cache = FeatureCache(cache_dir, spec)
    extractor = None
    summaries = []
    for data in datasets:
        # Distinct model inputs only. Supervision and evaluation metadata never enter
        # the cache. Different paraphrases can reuse the same residue tensor.
        sequences, questions = set(), set()
        for row in data.rows():
            sequences.add(row.sequence.upper())
            questions.add(row.question)
        summary = {"split": data.split, "data": data.manifest(), "new": {},
                   "software_at_cache_check": {p: version(p) for p in ("torch", "transformers", "safetensors")}}
        for kind, values in (("sequence", sequences), ("question", questions)):
            made = 0
            ordered = sorted(values, key=key)
            # File-header checks run concurrently. Only the main thread touches the
            # backbone or its temporary layer hook.
            with ThreadPoolExecutor(max_workers=4) as pool:
                for start in range(0, len(ordered), 16):
                    chunk = ordered[start:start + 16]
                    available = [pool.submit(cache.contains, kind, value) for value in chunk]
                    for i, (value, future) in enumerate(zip(chunk, available), start + 1):
                        if not future.result():
                            if extractor is None:
                                extractor = FlashFeatures.load(model_dir, spec, device)
                            made += cache.ensure(kind, value, extractor)
                        if i == 1 or i % 100 == 0 or i == len(values):
                            print(json.dumps({"stage": "cache", "split": data.split, "kind": kind,
                                              "done": i, "total": len(values), "new": made}), flush=True)
            summary[kind] = len(values)
            summary["new"][kind] = made
        name = f"ready-{data.split}-{data.count}-{seed}.json"
        write_json(cache.root / name, summary)
        summaries.append(summary)
    return summaries


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-dir", default="/study/models/clairic-flash")
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--cache-dir", required=True)
    parser.add_argument("--splits", nargs="+", choices=SPLITS, default=["train", "test"])
    parser.add_argument("--limit", type=int, help="uniform sample per split; omit for all")
    parser.add_argument("--seed", type=int, default=17)
    parser.add_argument("--window", type=int, default=1024)
    parser.add_argument("--halo", type=int, default=64)
    parser.add_argument("--uniform-tokens", action="store_true",
                        help="v2 prompt gives first and interior residues the same lexical form; use a separate cache")
    parser.add_argument("--final", action="store_true", help="open a final validation/audit split")
    print(json.dumps(prepare(**vars(parser.parse_args(argv))), indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
