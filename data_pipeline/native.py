"""Join the native benchmark and the supplied, accession-specific educational controls."""

from collections import Counter, defaultdict
import gzip
import hashlib
import json

from observations import gfp_observations, insulin_structure
from questions import Assertion, identity, intervals
from scope import PROLOC_LABELS


def native_proloc(root, entries, links):
    dataset = root / "datasets/proloc"
    info = json.loads((dataset / "source.json").read_bytes())
    accession_index = {alias: e for e in entries.values() for alias in (e.accession, *e.aliases)}
    hashes = {hashlib.sha1(e.sequence.encode()).hexdigest(): e for e in entries.values()}
    groups = defaultdict(list)
    stats = Counter()
    candidate_accessions = set()
    for file in sorted(info["files"], key=lambda x: x["path"]):
        path = dataset / file["path"]
        if hashlib.sha256(path.read_bytes()).hexdigest() != file["sha256"]:
            raise ValueError(f"Changed native benchmark file: {path.name}")
        with gzip.open(path, "rt", encoding="utf-8") as stream:
            for line in stream:
                r = json.loads(line)
                stats["inspected_rows"] += 1
                if r["interpro_id"] in PROLOC_LABELS:
                    stats["rows_with_selected_interpro_ids"] += 1
                    candidate_accessions.update(r["source_protein_ids"])
                    candidate_accessions.add(r["protein_id"])
                same = hashes.get(r["sequence_hash"])
                if same and same.sequence == r["full_sequence"]:
                    links.add((same.accession, "proloc:" + r["cluster_id"]))
                entry = accession_index.get(r["protein_id"])
                if not entry:
                    continue
                links.add((entry.accession, "proloc:" + r["cluster_id"]))
                if r["full_sequence"] != entry.sequence:
                    stats["accession_matched_but_sequence_changed"] += 1
                    continue
                stats["verified_native_rows"] += 1
                if r["interpro_id"] in PROLOC_LABELS:
                    groups[entry.accession, r["interpro_id"]].append(r)
    out = []
    for (acc, ipr), rows in sorted(groups.items()):
        entry = entries[acc]
        unique = {(r["start"], r["end"]) for r in rows}
        # ProLoc can retain just one representative of several copies. A generic
        # feature-name question would make additional real copies false negatives.
        if any(r["distinct_patch_count_in_group"] > len(unique) or
               r["candidate_patch_count_in_group"] > len(unique) or
               r["collapsed_patch_cluster_size"] != 1 or
               r["normalized_patch"] != f"{r['start']}:{r['end']}" or
               r["length"] != r["end"] - r["start"] + 1 for r in rows):
            stats["incomplete_or_ambiguous_feature_groups"] += 1
            continue
        spans = intervals(unique, entry.sequence)
        if not spans:
            stats["overlapping_feature_groups"] += 1
            continue
        label = PROLOC_LABELS[ipr]
        qs = (f"Where is the annotated {label} ({ipr}) in this sequence?",
              f"Which intervals does ProLoc report for the {label} ({ipr})?",
              f"Which part of this protein matches the {label} in InterPro entry {ipr}?")
        prov = identity(entry)
        prov.update({"interpro_id": ipr, "interpro_url": f"https://www.ebi.ac.uk/interpro/entry/InterPro/{ipr}/",
                     "evidence_type": "InterPro signature match retained by ProLoc",
                     "native_features": [{"sample_id": r["sample_id"], "native_split": r["split"],
                         "cluster_id": r["cluster_id"], "accession": r["protein_id"],
                         "description": r["function_text"], "location": [r["start"], r["end"]]}
                         for r in sorted(rows, key=lambda r: r["sample_id"])]})
        out.append(Assertion(acc, entry.sequence, "ProLoc", rows[0]["kind"], label, spans, qs, prov))
    stats["eligible_feature_groups"] = len(out)
    stats["distinct_candidate_accessions_queried"] = len(candidate_accessions)
    return out, dict(stats)


