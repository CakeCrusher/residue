"""Construct annotation-scoped questions. Every answer traces to native locations."""

from collections import defaultdict
from dataclasses import dataclass
import re

from scope import MAMMAL, UNSUITABLE


@dataclass
class Assertion:
    protein: str
    sequence: str
    source: str
    kind: str
    feature: str
    spans: tuple
    questions: tuple
    provenance: dict
    observations: dict = None


def intervals(pairs, seq):
    spans = tuple(sorted(set(tuple(p) for p in pairs)))
    if not spans or any(type(a) is not int or type(b) is not int or
                        not 1 <= a <= b <= len(seq) for a, b in spans):
        raise ValueError("Invalid one-based inclusive feature location")
    if any(left[1] >= right[0] for left, right in zip(spans, spans[1:])):
        return ()  # Native overlapping features have ambiguous instance boundaries.
    return spans


def identity(entry):
    return {"accession": entry.accession, "protein_name": entry.name,
            "taxon_id": entry.taxon, "organism": entry.organism, "family": entry.family,
            "sequence_version": entry.sequence_version, "entry_version": entry.entry_version,
            "reviewed": entry.reviewed, "url": "https://www.uniprot.org/uniprotkb/" + entry.accession}


KINDS = {"Active site": "site", "Binding site": "binding", "Domain": "domain",
         "Motif": "motif", "Repeat": "repeat", "Transmembrane": "topology",
         "Helix": "secondary_structure", "Beta strand": "secondary_structure",
         "Turn": "secondary_structure", "Transit peptide": "processing",
         "Signal": "processing", "Peptide": "processing", "Propeptide": "processing",
         "Chain": "processing", "Disulfide bond": "bond", "Modified residue": "modification"}
ROLES = {"Proton acceptor": "accepting a proton", "Proton donor": "donating a proton",
         "Proton donor/acceptor": "acting as both a proton donor and a proton acceptor",
         "Proton relay": "relaying protons", "Nucleophile": "acting as the nucleophile",
         "Electrophile": "acting as the electrophile",
         "Schiff-base intermediate with dihydroxyacetone-P": "forming a Schiff-base intermediate with dihydroxyacetone phosphate",
         "Phosphoserine intermediate": "forming a phosphoserine intermediate",
         "Tele-phosphohistidine intermediate": "forming a tele-phosphohistidine intermediate"}
MODIFIED_AA = {"Phosphoserine": "S", "Phosphothreonine": "T", "Phosphotyrosine": "Y",
               "N6-acetyllysine": "K", "N-acetylalanine": "A", "N-acetylserine": "S",
               "N-acetylmethionine": "M", "4-hydroxyproline": "P"}


def label_for(ft):
    kind, note = ft["type"], ft["note"].strip()
    if kind not in KINDS:
        return None
    if kind == "Binding site":
        return ft["ligand"] if ft["ligand"].lower() not in {"", "ligand", "substrate"} else None
    if kind in ("Domain", "Repeat", "Peptide", "Chain", "Motif"):
        if not note:
            return None
        if kind in ("Domain", "Repeat"):
            return note.split(";", 1)[0].strip()
        return note
    if kind == "Modified residue":
        chemical = note.split(";", 1)[0].strip()
        return chemical if chemical in MODIFIED_AA else None
    if kind == "Disulfide bond":
        return "" if not note else None
    if kind in ("Transit peptide", "Propeptide"):
        return note
    return ""


