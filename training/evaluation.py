"""Paired streaming evaluation. Only input columns cross the prediction boundary."""

from __future__ import annotations

import json
import os
from collections import Counter, defaultdict
from pathlib import Path

from .data import SplitData, spans_from_json, spans_to_json
from .metrics import Scores, score
from .storage import bind_run, run_lock, write_json


class Report:
    def __init__(self, variants):
        self.variants = variants
        self.overall = {v: Scores() for v in variants}
        self.sources = defaultdict(lambda: {v: Scores() for v in variants})
        self.coverage = Counter()
        self.minimum = None
        self.maximum = None
        self.paired = Counter()

    def add(self, row: dict):
        length = row["sequence_length"]
        self.coverage["rows"] += 1
        self.coverage["input_residues"] += length
        self.coverage["multiple_span_rows"] += len(row["gold"]) > 1
        furthest = 0
        overlapping = False
        for span in row["gold"]:
            overlapping |= span["start"] <= furthest
            furthest = max(furthest, span["end"])
        self.coverage["overlapping_gold_rows"] += overlapping
        self.minimum = length if self.minimum is None else min(length, self.minimum)
        self.maximum = length if self.maximum is None else max(length, self.maximum)
        for variant in self.variants:
            result = row["scores"][variant]
            self.overall[variant].add(result)
            self.sources[row["source"]][variant].add(result)
        base, adapted = row["scores"]["base"], row["scores"]["adapted"]
        difference = adapted["residue_f1"] - base["residue_f1"]
        self.paired["f1_improved_rows" if difference > 0 else
                    "f1_decreased_rows" if difference < 0 else "f1_tied_rows"] += 1

    def summary(self, identity):
        data = identity["data"]
        results = {v: stats.summary() for v, stats in self.overall.items()}
        coverage = {key: self.coverage[key] for key in
                    ("rows", "input_residues", "multiple_span_rows", "overlapping_gold_rows")}
        coverage.update(min_length=self.minimum, max_length=self.maximum,
                        fraction_of_split=coverage["rows"] / data["total_rows"] if data["total_rows"] else None)
        deltas = {k: results["adapted"][k] - results["base"][k] if self.coverage["rows"] else None
                  for k in ("exact_match", "residue_f1", "residue_iou")}
        by_source = {}
        for source, total in data["total_by_source"].items():
            reports = {v: s.summary() for v, s in self.sources[source].items()}
            by_source[source] = {"rows_in_split": total, "fraction_evaluated": reports["base"]["rows"] / total,
                                 "models": reports}
        return {"run": identity, "coverage": coverage, "models": results, "by_source": by_source,
                "adapted_minus_base": deltas,
                "paired_f1_counts": {k: self.paired[k] for k in
                                     ("f1_improved_rows", "f1_tied_rows", "f1_decreased_rows")}}


def _predict_row(engine, example, variants):
    length = len(example.sequence)
    predictions = engine.predict_variants(example.protein_id, example.sequence, example.question)
    if set(predictions) != set(variants):
        raise ValueError("prediction variants differ from the run manifest")
    scores = {}
    for name, output in predictions.items():
        pred = spans_from_json(output["spans"], length)
        scores[name] = score(example.spans, pred)
        scores[name]["invalid_decode_rows"] = int(not output.get("decode_ok", True))
        if scores[name]["invalid_decode_rows"]:
            for key in ("exact_match", "residue_f1", "residue_iou", "overlap_residues", "offset_pairs",
                        "start_absolute_error_sum", "end_absolute_error_sum", "start_signed_error_sum",
                        "end_signed_error_sum"):
                scores[name][key] = 0.0
    return {"id": example.id, "protein_id": example.protein_id, "question": example.question,
            "source": example.source, "group": example.group, "split": example.split,
            "sequence_length": length, "gold": spans_to_json(example.spans),
            "predictions": predictions, "scores": scores}


def evaluate_pairs(engine, data: SplitData, output_dir, *, resume=False) -> dict:
    """engine.identity describes decoder, base revision, adapter and named variants."""
    out = Path(output_dir)
    variants = engine.identity["variants"]
    identity = {"format": 1, "model": engine.identity, "data": data.manifest()}
    with run_lock(out):
        bind_run(out, identity, resume)
        partial, final = out / "predictions.jsonl.partial", out / "predictions.jsonl"
        rows = iter(data.rows())
        report = Report(variants)
        current = final if final.exists() else partial
        with current.open("r+b" if current.exists() else "w+b") as stream:
            while True:
                start = stream.tell()
                line = stream.readline()
                if not line:
                    break
                if not line.endswith(b"\n") and current == partial:
                    stream.seek(start)
                    stream.truncate()
                    break
                row = json.loads(line)
                item = next(rows, None)
                if item is None or (item.id, item.protein_id) != (row["id"], row["protein_id"]):
                    raise ValueError("saved predictions disagree with the selected split order")
                report.add(row)
            for example in rows:
                if current == final:
                    raise ValueError("published predictions are incomplete")
                row = _predict_row(engine, example, variants)
                stream.write((json.dumps(row, separators=(",", ":"), allow_nan=False) + "\n").encode())
                stream.flush()
                report.add(row)
            os.fsync(stream.fileno())
        if current == partial:
            os.replace(partial, final)
        summary = report.summary(identity)
        write_json(out / "metrics.json", summary)
        return summary
