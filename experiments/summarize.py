#!/usr/bin/env python3
"""Score explicit evaluation traces on one standardized split using the standard library.

Run python3 experiments/summarize.py compare --help or wording --help for usage.
Both commands read only their named inputs. All coordinates are one-based inclusive.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import os
import random
import sys
import tempfile
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import NamedTuple

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from training.data import Example, spans_from_json
from training.metrics import Scores, score


MACROS = {
    "macro_residue_f1": "residue_f1",
    "macro_residue_iou": "residue_iou",
    "exact_span_set_match": "exact_match",
    "macro_exact_interval_f1": "exact_interval_f1",
}
TITLES = {
    "macro_residue_f1": "Macro residue F1",
    "macro_residue_iou": "Macro residue IoU",
    "exact_span_set_match": "Exact span-set match",
    "macro_exact_interval_f1": "Macro exact-interval F1",
    "micro_residue_precision": "Micro residue precision",
    "micro_residue_recall": "Micro residue recall",
    "micro_residue_f1": "Micro residue F1",
}
ROLES = {"train": "model fitting", "test": "iteration and development",
         "validation": "held-out validation", "audit": "sealed final evaluation"}


@dataclass(frozen=True)
class Target:
    assertion_id: str
    protein_id: str
    sequence: str
    gold: tuple
    split: str
    group: str
    family: str
    source: str
    kind: str
    feature: str


@dataclass(frozen=True)
class Question:
    id: str
    text: str
    target: Target
    original_id: str | None


@dataclass
class Assertion:
    target: Target
    rows: int
    totals: dict[str, Counter]


def nonempty(value, field):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field} must be a nonempty string")
    return value


def read_jsonl(path, parse):
    records = {}
    digest = hashlib.sha256()
    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rb") as stream:
        before = os.fstat(stream.fileno())
        for line_no, line in enumerate(stream, 1):
            digest.update(line)
            try:
                row = json.loads(line.decode("utf-8"))
                if not isinstance(row, dict):
                    raise ValueError("expected a JSON object")
                row_id = nonempty(row["id"], "id")
                if row_id in records:
                    raise ValueError(f"duplicate row ID {row_id!r}")
                records[row_id] = parse(row)
            except (KeyError, TypeError, ValueError) as exc:
                raise ValueError(f"{path}:{line_no}: {exc}") from exc
        after = os.fstat(stream.fileno())
        if (before.st_mtime_ns, before.st_size) != (after.st_mtime_ns, after.st_size):
            raise ValueError(f"{path}: input changed while being read")
    if not records:
        raise ValueError(f"{path}: empty input file")
    return records, {"path": str(path), "rows": len(records), "sha256_uncompressed": digest.hexdigest()}


def parse_question(row):
    split = nonempty(row["split"], "split")
    example = Example.parse(row, split)
    prov = row["provenance"]
    target = Target(nonempty(prov["assertion_id"], "assertion_id"), example.protein_id,
                    example.sequence, tuple(example.spans), split, example.group,
                    nonempty(prov["family"], "family"), example.source,
                    nonempty(row["kind"], "kind"), nonempty(row["feature"], "feature"))
    wording = prov.get("wording", {})
    if not isinstance(wording, dict):
        raise ValueError("provenance.wording must be an object")
    original = wording.get("original_question_id")
    if "original_question_id" in wording:
        nonempty(original, "original_question_id")
    return Question(example.id, example.question, target, original)


def load_split(path):
    questions, info = read_jsonl(path, parse_question)
    split = next(iter(questions.values())).target.split
    targets = {}
    for q in questions.values():
        t = q.target
        if t.split != split:
            raise ValueError(f"{path}: mixed split names {split!r} and {t.split!r}")
        if targets.setdefault(t.assertion_id, t) != t:
            raise ValueError(f"{path}: conflicting targets for assertion {t.assertion_id!r}")
    return questions, {**info, "split": split, "role": ROLES.get(split)}


def score_output(target, output, variant):
    if not isinstance(output, dict):
        raise ValueError(f"prediction {variant!r} must be an object with spans")
    if variant == "native" and "decode_ok" not in output:
        raise ValueError("the public native output must include its decode_ok flag")
    ok = output.get("decode_ok", True)
    if type(ok) is not bool:
        raise ValueError(f"{variant}.decode_ok must be a boolean")
    if "sequence_sha256" in output:
        digest = hashlib.sha256(target.sequence.encode("ascii")).hexdigest()
        if output["sequence_sha256"] != digest:
            raise ValueError(f"{variant}.sequence_sha256 differs from the split sequence")
    pred = spans_from_json(output["spans"], len(target.sequence))
    result = score(target.gold, pred)
    # Same invalid-decode convention as training.evaluation._predict_row. A failed
    # window can leave partial spans, whose emitted sizes still enter the denominators.
    if not ok:
        for key in ("residue_f1", "residue_iou", "exact_match", "overlap_residues",
                    "offset_pairs", "start_absolute_error_sum", "end_absolute_error_sum",
                    "start_signed_error_sum", "end_signed_error_sum"):
            result[key] = 0
    hits = len(set(target.gold).intersection(pred)) if ok else 0
    span_count = len(target.gold) + len(pred)
    result.update(exact_interval_hits=hits, exact_interval_f1=2 * hits / span_count if span_count else int(ok),
                  invalid_decode_rows=int(not ok), valid_empty_rows=int(ok and not pred),
                  matched_endpoint_rows=int(result["offset_pairs"] > 0))
    return result


def score_record(row, questions, variants):
    q = questions.get(row["id"])
    if q is None:
        raise ValueError(f"row ID {row['id']!r} is absent from the supplied split")
    t = q.target
    expected = {"protein_id": t.protein_id, "question": q.text, "split": t.split,
                "group": t.group, "source": t.source, "sequence_length": len(t.sequence)}
    for key, value in expected.items():
        if type(row[key]) is not type(value) or row[key] != value:
            raise ValueError(f"{q.id}: {key} differs from the supplied split")
    if "sequence" in row and row["sequence"] != t.sequence:
        raise ValueError(f"{q.id}: sequence differs from the supplied split")
    if tuple(spans_from_json(row["gold"], len(t.sequence))) != t.gold:
        raise ValueError(f"{q.id}: gold span set differs from the supplied split")
    outputs = row["predictions"]
    result = {}
    for variant in variants:
        if not isinstance(outputs, dict) or variant not in outputs:
            raise ValueError(f"{q.id}: missing predictions[{variant!r}]")
        result[variant] = score_output(t, outputs[variant], variant)
    return result


def require_equal_ids(expected, actual, description):
    if actual != expected:
        missing, extra = expected - actual, actual - expected
        raise ValueError(f"{description}: missing {len(missing)} {sorted(missing)[:3]}, "
                         f"unexpected {len(extra)} {sorted(extra)[:3]}")


def load_models(questions, specs, allow_subset=False):
    """A subset may differ from the split only. Every model must cover exactly the same IDs."""
    by_path = defaultdict(dict)
    for name, (path, variant) in specs.items():
        by_path[path][name] = variant
    models, inputs = {}, {}
    expected = None if allow_subset else questions.keys()
    for path, columns in by_path.items():
        variants = sorted(set(columns.values()))
        records, info = read_jsonl(path, lambda row: score_record(row, questions, variants))
        if expected is None:
            expected = records.keys()
        else:
            require_equal_ids(expected, records.keys(), f"{path}: prediction row IDs")
        for name, variant in columns.items():
            models[name] = {row_id: scores[variant] for row_id, scores in records.items()}
            inputs[name] = {**info, "variant": variant}
    return models, inputs


def group_by(values, key):
    groups = defaultdict(list)
    for value in values:
        groups[key(value)].append(value)
    return dict(sorted(groups.items()))


def collect_assertions(questions, models):
    ids = sorted(next(iter(models.values())))
    members = group_by((questions[i] for i in ids), lambda q: q.target.assertion_id)
    assertions = []
    for qs in members.values():
        totals = {}
        for name, rows in models.items():
            acc = Scores()
            for q in qs:
                acc.add(rows[q.id])
            t = acc.totals
            t["assertions"] = 1
            for metric, row_metric in MACROS.items():
                t[metric] = t[row_metric] / len(qs)
            totals[name] = t
        assertions.append(Assertion(qs[0].target, len(qs), totals))
    return assertions


def coverage(questions, ids):
    """Show how much of the supplied split the matched rows and assertions represent."""
    def inventory(rows):
        ts = [q.target for q in rows]
        multiplicities = Counter(t.assertion_id for t in ts)
        return {"rows": len(ts), "assertions": len(multiplicities),
                "proteins": len({t.protein_id for t in ts}), "sequences": len({t.sequence for t in ts}),
                "families": len({t.family for t in ts}), "split_groups": len({t.group for t in ts}),
                "phrasings_per_assertion_histogram": dict(sorted(Counter(multiplicities.values()).items()))}

    selected = [questions[i] for i in sorted(ids)]
    full = list(questions.values())
    counts = Counter(q.target.assertion_id for q in full)
    used = Counter(q.target.assertion_id for q in selected)
    groups = {}
    for field in ("source", "group"):
        all_counts = Counter(getattr(q.target, field) for q in full)
        selected_counts = Counter(getattr(q.target, field) for q in selected)
        groups[field] = {k: {"in_split": n, "scored": selected_counts[k]} for k, n in sorted(all_counts.items())}
    complete = sum(n == counts[k] for k, n in used.items())
    return {"in_split": inventory(full), "scored": inventory(selected),
            "fraction_of_rows": len(selected) / len(full), "fraction_of_assertions": len(used) / len(counts),
            "fully_scored_assertions": complete, "partly_scored_assertions": len(used) - complete,
            "unscored_assertions": len(counts) - len(used), "rows_by_source": groups["source"],
            "rows_by_split_group": groups["group"]}


def ratio(numerator, denominator):
    return numerator / denominator if denominator else None


class Sums(NamedTuple):
    """Additive statistics sufficient to recompute all interval estimates on a cluster draw."""
    assertions: int
    rows: int
    invalid: int
    residue_f1: float
    iou: float
    exact: float
    interval_f1: float
    gold: int
    predicted: int
    overlap: int

    @classmethod
    def from_counts(cls, t):
        return cls(t["assertions"], t["rows"], t["invalid_decode_rows"], t["macro_residue_f1"],
                   t["macro_residue_iou"], t["exact_span_set_match"], t["macro_exact_interval_f1"],
                   t["gold_residues"], t["predicted_residues"], t["overlap_residues"])

    def metrics(self):
        size = self.gold + self.predicted
        micro_f1 = ratio(2 * self.overlap, size)
        if not size and self.rows and not self.invalid:
            micro_f1 = 1.0
        return {
            "macro_residue_f1": ratio(self.residue_f1, self.assertions),
            "macro_residue_iou": ratio(self.iou, self.assertions),
            "exact_span_set_match": ratio(self.exact, self.assertions),
            "macro_exact_interval_f1": ratio(self.interval_f1, self.assertions),
            "micro_residue_precision": ratio(self.overlap, self.predicted),
            "micro_residue_recall": ratio(self.overlap, self.gold), "micro_residue_f1": micro_f1,
        }


def pooled(items, name):
    total = Counter()
    for item in items:
        total.update(item.totals[name])
    return total


def diagnostics(t):
    counts = {k: t[k] for k in ("rows", "assertions", "gold_residues", "predicted_residues",
              "overlap_residues", "gold_spans", "predicted_spans", "exact_interval_hits", "gold_empty_rows",
              "predicted_empty_rows", "valid_empty_rows", "both_empty_rows", "invalid_decode_rows")}
    counts.update(exact_set_rows=t["exact_match"], false_spans=t["predicted_spans"] - t["exact_interval_hits"],
                  missed_spans=t["gold_spans"] - t["exact_interval_hits"],
                  false_positive_residues=t["predicted_residues"] - t["overlap_residues"],
                  false_negative_residues=t["gold_residues"] - t["overlap_residues"])
    endpoints = {"matched_rows": t["matched_endpoint_rows"], "offset_pairs": t["offset_pairs"]}
    for edge in ("start", "end"):
        for error, key in (("signed", "mean_signed_error"), ("absolute", "mae")):
            endpoints[f"{edge}_{key}"] = ratio(t[f"{edge}_{error}_error_sum"], t["offset_pairs"])
    return {"counts": counts, "question_macro": {k: ratio(t[v], t["rows"]) for k, v in MACROS.items()},
            "endpoints": endpoints, "null_rejection_rate": ratio(t["both_empty_rows"], t["gold_empty_rows"])}


def difference(left, right):
    return {k: 100 * (a - right[k]) if a is not None and right[k] is not None else None
            for k, a in left.items()}


def differences(metrics, pairs):
    return {f"{a}_minus_{b}": difference(metrics[a], metrics[b]) for a, b in pairs}


def quantile(sorted_values, p):
    index = (len(sorted_values) - 1) * p
    lo = int(index)
    return sorted_values[lo] + (index - lo) * (sorted_values[math.ceil(index)] - sorted_values[lo])


def confidence(samples, point):
    for values in samples.values():
        values.sort()
    return {k: {"limits": [quantile(v, .025), quantile(v, .975)] if point[k] is not None and len(v) >= 2 else None,
                "defined_draws": len(v)} for k, v in samples.items()}


def cluster_intervals(items, names, pairs, cluster, draws, seed, models, changes):
    groups = group_by(items, lambda item: getattr(item.target, cluster))
    blocks = {name: [Sums.from_counts(pooled(group, name)) for group in groups.values()] for name in names}
    n = len(groups)
    runs = draws if n >= 2 else 0
    rng = random.Random(seed)
    # Keep arms and contrasts in separate namespaces so custom model names cannot collide.
    samples = [{name: {key: [] for key in TITLES} for name in section} for section in (models, changes)]
    for _ in range(runs):
        indices = rng.choices(range(n), k=n)
        estimates = {}
        for name, blocks_for_model in blocks.items():
            chosen = (blocks_for_model[i] for i in indices)
            estimates[name] = Sums(*map(sum, zip(*chosen))).metrics()
        for draws_by_name, values in zip(samples, (estimates, differences(estimates, pairs))):
            for name, metrics in values.items():
                for key, value in metrics.items():
                    if value is not None:
                        draws_by_name[name][key].append(value)
    for section, draws_by_name in zip((models, changes), samples):
        for name, result in section.items():
            result["ci95"] = confidence(draws_by_name[name], result["metrics"])
    return {"clusters": n, "draws_run": runs}


def sizes(items):
    return {"rows": sum(i.rows for i in items), "assertions": len(items),
            "proteins": len({i.target.protein_id for i in items}), "families": len({i.target.family for i in items}),
            "split_groups": len({i.target.group for i in items})}


def stratum(items, names, pairs, args):
    totals = {name: pooled(items, name) for name in names}
    points = {name: Sums.from_counts(t).metrics() for name, t in totals.items()}
    models = {name: {"metrics": points[name], **diagnostics(t)} for name, t in totals.items()}
    changes = {k: {"metrics": v} for k, v in differences(points, pairs).items()}
    boot = cluster_intervals(items, names, pairs, args.cluster, args.draws, args.seed, models, changes)
    return {"coverage": sizes(items), "bootstrap": boot, "models": models, "paired_differences_pp": changes}


def answer_shape(spans):
    if not spans:
        return "null"
    points = sum(a == b for a, b in spans)
    if len(spans) == 1:
        return "single_site" if points else "single_range"
    if points == len(spans):
        return "multiple_sites"
    return "multiple_mixed" if points else "multiple_ranges"


def disjoint(spans):
    end = 0
    for a, b in spans:
        if end and a > end + 1:
            return True
        end = max(end, b)
    return False


def descriptive(items, names, pairs):
    points = {name: Sums.from_counts(pooled(items, name)).metrics() for name in names}
    return {"coverage": sizes(items), "models": points, "paired_differences_pp": differences(points, pairs)}


def analysis(assertions, names, pairs, args):
    strata = {"all": assertions,
              "single_site": [i for i in assertions if answer_shape(i.target.gold) == "single_site"],
              "disjoint": [i for i in assertions if disjoint(i.target.gold)]}
    slices = {k: stratum(items, names, pairs, args) for k, items in strata.items()}
    by = {}
    for key, select in (("family", lambda t: t.family), ("source", lambda t: t.source),
                        ("kind", lambda t: t.kind), ("answer_shape", lambda t: answer_shape(t.gold))):
        groups = group_by(assertions, lambda i: select(i.target))
        by[key] = {label: descriptive(items, names, pairs) for label, items in groups.items()}
    families = by["family"]
    family_means = {name: {k: math.fsum(f["models"][name][k] for f in families.values()) / len(families)
                           for k in MACROS} for name in names}
    return {"strata": slices, "descriptive_by": by,
            "family_balanced": {"families": len(families), "models": family_means,
                                "paired_differences_pp": differences(family_means, pairs)}}


def compare(args):
    questions, split = load_split(args.split)
    specs = {}
    if args.native:
        specs["native"] = (args.native, "native")
    if args.tuned:
        specs["tuned"] = (args.tuned, "adapted")
    for name, variant, path in args.model:
        nonempty(name, "model name")
        nonempty(variant, "variant")
        if name in specs or name == "native" or variant == "native":
            raise ValueError("use unique model names and supply the public native column via --native")
        specs[name] = (Path(path), variant)
    if not specs:
        raise ValueError("supply at least one of --native, --tuned or --model NAME KEY PATH")
    models, traces = load_models(questions, specs, args.allow_subset)
    pairs = [(name, "native") for name in specs if name != "native" and "native" in specs]
    assertions = collect_assertions(questions, models)
    scored_ids = next(iter(models.values())).keys()
    return {"split": split["split"], "role": split["role"], "inputs": {"split": split, "predictions": traces},
            "coverage": coverage(questions, scored_ids), "allow_subset": args.allow_subset,
            **analysis(assertions, specs, pairs, args)}


def wording_pairs(original, learner, use_pool):
    originals = group_by(original.values(), lambda q: q.target.assertion_id)
    learners = group_by(learner.values(), lambda q: q.target.assertion_id)
    if any(len(qs) != 1 for qs in learners.values()):
        raise ValueError("learner split must have exactly one wording per assertion")
    if not use_pool:
        require_equal_ids(learners.keys(), originals.keys(), "paired wording assertion IDs")
        if any(len(qs) != 1 for qs in originals.values()):
            raise ValueError("paired original split must have one control per assertion")
    matched = {}
    for aid, (rewrite,) in learners.items():
        if rewrite.original_id is not None:
            control = original.get(rewrite.original_id)
        elif use_pool:
            raise ValueError(f"{aid}: --original-pool requires wording.original_question_id")
        else:
            control = originals[aid][0]
        if control is None or control.target != rewrite.target:
            raise ValueError(f"{aid}: original control is missing or has a different assertion, protein, "
                             "sequence, label set or grouping metadata")
        if control.id == rewrite.id or control.text == rewrite.text:
            raise ValueError(f"{aid}: expected distinct original and learner question IDs and text")
        matched[rewrite.id] = control.id
    return matched


def wording(args):
    original, original_info = load_split(args.original_split)
    learner, learner_info = load_split(args.learner_split)
    matched = wording_pairs(original, learner, args.original_pool)
    old, old_info = load_models(original, {"original": (args.original, args.variant)})
    new, new_info = load_models(learner, {"learner": (args.learner, args.variant)})
    models = {"original": {i: old["original"][j] for i, j in matched.items()}, **new}
    transitions = Counter()
    labels = {(1, 1): "both_correct", (1, 0): "lost", (0, 1): "recovered", (0, 0): "both_incorrect"}
    for i in matched:
        before, after = models["original"][i]["exact_match"], models["learner"][i]["exact_match"]
        transitions[labels[before, after]] += 1
    assertions = collect_assertions(learner, models)
    return {"split": learner_info["split"], "role": learner_info["role"],
            "inputs": {"original_split": original_info, "learner_split": learner_info,
                       "predictions": {**old_info, **new_info}},
            "coverage": {"original": coverage(original, matched.values()), "learner": coverage(learner, matched)},
            "wording": {"original_pool": args.original_pool, "paired_assertions": len(matched),
                        "exact_transitions": {k: transitions[k] for k in
                                              ("both_correct", "lost", "recovered", "both_incorrect")}},
            **analysis(assertions, models, [("original", "learner")], args)}


def methods(args, null_assertions):
    null_note = ("This evaluation contains no null-gold assertions. Absent-site specificity is unmeasured."
                 if null_assertions == 0 else
                 f"This evaluation contains {null_assertions} empty-gold assertions. Null rejection counts valid empty answers.")
    return {
        "join": "Match unique row IDs and check protein ID, question, split, source, group, sequence length and the "
                "full gold span set against split metadata. Supplied sequences and selected outputs' sequence "
                "digests are checked when present. Scores are recomputed from the selected spans.",
        "macro": "Average question scores within each provenance.assertion_id, then weight each scored assertion equally. "
                 "question_macro gives the ordinary question-row mean used by training.metrics.",
        "micro": "Pool counts of covered residue positions over question rows. Each phrasing contributes its own "
                 "gold, prediction and overlap counts. Micro precision divides overlap by predicted residues, "
                 "recall by gold residues, and F1 divides twice the overlap by their summed sizes.",
        "spans": "Coordinates are one-based inclusive. Residue measures use the union of positions. Exact span-set "
                 "match preserves the boundaries of distinct intervals including adjacent ones. Exact-interval F1 "
                 "divides twice the number of exactly matched intervals by the sum of gold and predicted intervals.",
        "failures": "A valid empty/empty row scores one for macro F1, IoU and exact measures. An invalid decode "
                    "scores zero on these measures and gets zero overlap, interval hits and endpoint pairs. "
                    "Any emitted partial spans still count in the prediction denominators. Missing rows are join errors.",
        "undefined": "A zero precision or recall denominator gives null. With zero pooled gold and predicted residues, "
                     "micro F1 is one for a nonempty set of entirely valid rows and null otherwise. Empty strata "
                     "have zero counts and null estimates. Null rejection divides valid both-empty rows by gold-empty rows.",
        "diagnostics": "False and missed spans count predicted and gold intervals without exact-match credit. "
                       "Boundary errors compare sorted intervals on valid, nonempty, equal-count rows. Their "
                       "denominator is offset_pairs and signed error is prediction minus gold, in residues.",
        "slices": "single_site has one singleton gold interval. disjoint requires a gap of at least one uncovered "
                  "residue in the gold union. descriptive_by reports point estimates. family_balanced weights "
                  "each observed family equally after averaging its assertion scores.",
        "bootstrap": {"unit": args.cluster, "field": "group" if args.cluster == "group" else "provenance.family",
                      "requested_draws": args.draws, "seed": args.seed, "level": 0.95,
                      "method": "Within each stratum draw its observed clusters uniformly with replacement, "
                                "as many as observed. Keep every assertion, wording and model in a sampled cluster "
                                "with multiplicity. Recompute the metrics and paired differences on the same draw.",
                      "interval": "Percentiles 2.5 and 97.5 use linear interpolation at p*(n-1) over defined draws. "
                                  "Each metric reports its defined_draws. Limits require a defined point estimate, "
                                  "at least two observed clusters and at least two defined draws."},
        "scope": "Cluster intervals are conditional on the families represented in the supplied split and the fixed "
                 "predictions. Generalization to additional families and variation across fits require separate evidence. "
                 "Positive reference annotations define agreement. Unlisted positions have unknown biological status.",
        "null_gold": null_note,
        "units": "Absolute estimates are fractions. Paired differences are 100 × (left − right) in percentage points.",
    }


def md_cell(value):
    return str(value).replace("\\", "\\\\").replace("|", "\\|").replace("\n", " ").replace("\r", " ")


def md_row(cells):
    return "| " + " | ".join(md_cell(v) for v in cells) + " |"


def md_table(header, rows):
    return [md_row(header), md_row(["---"] * len(header)), *(md_row(row) for row in rows), ""]


def md_estimate(result, key, scale, runs):
    point = result["metrics"][key]
    if point is None:
        return "—"
    value = f"{scale * point:.2f}"
    ci = result["ci95"][key]
    if ci["limits"] is not None:
        lo, hi = ci["limits"]
        value += f" [{scale * lo:.2f}, {scale * hi:.2f}]"
    if ci["defined_draws"] < runs:
        value += f" ({ci['defined_draws']}/{runs} draws)"
    return value


def markdown(report):
    overall = report["strata"]["all"]
    counts = overall["coverage"]
    boot = report["methods"]["bootstrap"]
    wording_report = report["mode"] == "wording"
    cohort = report["coverage"]["learner"] if wording_report else report["coverage"]
    lines = ["# Localization scorebook", "",
             f"Split **{md_cell(report['split'])}** ({report['role'] or 'supplied split'}). "
             f"Scored {counts['rows']:,}/{cohort['in_split']['rows']:,} question rows per arm, "
             f"{counts['assertions']:,}/{cohort['in_split']['assertions']:,} assertions, "
             f"{counts['proteins']:,} proteins, {counts['families']:,} families and {counts['split_groups']:,} split groups.",
             f"{cohort['fully_scored_assertions']:,} assertions include every supplied phrasing and "
             f"{cohort['partly_scored_assertions']:,} include a subset.", ""]
    if wording_report:
        w = report["wording"]
        c = w["exact_transitions"]
        n = report["coverage"]["original"]["in_split"]["rows"]
        lines += [f"Matched {w['paired_assertions']} learner questions to {w['paired_assertions']} of {n} original "
                  f"rows by assertion. Exact-set outcomes were correct on both wordings for {c['both_correct']}, "
                  f"lost for {c['lost']}, recovered for {c['recovered']} and incorrect on both for {c['both_incorrect']}. "
                  "Positive original-minus-learner differences indicate a drop on learner wording. "
                  "This interpretation assumes the same checkpoint and inference settings.", ""]
    elif "native" in overall["models"]:
        lines += ["The native column scores the public systemone predictions. Each paired difference uses native as its baseline.", ""]
    header = ["Measure", *(f"{name} (%)" for name in overall["models"]),
              *(f"{name.replace('_minus_', ' − ')} (pp)" for name in overall["paired_differences_pp"])]

    def cells(section, metric):
        runs = section["bootstrap"]["draws_run"]
        return [*(md_estimate(v, metric, 100, runs) for v in section["models"].values()),
                *(md_estimate(v, metric, 1, runs) for v in section["paired_differences_pp"].values())]

    lines += md_table(header, ([title, *cells(overall, k)] for k, title in TITLES.items()))
    lines += ["Macro scores average phrasings within assertions. Micro scores pool question-level residue counts. "
              "Valid empty/empty answers earn full question-level credit. Failed decodes earn zero credit and "
              "their emitted residues still enter the prediction denominator. Precision and recall are undefined "
              "when their respective denominators are zero.", "",
              "## Gold answer breakdown", ""]
    rows = []
    for label in ("single_site", "disjoint"):
        section = report["strata"][label]
        for k in ("macro_residue_f1", "exact_span_set_match"):
            rows.append([label.replace("_", " "), section["coverage"]["rows"], section["coverage"]["assertions"],
                         section["bootstrap"]["clusters"], TITLES[k], *cells(section, k)])
    lines += md_table(["Gold target", "Rows", "Assertions", "Clusters", *header], rows)
    lines += ["Single-site targets are single residues. Disjoint targets contain a gap in their covered positions.",
              "", "## Counts and family averages", ""]
    rows = []
    for name, result in overall["models"].items():
        d = result["counts"]
        fields = ("gold_residues", "predicted_residues", "overlap_residues", "gold_spans",
                  "predicted_spans", "exact_interval_hits", "valid_empty_rows", "invalid_decode_rows")
        rows.append([name, *(d[k] for k in fields)])
    lines += md_table(["Model", "Gold residues", "Predicted", "Overlap", "Gold spans", "Predicted spans",
                       "Exact span hits", "Valid empty rows", "Invalid rows"], rows)
    rows = [[name, *(f"{100 * vals[k]:.2f}" for k in MACROS)] for name, vals in report["family_balanced"]["models"].items()]
    lines += md_table(["Equal family weight", *(TITLES[k] + " (%)" for k in MACROS)], rows)
    lines += [f"Brackets give 95% percentile intervals over {boot['unit']} clusters "
              f"({boot['requested_draws']:,} requested draws, seed {boot['seed']}). Each draw keeps the models "
              "and wordings paired. Limits use defined draws and require at least two contributing clusters. "
              "A dash marks an undefined estimate.", "",
              "These intervals are conditional on the families in this split and the fixed predictions. "
              + report["methods"]["null_gold"] + " Unlisted residues have unknown biological status.", "",
              "JSON includes question-weighted means, boundary denominators, per-family, source, kind and answer-shape "
              "results, defined draw counts and input digests.", ""]
    return "\n".join(lines)


def parser():
    cli = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = cli.add_subparsers(dest="mode", required=True)
    cmp = sub.add_parser("compare", help="score matched model outputs on one split")
    cmp.add_argument("--split", type=Path, required=True, help="standardized split JSONL or JSONL.gz")
    cmp.add_argument("--native", type=Path, help="trace containing the public systemone 'native' output")
    cmp.add_argument("--tuned", type=Path, help="trace containing the tuned 'adapted' output")
    cmp.add_argument("--model", nargs=3, action="append", default=[], metavar=("NAME", "KEY", "PATH"),
                     help="additional named prediction column, repeatable")
    cmp.add_argument("--allow-subset", action="store_true",
                     help="permit an explicitly sampled split while requiring identical row IDs across all traces")
    word = sub.add_parser("wording", help="compare original and learner wordings on identical biological assertions")
    for side in ("original", "learner"):
        word.add_argument(f"--{side}-split", type=Path, required=True, help=f"split metadata for the {side} trace")
        word.add_argument(f"--{side}", type=Path, required=True, help=f"predictions covering the supplied {side} split")
    word.add_argument("--variant", default="adapted", help="same prediction key on both sides (default adapted)")
    word.add_argument("--original-pool", action="store_true",
                      help="select each learner's recorded original_question_id from a full original run")
    for command in (cmp, word):
        command.add_argument("--cluster", choices=("group", "family"), default="group",
                             help="resample isolated split groups (default) or provenance families")
        command.add_argument("--draws", type=int, default=10000,
                             help="number of cluster draws per stratum (default 10000, use 0 for point estimates)")
        command.add_argument("--seed", type=int, default=17, help="local bootstrap seed (default 17)")
        command.add_argument("--json", dest="json_out", type=Path, metavar="PATH", help="JSON report path or - for stdout")
        command.add_argument("--markdown", dest="md_out", type=Path, metavar="PATH",
                             help="Markdown path or - for stdout (stdout by default if neither output is specified)")
    return cli


def write_output(path, content):
    if str(path) == "-":
        sys.stdout.write(content)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as tmp:
        try:
            tmp.write(content)
            tmp.close()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def main(argv=None):
    cli = parser()
    args = cli.parse_args(argv)
    if args.draws < 0 or args.draws == 1:
        cli.error("--draws must be zero or at least two")
    if args.json_out is None and args.md_out is None:
        args.md_out = Path("-")
    outputs = [p.resolve() for p in (args.json_out, args.md_out) if p is not None]
    if len(set(outputs)) != len(outputs):
        cli.error("JSON and Markdown need distinct destinations")
    try:
        report = compare(args) if args.mode == "compare" else wording(args)
        null = report["descriptive_by"]["answer_shape"].get("null")
        report = {"format_version": 1, "mode": args.mode, "python": sys.version.split()[0],
                  **report, "methods": methods(args, null["coverage"]["assertions"] if null else 0)}
        if args.mode == "wording":
            report["methods"]["wording"] = ("Each learner row is joined to a distinct original by unchanged assertion "
                                            "ID and target, using the recorded original question ID when available. "
                                            "A wording interpretation assumes the same checkpoint and inference settings.")
        inputs = [v for k, v in report["inputs"].items() if k != "predictions"]
        inputs.extend(report["inputs"]["predictions"].values())
        if any(Path(v["path"]).resolve() in outputs for v in inputs):
            raise ValueError("output path collides with an input")
        if args.json_out is not None:
            write_output(args.json_out, json.dumps(report, indent=2, ensure_ascii=False, allow_nan=False) + "\n")
        if args.md_out is not None:
            write_output(args.md_out, markdown(report))
    except (OSError, EOFError, ValueError) as exc:
        cli.exit(2, f"scorebook: {exc}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
