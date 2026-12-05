"""Verify the delivered files and native locations without exposing held-out examples."""

from collections import Counter
import gzip
import hashlib
import json
import fcntl

from build import LOCK, OUTPUT, ROLES, summary, verify_partitions
from fetch_sources import CACHE
from questions import MODIFIED_AA, intervals
from scope import CONTROL_FAMILIES, MAMMAL, PLANTS_YEAST, PROLOC_LABELS


def reference_check(r):
    p, seq = r["provenance"], r["sequence"]
    if p["taxon_id"] not in PLANTS_YEAST | {t for t,_ in CONTROL_FAMILIES.values()}:
        raise ValueError("Taxon outside the scope")
    if p["taxon_id"] == 9606 and r["protein_id"] not in MAMMAL.keys() | CONTROL_FAMILIES.keys():
        raise ValueError("Unlisted mammalian reference")
    spans = tuple((s["start"],s["end"]) for s in r["spans"])
    if r["source"] == "Swiss-Prot" and p.get("reviewed") is not True:
        raise ValueError("Unreviewed record used for Swiss-Prot annotation")
    if r["source"] == "ProLoc" and p.get("interpro_id") not in PROLOC_LABELS:
        raise ValueError("Unlisted ProLoc feature")
    native = p.get("native_features")
    if native:
        positions = [tuple(f["location"]) for f in native]
        if p.get("feature_type") == "Disulfide bond":
            positions = [(x,x) for a,b in positions for x in (a,b)]
            if any(seq[x-1] != "C" for x,_ in positions):
                raise ValueError("Disulfide endpoint is not cysteine")
        if spans != intervals(positions, seq):
            raise ValueError("Row intervals differ from native feature locations")
        if p.get("feature_type") == "Modified residue" and any(
                seq[f["location"][0]-1] != MODIFIED_AA[f["note"].split(";", 1)[0].strip()] for f in native):
            raise ValueError("Mismatch between modification and source amino acid")
    elif r["source"] == "PDBe":
        if p["pdb_id"] != "1MSO" or spans != intervals((x["sequence_span"] for x in r["observations"]["maps"]), seq):
            raise ValueError("Invalid insulin structure mapping")
    elif r["source"] == "MaveDB":
        obs = r["observations"]
        if r["protein_id"] != "urn:mavedb:00000080-a-2" or any(seq[a-1] != "Y" or a != b for a,b in spans):
            raise ValueError("Invalid GFP assay coordinate")
        observed = obs["measured_substitutions"]
        expected = ([min(observed, key=lambda x: float(x["score"]))] if "minimum_position" in obs else observed)
        if spans != intervals(((x["position"],x["position"]) for x in expected), seq):
            raise ValueError("GFP labels disagree with the measured comparison")
    elif not p.get("reference_evidence") or not p.get("source_record"):
        raise ValueError("Row lacks verifiable native evidence")


def verify():
    manifest = json.loads((OUTPUT / "manifest.json").read_bytes())
    if hashlib.sha256(LOCK.read_bytes()).hexdigest() != manifest["source_lock"]["sha256"]:
        raise ValueError("Source lock checksum mismatch")
    parts = {}
    for s in ROLES:
        path = OUTPUT / (s + ".jsonl.gz")
        meta = manifest["files"][s]
        if hashlib.sha256(path.read_bytes()).hexdigest() != meta["sha256"] or path.stat().st_size != meta["bytes"]:
            raise ValueError(f"Output checksum/size mismatch in {s}")
        with gzip.open(path, "rt", encoding="utf-8") as f:
            rows = [json.loads(line) for line in f]
        if len(rows) != meta["rows"] or len(rows) != manifest["counts"][s] or summary(rows) != manifest["splits"][s]:
            raise ValueError(f"Split statistics mismatch in {s}")
        for r in rows:
            reference_check(r)
        parts[s] = rows
    checks = verify_partitions(parts)
    if any(v != manifest["coordinate_checks"].get(k) for k,v in checks.items()):
        raise ValueError("Coordinate or isolation statistics mismatch")
    all_rows = [r for rs in parts.values() for r in rs]
    if summary(all_rows) != manifest["total"]:
        raise ValueError("Corpus totals mismatch")
    for k, freq in manifest["frequencies"].items():
        if dict(Counter(r[k] for r in all_rows)) != freq:
            raise ValueError(f"Frequency mismatch for {k}")
    print(f"Verified {len(all_rows):,} rows and {checks['verified_spans']:,} spans in four disjoint splits.")


if __name__ == "__main__":
    path = CACHE / "build.lock"
    if path.exists():
        with path.open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_SH)
            verify()
    else:
        verify()
