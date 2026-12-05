"""Build the four JSONL files from pinned public-source snapshots, entirely offline."""

import argparse
from collections import Counter, defaultdict
import ctypes
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

from fetch_sources import CACHE, EVIDENCE, ROOT, reference_paths, save, source_hash
from grouping import WEIGHTS, assign, build_groups, digest
from native import controls, native_proloc
from questions import intervals, swiss_questions
from references import AA, load_files


OUTPUT = ROOT / "datasets/standardized"
LOCK = ROOT / "data_pipeline/sources.lock.json"
EXAMPLES = ROOT / "datasets/protein_qa_examples.jsonl"
UNIREF = CACHE / "clusters/uniref50.tsv"
ROLES = {"train": "model fitting", "test": "iteration and development",
         "validation": "held-out validation", "audit": "sealed final evaluation"}
ROW_FIELDS = ("id", "protein_id", "sequence", "question", "spans", "source", "group", "split",
              "kind", "feature", "provenance", "observations")
CC_BY = "https://creativecommons.org/licenses/by/4.0/"
CREDITS = {
    "ProLoc": {"credit": "Peishuo Liu, Jiaxin Fan, Mianzhi Pan and Jianbing Zhang. ProLoc, Zenodo v2 (2026-06-18). Native InterPro signature labels.",
               "license": "CC BY 4.0", "license_url": CC_BY, "url": "https://zenodo.org/records/20740242",
               "changes": "Taxon and full-sequence verified subset, incomplete repeat groups excluded, new questions and partitions."},
    "Swiss-Prot": {"credit": "UniProt Consortium, UniProtKB/Swiss-Prot. UniProtKB/TrEMBL records serve only as accession, sequence and taxon evidence for eligible ProLoc rows.",
                   "license": "CC BY 4.0", "license_url": CC_BY, "url": "https://www.uniprot.org/help/license",
                   "changes": "Selected exact canonical feature coordinates, grouped native instances and added educational question variants."},
    "UniRef": {"credit": "UniProt Consortium, UniRef50 cluster memberships", "license": "CC BY 4.0",
               "license_url": CC_BY, "url": "https://www.uniprot.org/help/uniref"},
    "M-CSA": {"credit": "Mechanism and Catalytic Site Atlas, entry 216. Literature-curated carbonic anhydrase II proton shuttle.",
              "license": "CC BY 4.0", "license_url": CC_BY,
              "url": "https://www.ebi.ac.uk/thornton-srv/m-csa/entry/216/"},
    "PDBe": {"credit": "PDBe/SIFTS, PDB entry 1MSO, mature insulin chain-to-UniProt mapping.",
             "url": "https://www.ebi.ac.uk/pdbe/api/mappings/uniprot/1mso",
             "permissions": "Factual chain-to-sequence coordinates attributed to PDBe/SIFTS under EMBL-EBI data-service terms. The underlying PDB archive uses CC0.",
             "terms_url": "https://www.ebi.ac.uk/about/terms-of-use/", "pdb_terms_url": "https://www.wwpdb.org/about/usage-policies"},
    "MaveDB": {"credit": "Sarkisyan et al. (2016), Local fitness landscape of the green fluorescent protein, MaveDB score set urn:mavedb:00000080-a-2.",
               "license": "CC0 (score set)", "license_url": "https://creativecommons.org/publicdomain/zero/1.0/",
               "url": "https://mavedb.org/score-sets/urn:mavedb:00000080-a-2", "publication": "https://doi.org/10.1038/nature17995",
               "changes": "Recomputed the measured Tyr-to-Phe position set and its unique minimum brightness score on the published GFP assay reference."},
}