def controls(root, entries, links):
    rows = [json.loads(l) for l in (root / "datasets/protein_qa_examples.jsonl").read_text().splitlines()]
    evidence = root / ".work/data-cache/evidence"
    questions = {
        "gfp-chromophore": ("GFP chromophore", "modification",
            "Which three residues give rise to the chromophore in the Aequorea GFP reference?", "SYG"),
        "insulin-mature-chains": ("Mature insulin B and A chains", "processing",
            "Which intervals remain as the two peptide chains of mature insulin after precursor processing?", ""),
        "carbonic-anhydrase-zinc": ("Catalytic zinc ligands", "binding",
            "Which histidines coordinate the catalytic zinc in carbonic anhydrase II?", "HHH"),
        "carbonic-anhydrase-proton": ("Proton-shuttling histidine", "site",
            "Where is the histidine identified as the proton shuttle in carbonic anhydrase II?", "H"),
    }
    out = []
    for r in rows:
        rid = r["id"]
        if rid == "rubisco-motif":
            continue  # Bacterial taxon outside this corpus's positive taxon list.
        src = r["source"]
        seq = r["sequence"]
        spans = intervals(r["answer_spans"], seq)
        if rid == "gfp-assay-brightness":
            gfp = entries["P42212"]
            offset = [(i+2, a, b) for i,(a,b) in enumerate(zip(gfp.sequence[1:], seq)) if a != b]
            if len(seq) != len(gfp.sequence)-1 or offset != [(64, "F", "L")] or spans != ((65,65),) or seq[64] != "Y":
                raise ValueError("GFP assay reference coordinate mismatch")
            links.add((r["sequence_id"], "P42212"))
            obs = {k: src[k] for k in ("compared_variants", "selection_rule", "winning_variant",
                                       "measured_score", "unique_barcodes", "variant_urn", "cross_reference")}
            measured = gfp_observations(evidence / "gfp-score-set.json", evidence / "gfp-scores.csv", seq)
            if any(measured[k] != obs[k] for k in ("compared_variants", "winning_variant", "measured_score",
                                                     "unique_barcodes", "variant_urn")) or spans != ((measured["minimum_position"],)*2,):
                raise ValueError("Primary MaveDB measurements differ from the supplied comparison")
            obs.update(measured)
            prov = {"taxon_id": gfp.taxon, "organism": gfp.organism, "family": gfp.family,
                    "protein_name": r["protein"], "source_record": rid, "urls": src["urls"],
                    "assay_reference": src["assay_reference"], "canonical_cross_reference": src["cross_reference"],
                    "evidence_type": src["kind"]}
            qs = (r["question"], "Of the measured single Tyr-to-Phe changes in this GFP score set, which assay-reference position had the lowest brightness score?")
            out.append(Assertion(r["sequence_id"], seq, "MaveDB", "assay", "GFP brightness comparison", spans, qs, prov, obs))
            tested = tuple((v["position"],v["position"]) for v in measured["measured_substitutions"])
            qs = ("Which tyrosines in this GFP assay reference have a reported single Tyr-to-Phe brightness measurement?",
                  "At which reference positions does this GFP score set report a brightness score for tyrosine replaced only by phenylalanine?")
            out.append(Assertion(r["sequence_id"], seq, "MaveDB", "assay", "GFP measured Tyr-to-Phe positions",
                                 tested, qs, prov, {"assay_urn": measured["assay_urn"],
                                 "measured_substitutions": measured["measured_substitutions"]}))
            continue
        acc = r["sequence_id"].removeprefix("UniProtKB:")
        entry = entries[acc]
        if seq != entry.sequence or src["uniprot_sequence_version"] != entry.sequence_version:
            raise ValueError(f"Example no longer matches its canonical reference: {rid}")
        feature, kind, other, residues = questions[rid]
        if residues and "".join(seq[a-1:b] for a,b in spans) != residues:
            raise ValueError(f"Control residue identities changed for {rid}")
        if rid == "insulin-mature-chains":
            peptide_ids = {x["id"] for x in src["features"]}
            native = {x["location"] for x in entry.features if x["id"] in peptide_ids}
        elif rid == "gfp-chromophore":
            native = {x["location"] for x in entry.features if x["type"] == "Cross-link" and "imidazolinone" in x["note"]}
        elif rid == "carbonic-anhydrase-zinc":
            native = {x["location"] for x in entry.features if x["type"] == "Binding site" and x["ligand"] == "Zn(2+)"}
        else:
            native = {x["location"] for x in entry.features if x["type"] == "Active site" and "Proton" in x["note"]}
        if set(spans) != native:
            raise ValueError(f"Native feature set differs from supplied control: {rid}")
        prov = identity(entry)
        prov.update({"source_record": rid, "reference_evidence": src, "evidence_type": src["kind"]})
        source = "M-CSA" if rid == "carbonic-anhydrase-proton" else "Swiss-Prot"
        out.append(Assertion(acc, seq, source, kind, feature, spans, (r["question"], other), prov))
        if rid == "insulin-mature-chains":
            maps = insulin_structure(evidence / "1mso.sifts.json", acc)
            if maps != src["structure_example"]["maps"] or {tuple(x["sequence_span"]) for x in maps} != set(spans) or any(
                    x["sequence_span"][1]-x["sequence_span"][0] != x["pdb_author_span"][1]-x["pdb_author_span"][0]
                    for x in maps):
                raise ValueError("PDB mapping from supplied reference does not agree with precursor")
            qs = ("Which precursor intervals map to author chains B and A of PDB entry 1MSO?",
                  "Where do the B and A chains in insulin structure 1MSO map onto this precursor sequence?")
            out.append(Assertion(acc, seq, "PDBe", "structure_mapping", "1MSO B/A chain mapping", spans, qs,
                                 {**identity(entry), "pdb_id": "1MSO", "evidence_type": "SIFTS mapping",
                                  "url": "https://www.ebi.ac.uk/pdbe/api/mappings/uniprot/1mso"},
                                 {"maps": maps, "chain_identity": 1.0}))
    return out
