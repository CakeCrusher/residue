"""Locate the pinned, parent-staged Cloudflare release on a local filesystem."""

from __future__ import annotations

import hashlib
import importlib
import json
import sys
from pathlib import Path


REPO = "Cloudflare/clairic-flash"
REVISION = "36ad68b999560f56b57ef16a22180f8cb83c6d77"
METADATA_SHA256 = {
    "config.json": "8855bed8bbca80d00042005d5aefe2c8402d4501020908c9489bfb31f068fefe",
    "model.safetensors.index.json": "26d3539b516be613f39563617cb9d33b3f83d401298125be392c80cefb8f7fe5",
    "clair_head_config.json": "e0e912f40ca816c7bf73c97e039c9090e7111366aa0838b93d345a7aaaacfefa",
    "clairic_runtime/model.py": "48ab5a6cd9f7c6928901a07c610d664de09df4f1c52a7c6f291549f170e3a82f",
    "clairic_runtime/readout.py": "908f09143a7e7e87c4f5b66d35b75efca2617f0597323d78c8a5eb4ab9b914f0",
    "clairic_model.py": "aee6dc6c65ad11d87a8a384adeb883f568d1f534e25db73da6f309b8b733c596",
    "clairic_runtime/schema.py": "ba7711325c54e3cade0d671db3d7a13a91a4c6ab19d272aa1d1f5c9a6d194149",
    "clairic_runtime/ar.py": "67e1562c186b96f4cdd7e022eef07fd7391180cf9d70378c8babceeb3cc765c7",
    "clairic_runtime/backend.py": "48df6bed44c5fb31334ca1b1375d9a21015023658c78090cdf7de7373d0d6977",
    "clairic_runtime/native.py": "c652acdf043397533b2044e154ee8810811507d0875e5893214fef5d81fc98e4",
    "tokenizer.json": "5f9e4d4901a92b997e463c1f46055088b6cca5ca61a6522d1b9f64c4bb81cb42",
    "tokenizer_config.json": "316230d6a809701f4db5ea8f8fc862bc3a6f3229c937c174e674ff3ca0a64ac8",
}
# Hugging Face Git LFS object IDs at REVISION. These checks also work on copied volumes.
WEIGHT_SHA256 = {
    "clair_head.safetensors": "68a7b269b7fe833ac521010b5236c25bfe9463ec60a01e5f82512619b89002af",
    "model.safetensors-00001-of-00004.safetensors": "d73d3a585e7c88e102793df4164ac5b1cb5c2720694effc389377165d809fc17",
    "model.safetensors-00002-of-00004.safetensors": "4eb5ddb41a79abdcff125488c004e0c36be3ec383a51ecc5c34e5acc6bf2e77d",
    "model.safetensors-00003-of-00004.safetensors": "6a073375b5246e5c71bc035978c6746c1ead7521e32bf3f4ce8fd0fe5c14a81c",
    "model.safetensors-00004-of-00004.safetensors": "81a7505489a04ca37e5a89095d042d6fa296fa3df8993acb1d63cb5bd609b5ae",
}


def file_sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(4 * 1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def inspect_release(model_dir, *, require_weights=True):
    root = Path(model_dir).resolve(strict=True)
    for name, expected in METADATA_SHA256.items():
        if file_sha256(root / name) != expected:
            raise ValueError(f"{name} differs from {REPO}@{REVISION}")
    index = json.loads((root / "model.safetensors.index.json").read_text())
    shards = sorted(set(index["weight_map"].values()))
    if require_weights:
        for name, expected in WEIGHT_SHA256.items():
            if not (root / name).is_file():
                raise FileNotFoundError(f"stage the complete pinned Flash snapshot; missing {root / name}")
            if file_sha256(root / name) != expected:
                raise ValueError(f"{name} failed the pinned Flash Git LFS SHA-256 check")
    return {"repo": REPO, "revision": REVISION, "backbone_shards": shards,
            "indexed_backbone_bytes": index["metadata"]["total_size"],
            "typed_head": "clair_head.safetensors", "model_class": "Qwen3_5ForConditionalGeneration",
            "verified_weight_files": list(WEIGHT_SHA256) if require_weights else []}


def release_module(root, name):
    """HF snapshots symlink individual files to blobs, so compare the files themselves."""
    root = Path(root).resolve()
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    module = importlib.import_module(name)
    expected = root / (name.replace(".", "/") + ".py")
    if Path(module.__file__).resolve() != expected.resolve():
        raise ImportError(f"{name} was already loaded from a different release directory")
    return module
