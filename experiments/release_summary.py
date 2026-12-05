"""Recompute the published matched evaluation from saved predictions, without a GPU."""
from __future__ import annotations

import gzip
import json
import random
import statistics
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
DATA = HERE.parent / "datasets"
METRICS = ("residue_f1", "residue_iou", "exact_match")


def records(path):
    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rt", encoding="utf-8") as handle:
        rows = [json.loads(line) for line in handle]
    result = {r["id"]: r for r in rows}
    if len(result) != len(rows):
        raise ValueError(f"Duplicate row ID in {path}")
    return result


def group_interval(groups, draws=10000):
    # Preserve protein groups and both question phrasings of each assertion.
    pairs = list(groups.values())
    rng = random.Random(20261205)
    sampled = []
    for _ in range(draws):
        units = rng.choices(pairs, k=len(pairs))
        sampled.append(sum(x[0] for x in units) / sum(x[1] for x in units))
    sampled.sort()
    return [sampled[round((draws - 1) * q)] for q in (0.025, 0.975)]


def compare(tuned, control, pairs, left="adapted", right="native", same_question=True):
    totals = {key: [0., 0.] for key in METRICS}
    groups = defaultdict(lambda: [0., 0])
    proteins = set()
    for a, b in pairs:
        x, y = tuned[a], control[b]
        fields = ["protein_id", "group", "sequence_length", "gold"]
        if same_question:
            fields.append("question")
        if any(x[k] != y[k] for k in fields):
            raise ValueError(f"Paired target mismatch at {a}")
        proteins.add(x["protein_id"])
        sx, sy = x["scores"][left], y["scores"][right]
        for k in METRICS:
            totals[k][0] += sx[k]
            totals[k][1] += sy[k]
        g = groups[x["group"]]
        g[0] += sx["residue_f1"] - sy["residue_f1"]
        g[1] += 1
    n = sum(g[1] for g in groups.values())
    return {"rows": n, "proteins": len(proteins), "groups": len(groups),
            "means": {k: {"candidate": v[0] / n, "control": v[1] / n} for k, v in totals.items()},
            "f1_delta": (totals["residue_f1"][0] - totals["residue_f1"][1]) / n,
            "f1_delta_95pct_group_bootstrap": group_interval(groups),
            "f1_delta_equal_weight_per_group": statistics.mean(x[0] / x[1] for x in groups.values())}


def main():
    report = {}
    for split in ("train", "test", "validation", "audit", "learner"):
        base_dir = "native" if split == "test" else "deep"
        base = records(HERE / base_dir / split / "predictions.jsonl")
        adapted = records(HERE / "readout" / split / "predictions.jsonl")
        lora = records(HERE / "deep" / split / "predictions.jsonl")
        gold = records(DATA / ("learner" if split == "learner" else "standardized") /
                       (("test" if split == "learner" else split) + ".jsonl.gz"))
        if set(gold) != set(base) or set(gold) != set(adapted) or set(gold) != set(lora):
            raise ValueError(f"Missing predictions on {split}")
        for k, row in gold.items():
            if row["spans"] != adapted[k]["gold"] or row["question"] != adapted[k]["question"]:
                raise ValueError(f"Gold annotation mismatch at {k}")
        pairs = [(i, i) for i in sorted(gold)]
        report[split] = {arm: compare(records_, base, pairs) for arm, records_ in
                         [("readout", adapted), ("lora", lora)]}
    learner = records(DATA / "learner" / "test.jsonl.gz")
    originals = records(DATA / "learner" / "paired_original" / "test.jsonl.gz")
    pairs = [(r["id"], r["provenance"]["wording"]["original_question_id"]) for r in learner.values()]
    if set(originals) != {b for _, b in pairs} or any(
        learner[a]["provenance"]["assertion_id"] != originals[b]["provenance"]["assertion_id"]
        for a, b in pairs
    ):
        raise ValueError("Learner control assertions differ")
    challenge = {}
    for arm, variant, control in [("readout", "adapted", "readout"), ("deep", "adapted", "deep"),
                                  ("deep", "native", "native")]:
        challenge[arm + "_" + variant] = compare(
            records(HERE / arm / "learner" / "predictions.jsonl"),
            records(HERE / control / "test" / "predictions.jsonl"), pairs,
            left=variant, right=variant, same_question=False)
    report["learner_vs_original"] = challenge
    (HERE / "release_metrics.json").write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")


if __name__ == "__main__":
    main()
