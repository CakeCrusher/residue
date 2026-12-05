"""Run with python3 -B -m unittest experiments.test_summarize from the project root."""

import copy
import gzip
import hashlib
import json
import random
import statistics
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).with_name("summarize.py").resolve()


def spans(*pairs):
    return [{"start": a, "end": b} for a, b in pairs]


def question(row_id, assertion, family, group, gold):
    return {"id": row_id, "question": f"Question {row_id}?", "sequence": "AAAAA",
            "protein_id": "p-" + family, "spans": gold, "split": "test", "group": group,
            "kind": "fixture", "feature": assertion, "source": "fixture",
            "provenance": {"assertion_id": assertion, "family": family}}


def trace(q, key, pred, ok=True):
    return {**{k: q[k] for k in ("id", "question", "protein_id", "split", "group", "source")},
            "sequence_length": len(q["sequence"]), "gold": q["spans"],
            "predictions": {key: {"spans": pred, "decode_ok": ok}}, "scores": {key: {"residue_f1": 1234}}}


class ScorebookTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        point = spans((2, 2))
        adjacent = spans((1, 1), (2, 2))
        separated = spans((1, 1), (4, 4))
        self.qs = [question("q1", "a", "F1", "g1", point), question("q2", "a", "F1", "g1", point),
                   question("q3", "b", "F1", "g1", adjacent), question("q4", "c", "F2", "g2", separated),
                   question("q5", "d", "F3", "g2", [])]
        outputs = [(point, True), ([], True), (spans((1, 2)), True), (spans((1, 1)), False), ([], True)]
        self.native = [trace(q, "native", pred, ok) for q, (pred, ok) in zip(self.qs, outputs)]
        outputs = [(point, True), (point, True), (adjacent, True), (spans((1, 1)), True), ([], False)]
        self.tuned = [trace(q, "adapted", pred, ok) for q, (pred, ok) in zip(self.qs, outputs)]
        self.split = self.write("split.gz", self.qs)
        self.npath = self.write("native", self.native)
        self.tpath = self.write("tuned.gz", reversed(self.tuned))

    def write(self, name, rows):
        path = self.dir / name
        with (gzip.open if path.suffix == ".gz" else open)(path, "wt", encoding="utf-8") as stream:
            for row in rows:
                stream.write(json.dumps(row) + "\n")
        return path

    def cli(self, *args, error=None):
        p = subprocess.run([sys.executable, "-B", str(SCRIPT), *map(str, args)], cwd=self.dir,
                           capture_output=True, text=True)
        if error is not None:
            self.assertEqual(p.returncode, 2)
            self.assertIn(error, p.stderr)
            self.assertNotIn("Traceback", p.stderr)
            self.assertEqual(p.stdout, "")
            return
        self.assertEqual(p.returncode, 0, p.stderr)
        return p.stdout

    def compare(self, *args, error=None):
        output = self.cli("compare", "--split", self.split, "--native", self.npath, "--tuned", self.tpath,
                          "--json", "-", "--draws", 80, *args, error=error)
        return json.loads(output) if output is not None else None

    def test_metrics_on_unequal_wording_counts(self):
        r = self.compare()
        n = r["strata"]["all"]["models"]["native"]
        self.assertEqual(r["coverage"]["scored"]["phrasings_per_assertion_histogram"], {"1": 3, "2": 1})
        self.assertEqual(r["inputs"]["predictions"]["native"]["sha256_uncompressed"],
                         hashlib.sha256(self.npath.read_bytes()).hexdigest())
        for k, v in {"macro_residue_f1": .625, "macro_residue_iou": .625, "exact_span_set_match": .375,
                     "macro_exact_interval_f1": .375, "micro_residue_precision": .75,
                     "micro_residue_recall": .5, "micro_residue_f1": .6}.items():
            self.assertAlmostEqual(n["metrics"][k], v)
        self.assertEqual(n["question_macro"]["macro_residue_f1"], .6)
        for k, v in {"gold_residues": 6, "predicted_residues": 4, "overlap_residues": 3,
                     "exact_interval_hits": 1, "false_spans": 2, "missed_spans": 5,
                     "invalid_decode_rows": 1, "valid_empty_rows": 2}.items():
            self.assertEqual(n["counts"][k], v)
        self.assertEqual(n["endpoints"]["offset_pairs"], 1)
        self.assertEqual(n["endpoints"]["start_mae"], 0)
        self.assertEqual(n["null_rejection_rate"], 1)
        delta = r["strata"]["all"]["paired_differences_pp"]["tuned_minus_native"]["metrics"]
        self.assertEqual(delta["exact_span_set_match"], 12.5)
        self.assertAlmostEqual(delta["micro_residue_f1"], 100 * (10 / 11 - .6))
        self.assertEqual(r["descriptive_by"]["family"]["F1"]["models"]["native"]["macro_residue_f1"], .75)
        self.assertAlmostEqual(r["family_balanced"]["models"]["native"]["macro_residue_f1"], 1.75 / 3)
        self.assertEqual(r["strata"]["single_site"]["coverage"]["rows"], 2)
        d = r["strata"]["disjoint"]
        self.assertEqual(d["coverage"]["rows"], 1)  # The adjacent singleton intervals have no gap.
        self.assertEqual(d["bootstrap"], {"clusters": 1, "draws_run": 0})
        self.assertIsNone(d["models"]["native"]["ci95"]["macro_residue_f1"]["limits"])

    def test_bootstrap_keeps_clusters_paired_and_recomputes_ratios(self):
        seed, draws = 92, 250
        report = self.compare("--seed", seed, "--draws", draws)
        all_scores = report["strata"]["all"]
        self.assertEqual(all_scores["bootstrap"]["clusters"], 2)
        family = self.compare("--cluster", "family")["strata"]["all"]
        self.assertEqual(family["bootstrap"]["clusters"], 3)
        rng = random.Random(seed)
        absolute, difference = [], []
        # Aggregate gold / native predicted / native overlap / tuned predicted / tuned overlap
        # for the two groups, independently from the scorebook implementation.
        groups = [(4, 3, 3, 4, 4), (2, 1, 0, 1, 1)]
        for _ in range(draws):
            gold, n_pred, n_hit, t_pred, t_hit = map(sum, zip(*rng.choices(groups, k=2)))
            native = 2 * n_hit / (gold + n_pred)
            absolute.append(native)
            difference.append(100 * (2 * t_hit / (gold + t_pred) - native))
        for values, result in [(absolute, all_scores["models"]["native"]),
                               (difference, all_scores["paired_differences_pp"]["tuned_minus_native"])]:
            quantiles = statistics.quantiles(values, n=40, method="inclusive")
            for got, want in zip(result["ci95"]["micro_residue_f1"]["limits"], (quantiles[0], quantiles[-1])):
                self.assertAlmostEqual(got, want)
        self.write("split.gz", reversed(self.qs))
        self.write("native", reversed(self.native))
        self.assertEqual(self.compare("--seed", seed, "--draws", draws)["strata"], report["strata"])

    def test_undefined_draws_report_joint_denominator(self):
        qs = [self.qs[0], self.qs[3]]
        self.write("split.gz", qs)
        self.write("native", [trace(qs[0], "native", qs[0]["spans"]), trace(qs[1], "native", [])])
        self.write("tuned.gz", [trace(qs[0], "adapted", []), trace(qs[1], "adapted", qs[1]["spans"])])
        r = self.compare()["strata"]["all"]
        rng = random.Random(17)
        choices = [rng.choices([0, 1], k=2) for _ in range(80)]
        k = "micro_residue_precision"
        self.assertEqual(r["models"]["native"]["ci95"][k]["defined_draws"], sum(0 in c for c in choices))
        delta = r["paired_differences_pp"]["tuned_minus_native"]
        self.assertEqual(delta["ci95"][k], {"defined_draws": sum(len(set(c)) == 2 for c in choices),
                                            "limits": [0, 0]})

    def test_valid_empty_failed_empty_and_empty_stratum(self):
        self.write("split.gz", self.qs[-1:])
        self.write("native", self.native[-1:])
        self.write("tuned.gz", self.tuned[-1:])
        r = self.compare()
        models = r["strata"]["all"]["models"]
        for name, macro, micro in [("native", 1, 1), ("tuned", 0, None)]:
            self.assertEqual(models[name]["metrics"]["exact_span_set_match"], macro)
            self.assertEqual(models[name]["metrics"]["micro_residue_f1"], micro)
            self.assertIsNone(models[name]["metrics"]["micro_residue_precision"])
            self.assertIsNone(models[name]["metrics"]["micro_residue_recall"])
            self.assertEqual(models[name]["counts"]["both_empty_rows"], macro)
        empty = r["strata"]["single_site"]["models"]["native"]
        self.assertEqual(empty["counts"]["rows"], 0)
        self.assertTrue(all(value is None for value in empty["metrics"].values()))
        self.assertIsNone(empty["endpoints"]["start_mae"])
        self.assertIsNone(empty["null_rejection_rate"])

    def test_subset_requires_matched_coverage(self):
        self.write("native", self.native[:1])
        self.compare(error="missing 4")
        self.compare("--allow-subset", error="unexpected 4")
        self.write("tuned.gz", self.tuned[:1])
        r = self.compare("--allow-subset")
        c = r["coverage"]
        self.assertEqual((c["fraction_of_rows"], c["fraction_of_assertions"]), (.2, .25))
        self.assertEqual((c["fully_scored_assertions"], c["partly_scored_assertions"], c["unscored_assertions"]),
                         (0, 1, 3))
        self.assertEqual(c["rows_by_split_group"]["g2"]["scored"], 0)
        null_note = r["methods"]["null_gold"]
        self.assertIn("no null-gold assertions", null_note)

    def test_rejects_mismatched_rows_columns_and_labels(self):
        for field, value in [("protein_id", "wrong"), ("question", "different?"), ("sequence_length", 5.0),
                             ("group", "wrong"), ("split", "wrong"), ("source", "wrong"),
                             ("sequence", "CCCCC"), ("gold", spans((1, 2)))]:
            with self.subTest(field=field):
                rows = copy.deepcopy(self.native)
                rows[2][field] = value
                self.write("native", rows)
                self.compare(error=field)
        self.write("native", self.native + [self.native[0]])
        self.compare(error="duplicate row ID")
        rows = copy.deepcopy(self.native)
        rows[0]["id"] = "alien"
        self.write("native", rows)
        self.compare("--allow-subset", error="absent from the supplied split")
        self.write("native", self.tuned)
        self.compare(error="missing predictions['native']")
        self.write("native", self.native)
        altered = copy.deepcopy(self.qs)
        altered[1]["spans"] = spans((3, 3))
        self.write("split.gz", altered)
        self.compare(error="conflicting targets for assertion")

    def test_coordinates_and_parse_flags(self):
        for value in [spans((True, 1)), spans((0, 2)), spans((1, 6)), spans((4, 2)), spans((2, 2.0)), None]:
            with self.subTest(value=value):
                rows = copy.deepcopy(self.native)
                rows[0]["predictions"]["native"]["spans"] = value
                self.write("native", rows)
                self.compare(error="spans must be a list" if value is None else "invalid inclusive interval")
        rows = copy.deepcopy(self.native)
        rows[0]["predictions"]["native"]["decode_ok"] = "false"
        self.write("native", rows)
        self.compare(error="decode_ok must be a boolean")
        del rows[0]["predictions"]["native"]["decode_ok"]
        self.write("native", rows)
        self.compare(error="include its decode_ok")
        self.write("native", self.native)
        rows = copy.deepcopy(self.tuned)
        rows[0]["predictions"]["adapted"]["sequence_sha256"] = "wrong"
        self.write("tuned.gz", rows)
        self.compare(error="sequence_sha256 differs")
        self.npath.write_text("{\n", encoding="utf-8")
        self.compare(error=f"{self.npath}:1:")

    def test_wording_joins_changed_ids_and_rejects_changed_identity(self):
        controls = [self.qs[0], self.qs[3]]
        learner = copy.deepcopy(controls)
        for row in learner:
            row["provenance"]["wording"] = {"original_question_id": row["id"]}
            row["id"] += "-rewrite"
            row["question"] += " In other words?"
        learner_path = self.write("learner.gz", reversed(learner))
        learner_pred = self.write("learner-pred", [trace(learner[0], "adapted", []),
                                                   trace(learner[1], "adapted", learner[1]["spans"])])
        args = ["wording", "--learner-split", learner_path, "--learner", learner_pred,
                "--variant", "adapted", "--json", "-", "--draws", 20]
        pool = ["--original-split", self.split, "--original", self.tpath, "--original-pool"]
        r = json.loads(self.cli(*args, *pool))
        self.assertEqual(r["wording"]["exact_transitions"], {"both_correct": 0, "lost": 1,
                                                           "recovered": 1, "both_incorrect": 0})
        self.assertEqual(r["coverage"]["original"]["in_split"]["rows"], 5)
        delta = r["strata"]["all"]["paired_differences_pp"]["original_minus_learner"]["metrics"]
        self.assertEqual(delta["exact_span_set_match"], 0)
        self.assertAlmostEqual(delta["macro_exact_interval_f1"], 100 / 3)
        self.cli(*args, *pool[:-1], error="paired wording assertion IDs")
        dedicated = ["--original-split", self.write("original", controls),
                     "--original", self.write("original-pred", [self.tuned[0], self.tuned[3]])]
        for row in learner:
            del row["provenance"]["wording"]
        self.write("learner.gz", learner)
        self.assertEqual(json.loads(self.cli(*args, *dedicated))["strata"], r["strata"])
        self.cli(*args, *pool, error="requires wording.original_question_id")
        for field, value in [("sequence", "CCCCC"), ("protein_id", "wrong"), ("spans", spans((4, 4)))]:
            with self.subTest(field=field):
                altered = copy.deepcopy(learner)
                altered[0][field] = value
                self.write("learner.gz", altered)
                self.cli(*args, *dedicated, error="different assertion, protein")
        self.write("learner.gz", learner + [{**learner[0], "id": "another"}])
        self.cli(*args, *dedicated, error="one wording per assertion")

    def test_files_markdown_and_model_selection(self):
        destination = self.dir / "reports"
        j, m = destination / "score.json", destination / "score.md"
        args = ["compare", "--split", self.split, "--model", "candidate", "adapted", self.tpath, "--draws", 0]
        self.cli(*args, "--json", j, "--markdown", m)
        r = json.loads(j.read_text())
        self.assertEqual(r["strata"]["all"]["paired_differences_pp"], {})
        self.assertEqual(r["strata"]["all"]["bootstrap"]["draws_run"], 0)
        self.assertIn("candidate (%)", m.read_text())
        self.assertIn("conditional on the families", m.read_text())
        self.cli(*args, "--model", "native", "adapted", self.tpath, error="via --native")
        self.cli(*args, "--json", self.tpath, error="collides with an input")
        self.cli(*args, "--json", j, "--markdown", j, error="distinct destinations")


if __name__ == "__main__":
    unittest.main()
