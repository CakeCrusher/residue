"""Small atomic artifacts and a single writer per run directory."""

from __future__ import annotations

import fcntl
import json
import os
import tempfile
from contextlib import contextmanager
from pathlib import Path


def write_json(path: Path, value) -> None:
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, prefix=f".{path.name}.",
                                         suffix=".tmp", delete=False) as out:
            tmp = Path(out.name)
            json.dump(value, out, indent=2, sort_keys=True, allow_nan=False)
            out.write("\n")
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, path)
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)


@contextmanager
def run_lock(directory: Path):
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / ".writer.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RuntimeError(f"another writer is using {directory}") from exc
        yield


def bind_run(directory: Path, identity: dict, resume: bool) -> None:
    path = directory / "run.json"
    if path.exists():
        if not resume:
            raise FileExistsError(f"{path} exists; use --resume or a new output directory")
        if json.loads(path.read_text()) != identity:
            raise ValueError(f"data, model or settings differ from {path}")
    else:
        if any(p.name != ".writer.lock" and not p.match(".run.json.*.tmp") for p in directory.iterdir()):
            raise FileExistsError(f"choose a fresh run directory; found other files in {directory}")
        write_json(path, identity)
