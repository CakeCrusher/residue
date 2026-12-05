"""Build or verify the paired challenge and optional training wording, entirely offline."""

import argparse
from collections import Counter
import gzip
import hashlib
import io
import json
from pathlib import Path
import sys
from tempfile import NamedTemporaryFile

sys.dont_write_bytecode = True
from selection import (CHALLENGE_COPY, INPUTS, OUT, SEED, TEST_QUOTAS, TRAIN_QUOTAS,
                       anchors, assertion, digest, read_source, select, shape)
from validation import check, check_isolation, check_pairs, norm


PINNED = {
    "train": "443c7e5ff004c9c69ea2d5dd88ad1cdf5ee8b1856bf65d18cb962936f8f20b08",
    "test": "5bf2eed9dcf3826caac7938f215ac7a57241ad6023e09be606b319581a247ce7",
}
VERSION = "learner-spans-v1"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def rewrite(original, question, method, **details):
    source_id = original["id"]
    wording = {"collection": VERSION, "method": method, "original_question_id": source_id, **details}
    return {**original, "id": "loc-" + digest("|".join((VERSION, source_id, method, question)))[:24],
            "question": question, "provenance": {**original["provenance"], "wording": wording}}


def challenge(controls):
    lines = [json.loads(line) for line in CHALLENGE_COPY.read_text(encoding="utf-8").splitlines()]
    by_assertion = {line["assertion_id"]: line for line in lines}
    check(len(lines) == len(by_assertion) and set(by_assertion) == {assertion(r) for r in controls},
          "Frozen challenge does not match the deterministic selection")
    rows = []
    for r in controls:
        line = by_assertion[assertion(r)]
        check(line["original_id"] == r["id"], "Original question ID differs from frozen pair")
        tag = {"taxon_mention": line["taxon_mention"]} if "taxon_mention" in line else {}
        rows.append(rewrite(r, line["question"], "individually_authored_codex", **tag))
    return rows


def gzip_rows(rows):
    data = io.BytesIO()
    with gzip.GzipFile(fileobj=data, filename="", mode="wb", compresslevel=9, mtime=0) as stream:
        for row in rows:
            stream.write((json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"))
    return data.getvalue()


def store(path, data, check_only):
    if not check_only:
        path.parent.mkdir(parents=True, exist_ok=True)
        handle = NamedTemporaryFile(dir=path.parent, delete=False)
        tmp = Path(handle.name)
        try:
            with handle:
                handle.write(data)
            tmp.replace(path)
        finally:
            tmp.unlink(missing_ok=True)
    check(path.read_bytes() == data, f"Missing or stale output: {path}")


def describe(rows):
    def counts(items):
        return dict(sorted(Counter(items).items()))

    return {"rows": len(rows), "assertions": len({assertion(r) for r in rows}),
            "intervals": sum(len(r["spans"]) for r in rows),
            "proteins": len({r["protein_id"] for r in rows}), "groups": len({r["group"] for r in rows}),
            "taxa": counts(str(r["provenance"]["taxon_id"]) for r in rows),
            "kinds": counts(r["kind"] for r in rows), "sources": counts(r["source"] for r in rows),
            "kinds_by_source": counts(f'{r["source"]} / {r["kind"]}' for r in rows),
            "groups_by_id": counts(r["group"] for r in rows), "answer_shapes": counts(map(shape, rows))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Regenerate in memory and check on-disk artifacts")
    parser.add_argument("--challenge-only", action="store_true", help="Prepare just the two matched test files")
    args = parser.parse_args()
    for split, path in INPUTS.items():
        check(sha(path.read_bytes()) == PINNED[split], f"Input differs from frozen {split} snapshot")
    test, train = read_source("test"), read_source("train")
    overlaps = check_isolation(train, test)
    controls = select(test, TEST_QUOTAS, "test")
    held = challenge(controls)
    check_pairs(held, controls, test, TEST_QUOTAS)
    held_text = {norm(r["question"]) for r in held}
    check(len(held_text) == len(held), "Duplicate challenge text")
    check(held_text.isdisjoint(norm(r["question"]) for r in test + train),
          "Verbatim challenge question already in standardized inputs")
    files = {"test.jsonl.gz": held, "paired_original/test.jsonl.gz": controls}
    original_ids = {r["id"] for r in train + test}
    check(original_ids.isdisjoint(r["id"] for r in held), "Challenge ID overlaps a source ID")
    report = {"collection": VERSION, "seed": SEED, "documentation": "language/README.md", "source_gzip_sha256": PINNED,
              "eligible_original_questions": {"train": len(train), "test": len(test)},
              "individual_wording_sha256": sha(CHALLENGE_COPY.read_bytes()),
              "eligible_test_assertions": describe(anchors(test)),
              "eligible_train_assertions": describe(anchors(train)), "challenge": describe(held),
              "checks": {"eligible_train_vs_test_overlaps": overlaps,
                         "challenge_text_in_eligible_originals": 0}}
    if not args.challenge_only:
        from training import render_training
        train_controls = select(train, TRAIN_QUOTAS, "train")
        augmented = [rewrite(r, q, "deterministic_template", template_id=t)
                     for r, q, t in render_training(train_controls)]
        check_pairs(augmented, train_controls, train, TRAIN_QUOTAS)
        check(original_ids.isdisjoint(r["id"] for r in augmented), "Training ID overlaps a source ID")
        check(held_text.isdisjoint(norm(r["question"]) for r in augmented),
              "Verbatim challenge question in optional training wording")
        report["checks"]["learner_train_vs_challenge_overlaps"] = check_isolation(augmented, held)
        report["checks"]["challenge_text_in_optional_training"] = 0
        report["training"] = describe(augmented)
        report["training"]["distinct_question_texts"] = len({norm(r["question"]) for r in augmented})
        report["training"]["template_counts"] = dict(sorted(Counter(
            r["provenance"]["wording"]["template_id"] for r in augmented).items()))
        files["train.jsonl.gz"] = augmented
    report["files"] = {}
    for name, rows in files.items():
        path = OUT / name
        data = gzip_rows(rows)
        store(path, data, args.check)
        with gzip.open(path, "rt", encoding="utf-8") as f:
            check([json.loads(line) for line in f] == rows, f"On-disk rows differ: {name}")
        report["files"][name] = {"sha256": sha(data), "rows": len(rows)}
    if not args.challenge_only:
        meta = (json.dumps(report, indent=2, ensure_ascii=False, sort_keys=True) + "\n").encode("utf-8")
        store(OUT / "manifest.json", meta, args.check)
    print("Verified " + ", ".join(f"{len(rows)} {path}" for path, rows in files.items()))


if __name__ == "__main__":
    main()
