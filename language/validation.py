"""Identity, native-coordinate and isolation checks for the paired wording study."""

from collections import Counter, defaultdict
import json
import re
import unicodedata

from selection import PROLOC, assertion, digest, locations
from questions import MODIFIED_AA, intervals
from scope import PROLOC_LABELS


ROLE_CUES = {
    "Proton acceptor": ("proton", "accept"), "Proton donor": ("proton", "don"),
    "Proton donor/acceptor": ("proton", "don", "accept", "both"),
    "Electrophile": ("electrophil",), "Nucleophile": ("nucleophil",),
    "Schiff-base intermediate with dihydroxyacetone-P": ("schiff-base", "intermediate", "dihydroxyacetone phosphate"),
    "Tele-phosphohistidine intermediate": ("tele-phosphohistidine", "intermediate"),
}
PHOSPHO_RESIDUES = {"Phosphoserine": "serine", "Phosphothreonine": "threonine", "Phosphotyrosine": "tyrosine"}


def norm(s):
    return " ".join(unicodedata.normalize("NFKC", s).casefold().split())


def check(condition, message):
    if not condition:
        raise ValueError(message)


def check_original_ids(r):
    # Same ordered payloads as data_pipeline.build.make_rows.
    def hashed(values):
        return digest(json.dumps(values, ensure_ascii=False, sort_keys=True, separators=(",", ":")))

    token = hashed((digest(r["sequence"]), r["source"], r["feature"], locations(r)))
    check(assertion(r) == "assertion-" + token[:24], "Source assertion ID differs from its target")
    check(r["id"] == "loc-" + hashed((token, r["question"]))[:24], "Source question ID differs from its wording")


def check_native(r):
    p, seq = r["provenance"], r["sequence"]
    check(re.fullmatch(r"[ACDEFGHIKLMNPQRSTVWY]+", seq), "Invalid source sequence")
    native = p["native_features"]
    spans = [tuple(f["location"]) for f in native]
    if r["source"] == PROLOC:
        check(PROLOC_LABELS[p["interpro_id"]] == r["feature"], "Changed signature label")
    else:
        check(p["reviewed"] is True, "Missing reviewed feature evidence")
    if p.get("feature_type") == "Disulfide bond":
        check(all(a < b and seq[a-1] == seq[b-1] == "C" for a, b in spans), "Invalid disulfide")
        spans = [(x, x) for pair in spans for x in pair]
    if p.get("feature_type") == "Modified residue":
        for f, (a, b) in zip(native, spans):
            label = f["note"].partition(";")[0].strip()
            check(a == b and seq[a-1] == MODIFIED_AA[label], "Modification differs from reference residue")
    check(locations(r) == intervals(spans, seq), "Native coordinates differ: " + r["id"])


def check_wording(r):
    """Mechanical guards complement the individual comparison with the source questions."""
    q, p = norm(r["question"]), r["provenance"]
    meta = p["wording"]
    tag = meta.get("taxon_mention")
    if tag:
        check(norm(tag) in q and norm(tag) in norm(p["organism"]), "Ungrounded taxon mention")
    ft, _, label = r["feature"].partition(" · ")
    if ft in {"Domain", "Repeat", "Motif", "Chain", "Peptide"}:
        check(bool(label) and norm(label) in q, "Missing qualified feature name")
    if r["source"] == PROLOC:
        check(norm(r["feature"]) in q and norm(p["interpro_id"]) in q and "match" in q,
              "Missing signature match or identifier")
    if ft == "Transit peptide":
        check("transit peptide" in q and all(t in q for t in re.findall(
            r"chloroplast|mitochondri|thylakoid|glyoxysom", norm(label))), "Missing transit peptide target")
    if ft == "Binding site":
        aliases = {"Ca(2+)": ("ca2+",), "Zn(2+)": ("zinc(ii)",)}
        check("bind" in q and any(name in q for name in (norm(label), *aliases.get(label, ()))),
              "Missing binding predicate or ligand")
    if ft == "Modified residue":
        phospho = label in PHOSPHO_RESIDUES and PHOSPHO_RESIDUES[label] in q and "phospho" in q
        check(norm(label) in q or phospho, "Missing chemical modification")
    if ft == "Active site":
        if label:
            check(all(term in q for term in ROLE_CUES[label]), "Missing catalytic role")
        else:
            check("active-site" in q or "active site" in q, "Missing general active-site annotation")

    # Digits are permitted inside grounded names such as 'S4', ligand charges and InterPro IDs.
    # Removing names as whole tokens keeps a numeric repeat label from masking a coordinate.
    entities = [r["feature"], p["protein_name"], p.get("interpro_id", "")]
    if re.fullmatch(r"[\d-]+", label):
        entities.append(f"“{label}”")
    else:
        entities.append(label)
    if label == "Ca(2+)":
        entities.append("Ca2+")
    for entity in sorted(filter(None, entities), key=len, reverse=True):
        q = re.sub(r"(?<!\w)" + re.escape(norm(entity)) + r"(?!\w)", " ", q)
    check(not re.search(r"\d", q), "Unattributed number in wording: " + r["question"])


def check_pairs(derived, originals, source_rows, quotas):
    check(len(derived) == len(originals) == sum(quotas.values()), "Unexpected paired size")
    check(Counter((r["kind"], r["source"]) for r in derived) == quotas, "Stratum quota changed")
    check(len({assertion(r) for r in derived}) == len(derived), "Duplicate assertion")
    check(len({(r["sequence"], locations(r)) for r in derived}) == len(derived), "Duplicate target")
    source_ids = {r["id"] for r in source_rows}
    seq_questions = {(r["sequence"], norm(r["question"])) for r in source_rows}
    new_ids = set()
    for r, original in zip(derived, originals):
        check_original_ids(original)
        p = r["provenance"].copy()
        wording = p.pop("wording")
        check(wording["original_question_id"] == original["id"] in source_ids, "Invalid source question link")
        check(r["id"] not in source_ids and r["id"] not in new_ids, "Duplicate derived ID")
        new_ids.add(r["id"])
        key = (r["sequence"], norm(r["question"]))
        check(key not in seq_questions, "Repeated sequence/question")
        seq_questions.add(key)
        restored = {**r, "id": original["id"], "question": original["question"], "provenance": p}
        check(restored == original, "Sequence, spans, source labels or provenance changed: " + r["id"])
        check_native(r)
        check_wording(r)


def identity_sets(rows):
    values = defaultdict(set)
    for r in rows:
        p = r["provenance"]
        for key in ("id", "sequence", "group"):
            values[key].add(r[key])
        values["assertion_id"].add(assertion(r))
        values["target"].add((r["sequence"], locations(r)))
        values["accession_or_alias"].update([r["protein_id"], p["accession"], *p.get("equivalent_accessions", [])])
        values["uniref50"].update(p.get("uniref50", []))
        for f in p["native_features"]:
            if "accession" in f:
                values["accession_or_alias"].add(f["accession"])
            if "cluster_id" in f:
                values["proloc_cluster"].add(f["cluster_id"])
    return values


def check_isolation(train, test):
    a, b = identity_sets(train), identity_sets(test)
    overlaps = {k: len(a[k] & b[k]) for k in sorted(set(a) | set(b))}
    check(not any(overlaps.values()), "Identity overlaps between allowed splits: " + str(overlaps))
    return overlaps
