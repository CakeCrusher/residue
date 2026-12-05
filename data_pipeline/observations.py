"""Recompute the narrow GFP comparison and insulin chain maps from primary data."""

import csv
from decimal import Decimal
from itertools import product
import json
import re


def gfp_observations(metadata_path, scores_path, sequence):
    record = json.loads(metadata_path.read_bytes())
    urn = "urn:mavedb:00000080-a-2"
    if record["urn"] != urn or record["license"]["shortName"] != "CC0" or len(record["targetGenes"]) != 1:
        raise ValueError("Unexpected GFP assay target or permissions")
    target = record["targetGenes"][0]["targetSequence"]
    if target["taxonomy"]["code"] != 6100 or target["sequenceType"] != "dna":
        raise ValueError("Unexpected GFP assay reference")
    # NCBI standard genetic code in T,C,A,G codon order, for this fixed target.
    codons = ("".join(c) for c in product("TCAG", repeat=3))
    aa = "FFLLSSSSYY**CC*WLLLLPPPPHHQQRRRRIIIMTTTTNNKKSSRRVVVVAAAADDEEGGGG"
    table = dict(zip(codons, aa))
    dna = target["sequence"]
    translated = "".join(table[dna[i:i+3]] for i in range(0,len(dna),3))
    if translated != sequence + "*":
        raise ValueError("Translated MaveDB target differs from the supplied assay sequence")
    variants = []
    total = 0
    with scores_path.open(encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            total += 1
            match = re.fullmatch(r"p\.Tyr([1-9]\d*)Phe", row["hgvs_pro"])
            if match and row["score"] and row["score"] != "NA":
                position = int(match[1])
                score = Decimal(row["score"])
                if not score.is_finite() or not 1 <= position <= len(sequence) or sequence[position-1] != "Y":
                    raise ValueError("Invalid measured GFP position or score")
                variants.append({"position": position, "hgvs_pro": row["hgvs_pro"],
                                 "score": row["score"], "unique_barcodes": int(row["uniqueBarcodes"]),
                                 "variant_urn": row["accession"]})
    if total != record["numVariants"] or len(variants) < 2 or len({v["position"] for v in variants}) != len(variants):
        raise ValueError("GFP score set has incomplete or ambiguous observations")
    variants.sort(key=lambda x: Decimal(x["score"]))
    if Decimal(variants[0]["score"]) == Decimal(variants[1]["score"]):
        raise ValueError("Minimum GFP score is tied")
    winner = variants[0]
    return {"assay_urn": urn, "total_score_rows_checked": total, "compared_variants": len(variants),
            "winning_variant": winner["hgvs_pro"], "variant_urn": winner["variant_urn"],
            "measured_score": float(winner["score"]), "unique_barcodes": winner["unique_barcodes"],
            "measured_substitutions": sorted(variants, key=lambda x: x["position"]),
            "minimum_position": winner["position"]}


def insulin_structure(path, accession):
    entry = json.loads(path.read_bytes())["1mso"]["UniProt"][accession]
    maps = []
    for chain in ("B","A"):
        rows = [r for r in entry["mappings"] if r["chain_id"] == chain]
        if len(rows) != 1 or rows[0]["identity"] != 1.0:
            raise ValueError("Expected one exact SIFTS mapping for each selected insulin chain")
        r = rows[0]
        a,b = r["start"],r["end"]
        if a.get("author_insertion_code") or b.get("author_insertion_code"):
            raise ValueError("Unexpected insertion code in insulin chain map")
        maps.append({"sequence_span": [r["unp_start"],r["unp_end"]], "pdb_author_chain": chain,
                     "pdb_author_span": [a["author_residue_number"],b["author_residue_number"]]})
    return maps
