"""Additional precision, recall and exact endpoint counts beside the study's metrics."""

import hashlib
import json
from collections import Counter, defaultdict
from pathlib import Path

from .data import SplitData, spans_from_json
from .metrics import Scores, score


def _ratio(hit, total):
    return hit / total if total else None


class EndpointScores(Scores):
    def observe(self, gold, predicted, scored):
        self.add(scored)
        t = self.totals
        predicted_size = scored["predicted_residues"]
        gold_size = scored["gold_residues"]
        overlap = scored["overlap_residues"]
        if predicted_size:
            t["precision_row_sum"] += overlap / predicted_size
            t["precision_rows"] += 1
        if gold_size:
            t["recall_row_sum"] += overlap / gold_size
            t["recall_rows"] += 1
        correct, answer = set(gold), set(predicted)
        t["exact_span_hits"] += len(correct & answer)
        for index, edge in enumerate(("start", "end")):
            reference = {s[index] for s in correct}
            positions = {s[index] for s in answer}
            t[f"{edge}_hits"] += len(reference & positions)
            t[f"gold_{edge}_count"] += len(reference)
            t[f"predicted_{edge}_count"] += len(positions)

    def summary(self):
        result = super().summary()
        t = self.totals
        result.update(
            micro_residue_precision=_ratio(t["overlap_residues"], t["predicted_residues"]),
            micro_residue_recall=_ratio(t["overlap_residues"], t["gold_residues"]),
            macro_precision_on_nonempty_predictions=_ratio(t["precision_row_sum"], t["precision_rows"]),
            macro_recall_on_nonempty_gold=_ratio(t["recall_row_sum"], t["recall_rows"]),
            precision_rows=t["precision_rows"], recall_rows=t["recall_rows"],
            false_positive_residues=t["predicted_residues"] - t["overlap_residues"],
            false_negative_residues=t["gold_residues"] - t["overlap_residues"],
            null_rejection_rate=_ratio(t["both_empty_rows"], t["gold_empty_rows"]),
            exact_span_hits=t["exact_span_hits"],
            micro_exact_span_f1=_ratio(2 * t["exact_span_hits"], t["gold_spans"] + t["predicted_spans"]),
        )
        for edge in ("start", "end"):
            result[f"micro_{edge}_f1"] = _ratio(2 * t[f"{edge}_hits"],
                                               t[f"gold_{edge}_count"] + t[f"predicted_{edge}_count"])
        return result


def inspect_trace(predictions, data_dir, original_data_dir=None):
    """Offline analysis of existing development predictions, including earlier study snapshots."""
    development = SplitData(data_dir, "test")
    lookup = {r.id: r for r in development.rows()}
    original = SplitData(original_data_dir, "test") if original_data_dir else None
    prior = {r.id: r for r in original.rows()} if original is not None else {}
    metrics_file = Path(predictions).with_name("metrics.json")
    if original is not None and metrics_file.is_file():
        expected = json.loads(metrics_file.read_text())["run"]["data"]["sha256_uncompressed"]
        if original.digest != expected:
            raise ValueError("archived original split differs from the trace's paired metrics manifest")
    strata = defaultdict(EndpointScores)
    counts = defaultdict(Counter)
    seen = set()
    with Path(predictions).open() as stream:
        for line in stream:
            row = json.loads(line)
            if row["split"] != "test" or row["id"] in seen:
                raise ValueError("trace inspection requires unique rows from the designated iteration split")
            seen.add(row["id"])
            length = row["sequence_length"]
            gold = spans_from_json(row["gold"], length)
            item = lookup.get(row["id"])
            retained = (item is not None and item.protein_id == row["protein_id"] and item.question == row["question"]
                        and len(item.sequence) == length and item.spans == gold)
            if retained and original is not None:
                previous = prior.get(row["id"])
                retained = previous is not None and previous.sequence == item.sequence
            encoded_hash = row["predictions"]["adapted"].get("sequence_sha256")
            if retained and encoded_hash is not None:
                retained = hashlib.sha256(item.sequence.upper().encode()).hexdigest() == encoded_hash
            populations = ["supplied_iteration_trace"]
            if retained:
                populations.append("matching_current_iteration_rows")
            if not gold:
                kind = "null"
            elif len(gold) == 1:
                kind = "single_site" if gold[0][0] == gold[0][1] else "single_interval"
            else:
                kind = "multiple_singletons" if all(a == b for a, b in gold) else "multiple_other_intervals"
            for arm in ("base", "adapted"):
                spans = spans_from_json(row["predictions"][arm]["spans"], length)
                scored = score(gold, spans)
                for population in populations:
                    for shape in ("all", kind):
                        group = (population, arm, shape)
                        strata[group].observe(gold, spans, scored)
                        counts[group].update({"nonempty_predictions": bool(spans),
                                              "first_prediction_at_1": bool(spans and spans[0][0] == 1),
                                              "first_gold_at_1": bool(gold and gold[0][0] == 1),
                                              "rows_with_residue_overlap": scored["overlap_residues"] > 0})
    reports = {}
    for (population, arm, shape), stats in sorted(strata.items()):
        reports.setdefault(population, {}).setdefault(arm, {})[shape] = {
            **stats.summary(), **counts[population, arm, shape]}
    return {"current_iteration": development.manifest(), "original_iteration": original.manifest() if original else None,
            "populations": reports}
