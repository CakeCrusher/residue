"""Select positive assertions from the two permitted standardized splits."""

from collections import Counter, defaultdict
import gzip
import hashlib
import json
from pathlib import Path
import re
import sys


ROOT = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "data_pipeline"))
from scope import COHORTS, MAMMAL


SEED = "learner-spans-v1/20261205"
OUT = ROOT / "datasets" / "learner"
CHALLENGE_COPY = ROOT / "language" / "challenge.jsonl"
INPUTS = {s: ROOT / "datasets" / "standardized" / (s + ".jsonl.gz") for s in ("train", "test")}
LAND_PLANTS_YEAST = {
    t for name in ("arabidopsis", "yeast", "food-grains", "food-plants") for t in COHORTS[name]
}
STRUCTURAL = {a for a, family in MAMMAL.items() if family in {"actins", "fibrillar collagen", "alpha-crystallins"}}
TAXON = re.compile(r'"taxon_id"\s*:\s*(\d+)')
ACCESSION = re.compile(r'"protein_id"\s*:\s*"([^"]+)"')
SWISS, PROLOC = "Swiss-Prot", "ProLoc"

TEST_QUOTAS = {
    ("binding", SWISS): 6, ("domain", SWISS): 14, ("modification", SWISS): 18,
    ("motif", SWISS): 1, ("processing", SWISS): 18, ("secondary_structure", SWISS): 18,
    ("site", SWISS): 13, ("site", PROLOC): 5, ("topology", SWISS): 3,
}
TRAIN_QUOTAS = {
    ("binding", SWISS): 36, ("bond", SWISS): 8, ("domain", SWISS): 26,
    ("modification", SWISS): 28, ("motif", SWISS): 8, ("processing", SWISS): 36,
    ("repeat", SWISS): 16, ("secondary_structure", SWISS): 32,
    ("site", SWISS): 18, ("site", PROLOC): 10, ("topology", SWISS): 22,
}


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def assertion(row):
    return row["provenance"]["assertion_id"]


def locations(row):
    return tuple((s["start"], s["end"]) for s in row["spans"])


def eligible_row(line):
    # Gate on the top-level reference's metadata before decoding sequence or annotations.
    t = int(TAXON.search(line)[1])
    return t in LAND_PLANTS_YEAST or (t == 9606 and ACCESSION.search(line)[1] in STRUCTURAL)


def read_source(split):
    rows = []
    with gzip.open(INPUTS[split], "rt", encoding="utf-8") as stream:
        for line in stream:
            if not eligible_row(line):
                continue
            row = json.loads(line)
            if row["split"] != split:
                raise ValueError("Split name differs from the source row")
            p = row["provenance"]
            if p["taxon_id"] not in LAND_PLANTS_YEAST and not (
                p["taxon_id"] == 9606 and row["protein_id"] in STRUCTURAL
            ):
                raise ValueError("Taxon tag differs from the reference metadata")
            if row["source"] in (SWISS, PROLOC) and p.get("native_features"):
                rows.append(row)
    return rows


def anchors(rows):
    """One original per assertion, fixed before seeing its text or any predictions."""
    reps = {}
    for r in sorted(rows, key=lambda row: row["id"]):
        reps.setdefault(assertion(r), r)
    return list(reps.values())


def subtype(r):
    # A named chain is often unique to one accession. Balance the annotation type here.
    ft = r["provenance"].get("feature_type")
    return "Chain" if ft == "Chain" else r["feature"]


def shape(r):
    spans = locations(r)
    if all(a == b for a, b in spans):
        typ = "point"
    elif all(a < b for a, b in spans):
        typ = "range"
    else:
        typ = "mixed"
    return ("one_" if len(spans) == 1 else "multiple_") + typ


def select(rows, quotas, split):
    strata = defaultdict(list)
    for row in anchors(rows):
        strata[row["kind"], row["source"]].append(row)
    by_group, by_protein, by_taxon = Counter(), Counter(), Counter()
    targets = set()
    selected = []
    # Exhaust the scarcest strata first, so common categories can fill coverage gaps.
    for key in sorted(quotas, key=lambda k: (len(strata[k]) / quotas[k], k)):
        types, groups, shapes = Counter(), Counter(), Counter()
        pool = [(r, (r["sequence"], locations(r)),
                 digest("|".join((SEED, split, assertion(r))))) for r in strata[key]]

        def priority(item):
            r, _, tie = item
            return (types[subtype(r)], groups[r["group"]], by_group[r["group"]],
                    by_protein[r["protein_id"]], shapes[shape(r)], by_taxon[r["provenance"]["taxon_id"]], tie)

        for _ in range(quotas[key]):
            candidates = [item for item in pool if item[1] not in targets]
            if not candidates:
                raise ValueError(f"Too few distinct targets for {split} {key}")
            row, target, _tie = min(candidates, key=priority)
            targets.add(target)
            selected.append(row)
            types[subtype(row)] += 1
            groups[row["group"]] += 1
            shapes[shape(row)] += 1
            by_group[row["group"]] += 1
            by_protein[row["protein_id"]] += 1
            by_taxon[row["provenance"]["taxon_id"]] += 1
    return sorted(selected, key=assertion)