def phrasing(kind, label):
    if kind == "Binding site":
        return (f"Which positions are annotated as binding {label}?",
                f"Where does the reviewed entry place the {label} binding sites?",
                f"Which residues or segments does UniProt assign to binding {label}?")
    if kind == "Active site":
        if label:
            return (f"Which active-site residues are annotated as {ROLES[label]} during catalysis?",
                    f"Where does the reviewed entry identify active-site residues involved in {ROLES[label]}?",
                    f"Which positions does UniProt associate with {ROLES[label]} in the catalytic mechanism?")
        return ("Which positions does UniProt annotate as active sites in this enzyme?",
                "Where are the catalytic residues marked in the reviewed sequence?",
                "Which residues have an active-site annotation?")
    if kind in ("Domain", "Repeat", "Motif"):
        term = kind.lower()
        return (f"Which segments carry a “{label}” {term} annotation?",
                f"Where does UniProt place the {term} called “{label}” in this sequence?",
                f"Which intervals are assigned to the “{label}” {term} in the reviewed entry?")
    if kind == "Transmembrane":
        return ("Which stretches of this protein are annotated as membrane-spanning?",
                "Where are the transmembrane segments marked in the reviewed sequence?",
                "Which intervals does UniProt identify as crossing the membrane?")
    if kind in ("Helix", "Beta strand", "Turn"):
        plural = {"Helix": "helices", "Beta strand": "beta strands", "Turn": "turns"}[kind]
        return (f"Which parts of this sequence are annotated as {plural}?",
                f"Where does the reviewed secondary-structure annotation place the {plural}?",
                f"Which sequence intervals does UniProt mark as {plural}?")
    if kind == "Signal":
        return ("Which interval is annotated as the signal peptide of this precursor?",
                "Where does the reviewed sequence place the signal peptide?",
                "Which residues make up the annotated signal peptide?")
    if kind == "Transit peptide":
        target = {"Chloroplast": "chloroplast ", "Mitochondrion": "mitochondrial ",
                  "Thylakoid": "thylakoid "}.get(label, "")
        phrase = target + "transit peptide"
        if label and not target:
            phrase += f" labeled “{label}”"
        return (f"Which interval is annotated as the {phrase}?",
                f"Where is the {phrase} marked on this precursor?",
                f"Which residues are assigned to the {phrase} in the reviewed sequence?")
    if kind == "Disulfide bond":
        return ("Which cysteines are paired by the disulfide bonds annotated in this protein?",
                "Where are the two cysteine endpoints of each annotated disulfide bond?",
                "Which residue positions form the disulfide-linked cysteine pairs in the reviewed sequence?")
    if kind == "Modified residue":
        return (f"Which positions are annotated as {label.lower()} in this sequence?",
                f"Where does UniProt record the modification “{label}”?",
                f"Which residues carry the “{label}” annotation?")
    term = {"Chain": "chain", "Peptide": "peptide", "Propeptide": "propeptide"}[kind]
    phrase = f"{term} labeled “{label}”" if label else term
    return (f"Which part of the precursor is annotated as the {phrase}?",
            f"Where does UniProt place the {phrase} within this sequence?",
            f"Which residues belong to the annotated {phrase}?")


def swiss_questions(entry):
    if not entry.reviewed:
        return
    groups = defaultdict(list)
    numbered = defaultdict(set)
    for ft in entry.features:
        if ft["type"] in ("Domain", "Repeat"):
            m = re.fullmatch(r"(.+?) (?:repeat )?(\d+)", label_for(ft) or "", re.I)
            if m:
                numbered[ft["type"], m[1]].add(m[2])
    complex_bonds = any(ft["type"] == "Disulfide bond" and ft["note"] for ft in entry.features)
    for ft in entry.features:
        if entry.accession in MAMMAL and ft["type"] in ("Peptide", "Propeptide"):
            continue
        label = label_for(ft)
        if label is not None and ft["type"] in ("Domain", "Repeat"):
            base = re.sub(r" (?:repeat )?\d+$", "", label, flags=re.I)
            if len(numbered[ft["type"], base]) >= 2:
                label = base
        if ft["type"] == "Disulfide bond" and complex_bonds:
            continue
        if label is not None and len(label) < 110 and not UNSUITABLE.search(label):
            groups[ft["type"], label].append(ft)
            if ft["type"] == "Active site":
                for role in {part.strip() for part in ft["note"].split(";")} & ROLES.keys():
                    groups["Active site", role].append(ft)
    dual = groups.get(("Active site", "Proton donor/acceptor"), [])
    for role in ("Proton donor", "Proton acceptor"):
        if ("Active site", role) in groups:
            groups["Active site", role].extend(ft for ft in dual if ft not in groups["Active site", role])
    active_notes = {ft["note"].split(";", 1)[0].strip() for ft in groups.get(("Active site", ""), [])}
    if len(active_notes) == 1 and active_notes.issubset(ROLES):
        del groups["Active site", ""]
    for (kind, label), feats in sorted(groups.items()):
        if any(not ft["location"] for ft in feats):
            continue  # Dropping one uncertain copy would give a partial answer.
        native = [ft["location"] for ft in feats]
        if kind == "Modified residue" and any(a != b or entry.sequence[a-1] != MODIFIED_AA[label] for a,b in native):
            raise ValueError(f"Modified residue disagrees with reference sequence: {entry.accession}")
        if kind == "Disulfide bond":
            if any(a == b or entry.sequence[a-1] != "C" or entry.sequence[b-1] != "C" for a,b in native):
                continue
            positions = ((x, x) for a,b in native for x in (a,b))
        else:
            positions = native
        spans = intervals(positions, entry.sequence)
        if not spans or spans == ((1, len(entry.sequence)),):
            continue
        if kind == "Chain" and all(a <= 2 and b == len(entry.sequence) for a,b in spans):
            continue
        # Dedicated literature-backed questions already cover these exact targets.
        if entry.accession == "P00918" and (kind == "Active site" or (kind, label) == ("Binding site", "Zn(2+)")):
            continue
        prov = identity(entry)
        prov.update({"feature_type": kind, "evidence_type": "Reviewed UniProt feature annotation",
                     "native_features": [
            {k: v for k, v in ft.items() if k != "type" and v} for ft in feats]})
        yield Assertion(entry.accession, entry.sequence, "Swiss-Prot", KINDS[kind],
                        kind + (" · " + label if label else ""), spans, phrasing(kind, label), prov)
