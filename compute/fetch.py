"""Download selected study artifacts without copying model shards or optimizer state."""
from __future__ import annotations
import argparse
import os
from pathlib import Path, PurePosixPath
import tempfile
import modal


def download(remote: str, local: Path, names: list[str]):
    volume = modal.Volume.from_name('residue-clairic-study-v1')
    local.mkdir(parents=True, exist_ok=True)
    for name in names:
        path = PurePosixPath(name)
        if path.is_absolute() or '..' in path.parts:
            raise ValueError(name)
        dest = local / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as tmp:
            try:
                n = volume.read_file_into_fileobj(str(PurePosixPath(remote) / path), tmp)
                tmp.flush()
                os.replace(tmp.name, dest)
            finally:
                Path(tmp.name).unlink(missing_ok=True)
        print(f'{dest} ({n} bytes)')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('remote')
    parser.add_argument('local', type=Path)
    parser.add_argument('names', nargs='+')
    args = parser.parse_args()
    download(args.remote, args.local, args.names)
