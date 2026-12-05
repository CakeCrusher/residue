"""Span-set exact match, union-based residue metrics, and matched boundary errors."""

from __future__ import annotations

from collections import Counter


def _union(spans):
    intervals = []
    for start, end in sorted(spans):
        if intervals and start <= intervals[-1][1] + 1:
            intervals[-1] = (intervals[-1][0], max(end, intervals[-1][1]))
        else:
            intervals.append((start, end))
    return intervals


def score(gold, predicted) -> dict:
    gold, predicted = sorted(set(gold)), sorted(set(predicted))
    reference, answer = _union(gold), _union(predicted)
    gold_size = sum(b - a + 1 for a, b in reference)
    pred_size = sum(b - a + 1 for a, b in answer)
    overlap = i = j = 0
    while i < len(reference) and j < len(answer):
        a, b = reference[i]
        c, d = answer[j]
        overlap += max(0, min(b, d) - max(a, c) + 1)
        if b <= d:
            i += 1
        else:
            j += 1
    size = gold_size + pred_size
    result = {"exact_match": int(gold == predicted), "residue_f1": 2 * overlap / size if size else 1.0,
              "residue_iou": overlap / (size - overlap) if size else 1.0,
              "gold_residues": gold_size, "predicted_residues": pred_size, "overlap_residues": overlap,
              "gold_spans": len(gold), "predicted_spans": len(predicted), "offset_pairs": 0,
              "start_absolute_error_sum": 0, "end_absolute_error_sum": 0,
              "start_signed_error_sum": 0, "end_signed_error_sum": 0}
    if gold and len(gold) == len(predicted):
        result["offset_pairs"] = len(gold)
        for (a, b), (c, d) in zip(gold, predicted):
            result["start_absolute_error_sum"] += abs(c - a)
            result["end_absolute_error_sum"] += abs(d - b)
            result["start_signed_error_sum"] += c - a
            result["end_signed_error_sum"] += d - b
    return result


class Scores:
    def __init__(self):
        self.totals = Counter()

    def add(self, score_row: dict):
        self.totals.update(score_row)
        self.totals["rows"] += 1
        self.totals["gold_empty_rows"] += score_row["gold_spans"] == 0
        self.totals["predicted_empty_rows"] += score_row["predicted_spans"] == 0
        self.totals["both_empty_rows"] += (score_row["gold_spans"] == score_row["predicted_spans"] == 0
                                          and not score_row.get("invalid_decode_rows"))

    def summary(self):
        t = self.totals
        size = t["gold_residues"] + t["predicted_residues"]
        result = {key: t[key] for key in ("rows", "gold_spans", "predicted_spans", "gold_residues",
                  "predicted_residues", "overlap_residues", "offset_pairs", "gold_empty_rows",
                  "predicted_empty_rows", "both_empty_rows", "invalid_decode_rows")}
        for key in ("exact_match", "residue_f1", "residue_iou"):
            result[key] = t[key] / t["rows"] if t["rows"] else None
        result["micro_residue_f1"] = (2 * t["overlap_residues"] / size if size else
                                      (1.0 if t["rows"] and not t["invalid_decode_rows"] else None))
        for edge in ("start", "end"):
            for error, name in (("absolute", "mae"), ("signed", "mean_signed_error")):
                result[f"{edge}_{name}"] = (t[f"{edge}_{error}_error_sum"] / t["offset_pairs"]
                                               if t["offset_pairs"] else None)
        return result