def dumps(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def pretty(obj):
    return (json.dumps(obj, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode()


def inventory(paths):
    result = []
    for path in sorted(paths):
        item = {"path": str(path.relative_to(ROOT)), "sha256": source_hash(path)}
        meta = path.with_suffix(".source.json")
        if path.name.endswith(".dat.gz") and meta.exists():
            details = json.loads(meta.read_bytes())
            if item["sha256"] != details["content_sha256"]:
                raise ValueError(f"Source bytes disagree with their download receipt: {path}")
            item.update({k: details[k] for k in ("url", "release", "entries")})
        result.append(item)
    return result


def normalize_question(q):
    return " ".join(q.casefold().split())


def make_rows(assertions, groups, official):
    by_target = defaultdict(list)
    answers = defaultdict(set)
    for a in assertions:
        by_target[a.sequence, a.source, a.feature].append(a)
        for q in a.questions:
            answers[a.sequence, normalize_question(q)].add(a.spans)
    rows = {}
    stats = Counter()
    stats["ambiguous_sequence_question_pairs_removed"] = sum(len(values) > 1 for values in answers.values())
    for key, equivalent in sorted(by_target.items()):
        if len({a.spans for a in equivalent}) != 1:
            stats["conflicting_sequence_feature_targets_removed"] += 1
            continue
        a = min(equivalent, key=lambda o: (o.protein, dumps(o.provenance)))
        aliases = sorted({o.protein for o in equivalent if o.protein != a.protein})
        stats["redundant_source_assertions_collapsed"] += len(equivalent)-1
        token = digest(dumps((digest(a.sequence), a.source, a.feature, a.spans)))
        qs = [q for q in a.questions if len(answers[a.sequence, normalize_question(q)]) == 1]
        start = int(token[:8], 16) % max(1, len(qs))
        for q in (qs[start:] + qs[:start])[:2]:
            marker = a.sequence, normalize_question(q)
            if marker in rows:
                stats["duplicate_sequence_question_pairs_removed"] += 1
                continue
            provenance = {**a.provenance, "assertion_id": "assertion-" + token[:24]}
            if aliases:
                provenance["equivalent_accessions"] = aliases
            if a.protein in official:
                provenance["uniref50"] = sorted(official[a.protein])
            row = {"id": "loc-" + digest(dumps((token,q)))[:24], "protein_id": a.protein,
                   "sequence": a.sequence, "question": q, "spans": [{"start": x,"end": y} for x,y in a.spans],
                   "source": a.source, "group": groups[a.protein], "kind": a.kind, "feature": a.feature,
                   "provenance": provenance}
            if a.observations:
                row["observations"] = a.observations
            rows[marker] = row
    return list(rows.values()), dict(stats)


def summary(rows):
    seqs = {r["sequence"] for r in rows}
    lengths = sorted(map(len, seqs))
    return {"rows": len(rows), "proteins": len({r["protein_id"] for r in rows}), "sequences": len(seqs),
            "groups": len({r["group"] for r in rows}), "assertions": len({r["provenance"]["assertion_id"] for r in rows}),
            "multi_span_rows": sum(len(r["spans"]) > 1 for r in rows),
            "sources": dict(Counter(r["source"] for r in rows)), "kinds": dict(Counter(r["kind"] for r in rows)),
            "taxa": dict(Counter(str(r["provenance"]["taxon_id"]) for r in rows)),
            "length_in_residues_per_distinct_sequence": {label: lengths[int(q*(len(lengths)-1))]
                for label,q in (("min",0),("p25",.25),("median",.5),("p75",.75),("max",1))} if lengths else {}}


def verify_partitions(parts):
    owners = {}
    ids, examples = set(), set()
    checked = 0
    for split, rows in parts.items():
        for r in rows:
            if not all(isinstance(r[k], str) and r[k].strip() for k in
                       ("id","protein_id","sequence","question","source","group","split")):
                raise ValueError("Missing canonical row field")
            seq = r["sequence"]
            spans = tuple((s["start"], s["end"]) for s in r["spans"])
            if r["split"] != split or not AA.fullmatch(seq) or not spans or spans != intervals(spans, seq):
                raise ValueError(f"Invalid canonical row: {r['id']}")
            for a,b in spans:
                if len(seq[a-1:b]) != b-a+1:
                    raise ValueError("Inclusive slice length mismatch")
            pair = seq, normalize_question(r["question"])
            if r["id"] in ids or pair in examples:
                raise ValueError("Duplicate row ID or sequence/question pair")
            ids.add(r["id"])
            examples.add(pair)
            for k,v in (("accession",r["protein_id"]), ("sequence",seq), ("group",r["group"]),
                        ("assertion",r["provenance"]["assertion_id"])):
                if owners.setdefault((k,v), split) != split:
                    raise ValueError(f"{k} crosses a split")
            for cluster in r["provenance"].get("uniref50", []):
                if owners.setdefault(("UniRef50", cluster), split) != split:
                    raise ValueError("UniRef50 cluster crosses a split")
            if r["source"] == "ProLoc":
                for ft in r["provenance"]["native_features"]:
                    if owners.setdefault(("ProLoc", ft["cluster_id"]), split) != split:
                        raise ValueError("Native ProLoc cluster crosses a split")
            checked += len(spans)
    return {"system": "one-based inclusive on the full reference sequence", "verified_rows": len(ids),
            "verified_spans": checked, "out_of_bounds": 0, "overlapping_spans_within_rows": 0,
            "duplicate_ids": 0, "duplicate_sequence_question_pairs": 0, "cross_split_sequence_overlap": 0,
            "cross_split_protein_id_overlap": 0, "cross_split_group_overlap": 0, "cross_split_assertion_overlap": 0,
            "cross_split_proloc_cluster_overlap": 0, "cross_split_uniref50_overlap": 0}


def publish(stage):
    if not OUTPUT.exists():
        os.replace(stage, OUTPUT)
        return
    # Exchange entire directories atomically for readers while another producer
    # trains or evaluates. The temporary directory then holds the old release.
    libc = ctypes.CDLL(None, use_errno=True)
    has_extra_files = {p.name for p in OUTPUT.iterdir()} - {p.name for p in stage.iterdir()}
    if not has_extra_files and sys.platform == "darwin":
        rc = libc.renamex_np(os.fsencode(stage), os.fsencode(OUTPUT), 2)
    elif not has_extra_files and sys.platform.startswith("linux") and hasattr(libc, "renameat2"):
        rc = libc.renameat2(-100, os.fsencode(stage), -100, os.fsencode(OUTPUT), 2)
    else:
        for name in [*(s + ".jsonl.gz" for s in WEIGHTS), "manifest.json"]:
            os.replace(stage / name, OUTPUT / name)
        return
    if rc:
        raise OSError(ctypes.get_errno(), "Could not atomically publish the corpus")


def build(update):
    old = json.loads(LOCK.read_bytes()) if LOCK.exists() else {}
    if not update and not old:
        raise SystemExit("No source lock. Acquire sources and use --update-lock for the first release.")
    paths = reference_paths() if update else [ROOT / s["path"] for s in old["references"]]
    inputs = inventory(paths)
    extras = [EXAMPLES, ROOT / "datasets/proloc/source.json", *(CACHE / "evidence" / name for name in EVIDENCE)]
    if update:
        if UNIREF.exists():
            extras.append(UNIREF)
    else:
        extras = [ROOT / s["path"] for s in old["auxiliary"]]
    cluster_path = UNIREF if UNIREF in extras else None
    if not cluster_path:
        raise ValueError("The release requires its UniRef50 membership table. Restore the lock or fetch clusters.")
    auxiliary = inventory(extras)
    if not update:
        expected = {item["path"]: item["sha256"] for item in old["references"] + old["auxiliary"]}
        actual = {item["path"]: item["sha256"] for item in inputs + auxiliary}
        if actual != expected:
            raise ValueError("Input snapshot differs from data_pipeline/sources.lock.json")
        inputs, auxiliary = old["references"], old["auxiliary"]
    entries = load_files(paths)
    links = set()
    assertions, proloc_stats = native_proloc(ROOT, entries, links)
    assertions.extend(controls(ROOT, entries, links))
    assertions.extend(a for e in entries.values() for a in swiss_questions(e))
    groups, official, edges = build_groups(entries, assertions, links, cluster_path)
    if set(entries) != set(official):
        raise ValueError("UniRef50 coverage is incomplete for the eligible references. Refresh the cluster table.")
    rows, dedup = make_rows(assertions, groups, official)
    assignments, anchors, quarantine = assign(rows, groups, old.get("split_anchors", {}))
    parts = {s: [] for s in WEIGHTS}
    for r in rows:
        split = assignments.get(r["group"])
        if split:
            r["split"] = split
            parts[split].append(r)
    finals = [r for rs in parts.values() for r in rs]
    if any(not rs for rs in parts.values()):
        raise ValueError("Too few independent groups to populate all four splits")
    checks = verify_partitions(parts)
    checks.update({"canonical_reference_crc64_verified": len(entries),
                   "assay_reference_translation_verified": True, "assay_to_canonical_numbering_verified": True,
                   "sifts_to_precursor_maps_verified": 2, "modified_residue_identities_verified": True,
                   "disulfide_endpoint_identities_verified": True})
    cluster_members = {acc: sorted(ids) for acc,ids in sorted(official.items())}
    lock = {"format_version": 1, "references": inputs, "auxiliary": auxiliary,
            "uniref50_memberships": cluster_members, "split_anchors": anchors}
    manifest = {"schema_version": 1, "title": "Ordinary protein feature localization",
                "encoding": "UTF-8 JSON Lines, gzip", "counts": {s: len(rs) for s,rs in parts.items()},
                "split_roles": ROLES, "paths": {s: f"datasets/standardized/{s}.jsonl.gz" for s in WEIGHTS},
                "splits": {s: summary(rs) for s,rs in parts.items()}, "total": summary(finals),
                "frequencies": {k: dict(Counter(r[k] for r in finals)) for k in ("source","kind","feature")},
                "coordinate_checks": checks, "credits_and_permissions": CREDITS,
                "proloc": proloc_stats, "deduplication": dedup,
                "scope": {"reference_taxa": sorted({e.taxon for e in entries.values()}),
                          "taxonomic_and_functional_allowlist": "data_pipeline/scope.py",
                          "eligible_families": sorted({e.family for e in entries.values()}),
                          "taxon_names_in_rows": {str(r["provenance"]["taxon_id"]): r["provenance"]["organism"] for r in sorted(finals, key=lambda r:r["id"])},
                          "alphabet": "20 standard amino acids. Ambiguous or fragmentary sequences are excluded intact."},
                "observations": {"gfp_score_set": "urn:mavedb:00000080-a-2", "primary_source_paths":
                                 {name: str((CACHE / "evidence" / name).relative_to(ROOT)) for name in EVIDENCE},
                                 "gfp_score_rows_checked": next(a.observations["total_score_rows_checked"] for a in assertions
                                      if a.feature == "GFP brightness comparison"),
                                 "gfp_compared_variants": next(a.observations["compared_variants"] for a in assertions
                                      if a.feature == "GFP brightness comparison"),
                                 "insulin_structure": "1MSO, author chains B and A"},
                "grouping": {"method": "Connected components of source accessions/aliases, exact sequences, native ProLoc 50%-identity clusters, curated family keys, Swiss-Prot similarity families, official UniRef50 memberships for every eligible reference, GFP assay-to-canonical crosswalk, and all full-length pairs with global Levenshtein similarity >=80% (1 - edits / longer length).",
                             "target_fractions": WEIGHTS, "uniref50_mapped_reference_accessions": len(official),
                             "additional_near_duplicate_unions": edges, "quarantined_prior_split_conflicts": len(quarantine),
                             "rows_excluded_for_prior_split_conflicts": sum(r["group"] in quarantine for r in rows)},
                "source_lock": {"path": "data_pipeline/sources.lock.json", "sha256": hashlib.sha256(pretty(lock)).hexdigest(),
                                "uniprot_releases": sorted({i["release"] for i in inputs if i.get("release")}),
                                "eligible_reference_accessions": len(entries), "reviewed_reference_accessions": sum(e.reviewed for e in entries.values())},
                "semantics": "Positive reference annotations only. Missing annotations carry no absence label. InterPro matches describe signatures. Swiss-Prot annotation evidence varies by feature. Intervals refer to the supplied full sequence, including precursor peptides or the assay-specific translated reference. Each native instance keeps its boundaries. Bond endpoints remain singleton residues.",
                "paraphrases": "Up to two deterministic phrasings per assertion. The provenance.assertion_id field groups them for scoring.",
                "audit_policy": "Reserve audit for final evaluation. The pipeline validates labels, aggregate counts and split isolation without using audit outcomes to make modeling choices.",
                "files": {}}
    with tempfile.TemporaryDirectory(prefix="protein-corpus-", dir=CACHE) as temp:
        stage = Path(temp) / "standardized"
        stage.mkdir()
        for split, rs in parts.items():
            path = stage / (split + ".jsonl.gz")
            with path.open("wb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0, compresslevel=6) as f:
                for r in sorted(rs, key=lambda r: r["id"]):
                    ordered = {field: r[field] for field in ROW_FIELDS if field in r}
                    f.write((json.dumps(ordered, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"))
            manifest["files"][split] = {"path": manifest["paths"][split], "rows": len(rs),
                                        "bytes": path.stat().st_size, "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
        (stage / "manifest.json").write_bytes(pretty(manifest))
        publish(stage)
    if update:
        save(LOCK, pretty(lock))
        LOCK.chmod(0o644)
    print(dumps({"rows": manifest["counts"], "sources": manifest["frequencies"]["source"],
                 "native_proloc": proloc_stats, "distinct_sequences": manifest["total"]["sequences"]}), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--update-lock", action="store_true", help="Publish a new snapshot using the scoped cached sources")
    args = parser.parse_args()
    CACHE.mkdir(parents=True, exist_ok=True)
    with (CACHE / "build.lock").open("a") as lockfile:
        fcntl.flock(lockfile, fcntl.LOCK_EX)
        build(args.update_lock)
