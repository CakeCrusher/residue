"""Stage the public Flash source and metadata for inspection, without weights."""

import argparse
import json
from pathlib import Path
from urllib.parse import quote
from urllib.request import urlopen


if __package__:
    from .release import REPO, REVISION
else:
    from release import REPO, REVISION


def stage(destination: Path):
    url = f"https://huggingface.co/api/models/{REPO}/revision/{REVISION}?blobs=true"
    with urlopen(url, timeout=45) as response:
        metadata = json.load(response)
    revision = metadata["sha"]
    if revision != REVISION:
        raise ValueError("unexpected Flash repository revision")
    destination.mkdir(parents=True, exist_ok=True)
    (destination / "repository.json").write_text(json.dumps(metadata, indent=2))
    for entry in metadata["siblings"]:
        name = entry["rfilename"]
        path = Path(name)
        if path.is_absolute() or ".." in path.parts:
            raise ValueError(f"invalid repository path {name!r}")
        if path.suffix not in {".py", ".md", ".toml", ".json", ".txt", ".jinja"}:
            continue
        url = f"https://huggingface.co/{REPO}/resolve/{revision}/{quote(name)}"
        with urlopen(url, timeout=60) as response:
            content = response.read(32 * 1024 * 1024 + 1)
        if len(content) > 32 * 1024 * 1024:
            raise ValueError(f"unexpectedly large metadata file {name}")
        out = destination / path
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(content)
    print(f"Staged {REPO} metadata at {revision} in {destination}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    stage(parser.parse_args().destination)
