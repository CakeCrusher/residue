"""Streaming access to the standardized, 1-based inclusive localization records."""

from __future__ import annotations

import gzip
import hashlib
import json
import os
import random
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator


SPLITS = ("train", "validation", "test", "audit")
Span = tuple[int, int]


def spans_from_json(values: list, length: int) -> list[Span]:
    if not isinstance(values, list):
        raise ValueError("spans must be a list")
    spans = set()
    for value in values:
        start, end = value["start"], value["end"]
        if type(start) is not int or type(end) is not int or not 1 <= start <= end <= length:
            raise ValueError(f"invalid inclusive interval {value!r} for length {length}")
        spans.add((start, end))
    return sorted(spans)


def spans_to_json(spans) -> list[dict]:
    return [{"start": start, "end": end} for start, end in sorted(set(spans))]


def validate_input(protein_id: str, sequence: str, question: str) -> None:
    if not isinstance(protein_id, str) or not protein_id.strip():
        raise ValueError("protein_id must be a nonempty string")
    if not isinstance(sequence, str) or not sequence or not sequence.isascii() or not sequence.isalpha():
        raise ValueError("sequence must contain contiguous ASCII residue letters")
    if not isinstance(question, str) or not question.strip():
        raise ValueError("question must be a nonempty string")


@dataclass(frozen=True)
class Example:
    id: str
    protein_id: str
    sequence: str
    question: str
    spans: list[Span]
    source: str
    group: str
    split: str

    @classmethod
    def parse(cls, row: dict, split: str) -> Example:
        if row["split"] != split:
            raise ValueError(f"row declares split {row['split']!r}, expected {split!r}")
        for key in ("id", "source", "group"):
            if not isinstance(row[key], str) or not row[key].strip():
                raise ValueError(f"{key} must be a nonempty string")
        validate_input(row["protein_id"], row["sequence"], row["question"])
        return cls(row["id"], row["protein_id"], row["sequence"], row["question"],
                   spans_from_json(row["spans"], len(row["sequence"])),
                   row["source"], row["group"], split)


class SplitData:
    """Scan once for identity/coverage. Read selected rows in bounded memory on each pass."""

    def __init__(self, directory, split: str, limit: int | None = None, seed: int = 17):
        if split not in SPLITS:
            raise ValueError(f"unknown split {split!r}")
        if limit is not None and limit <= 0:
            raise ValueError("sample limit must be positive")
        self.path = Path(directory) / f"{split}.jsonl.gz"
        self.split, self.seed = split, seed
        self.total = 0
        self.source_counts = Counter()
        digest = hashlib.sha256()
        with gzip.open(self.path, "rb") as src:
            self._file_identity = self._identity(src)
            for index, line in enumerate(src):
                example = self._parse(line, index)
                self.total += 1
                self.source_counts[example.source] += 1
                digest.update(line)
            self._assert_same_file(src)
        self.digest = digest.hexdigest()
        self.count = self.total if limit is None else min(limit, self.total)
        self.indices = None
        if self.count < self.total:
            self.indices = set(random.Random(seed).sample(range(self.total), self.count))

    def _parse(self, line: bytes, index: int) -> Example:
        try:
            return Example.parse(json.loads(line), self.split)
        except (ValueError, TypeError, KeyError) as exc:
            raise ValueError(f"{self.path}:{index + 1}: {exc}") from exc

    @staticmethod
    def _identity(stream):
        stat = os.fstat(stream.fileno())
        return stat.st_dev, stat.st_ino, stat.st_mtime_ns, stat.st_size

    def _assert_same_file(self, stream):
        if self._identity(stream) != self._file_identity:
            raise RuntimeError(f"{self.path} changed during this run; start from a stable dataset snapshot")

    def manifest(self) -> dict:
        return {"split": self.split, "sha256_uncompressed": self.digest, "seed": self.seed,
                "total_rows": self.total, "selected_rows": self.count,
                "total_by_source": dict(self.source_counts)}

    def rows(self, epoch: int | None = None, buffer_size: int = 64) -> Iterator[Example]:
        """Evaluation uses file order. Epochs use a deterministic bounded shuffle."""
        if buffer_size < 1:
            raise ValueError("shuffle buffer must be positive")
        rng = random.Random(f"{self.seed}/{epoch}")
        buffer = []
        with gzip.open(self.path, "rb") as src:
            self._assert_same_file(src)
            for index, line in enumerate(src):
                if self.indices is not None and index not in self.indices:
                    continue
                item = self._parse(line, index)
                if epoch is None:
                    yield item
                elif len(buffer) < buffer_size:
                    buffer.append(item)
                else:
                    slot = rng.randrange(buffer_size)
                    yield buffer[slot]
                    buffer[slot] = item
            self._assert_same_file(src)
        rng.shuffle(buffer)
        yield from buffer
