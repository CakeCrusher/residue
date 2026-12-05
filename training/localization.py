"""Residue windows, structural labels and the public extraction coordinate format."""

from __future__ import annotations

import re
from dataclasses import dataclass


FIELD = "segments"
PROMPT_VERSION = 1
COORDINATES = r"[1-9][0-9]*-[1-9][0-9]*(,[1-9][0-9]*-[1-9][0-9]*)*"


@dataclass(frozen=True)
class Window:
    start: int
    stop: int
    core_start: int
    core_stop: int

    @property
    def owned(self):
        return slice(self.core_start - self.start, self.core_stop - self.start)


def windows(length: int, width: int, halo: int):
    """Half-open intervals internally. Every residue belongs to exactly one core."""
    if not 0 <= 2 * halo < width or length < 1:
        raise ValueError("require length > 0 and 0 <= 2 * halo < width")
    if length <= width:
        yield Window(0, length, 0, length)
        return
    step = width - 2 * halo
    for core in range(0, length, step):
        end = min(length, core + step)
        yield Window(max(0, core - halo), min(length, end + halo), core, end)


def gold_tags(length, spans):
    """Adjacent annotations retain their B tags. Overlapping annotations supervise their union."""
    disjoint = []
    for start, end in sorted(spans):
        if disjoint and start <= disjoint[-1][1]:
            disjoint[-1] = (disjoint[-1][0], max(end, disjoint[-1][1]))
        else:
            disjoint.append((start, end))
    tags = [0] * length
    for start, end in disjoint:
        tags[start - 1] = 1
        tags[start:end] = [2] * (end - start)
    return tags


def tag_record(sequence, question, window):
    text = " ".join(sequence[window.start:window.stop].upper())
    instructions = (f"{question}\nThe input shows residues {window.start + 1} through {window.stop} "
                    f"of {len(sequence)}. Select each matching contiguous segment in sequence order, "
                    "including repeated segments. Return an empty list if there are no matches.")
    return {"input": text, "fields": {FIELD: {"type": "list", "items": "text", "instructions": instructions}},
            "_meta": {"construction": "evidence-v1"}}


def native_request(sequence, question, window):
    """Ask System One for structural positions. Repeated residue strings remain distinguishable."""
    state = " ".join(f"{i + 1}={sequence[i].upper()}" for i in range(window.start, window.stop))
    instructions = (f"{question}\nThe document labels each residue with its 1-based position. "
                    f"Give every matching segment visible in positions {window.start + 1} "
                    f"through {window.stop}, clipping each interval to these bounds. "
                    "Write inclusive start-end pairs in order, separated by commas without spaces. "
                    "Repeat the position for a single residue. Return null for no match.")
    return {"state": state, "fields": {FIELD: {"type": "text", "nullable": True, "knowledge": True,
                                              "pattern": "^" + COORDINATES + "$", "instructions": instructions}}}


def native_intervals(value, window):
    if value is None:
        return []
    if not isinstance(value, str) or not re.fullmatch(COORDINATES, value):
        raise ValueError("malformed native coordinates")
    spans = []
    for part in value.split(","):
        start, end = map(int, part.split("-"))
        if not window.start < start <= end <= window.stop:
            raise ValueError("native coordinates outside requested window")
        spans.append((start, end))
    return sorted(set(spans))
