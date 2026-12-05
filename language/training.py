"""Train-only alternate wording. The annotation type sets the meaning of each slot."""

from collections import Counter

from selection import PROLOC, SEED, assertion, digest
from questions import ROLES


TEMPLATES = {
    "binding": (
        "I'm filling in a ligand-binding table. What positions or ranges does the entry give for {label}?",
        "Could you pick out every part of the sequence marked for binding to {label}?",
        "I found {label} under binding sites. Where on the protein does the record put those annotations?",
        "For binding to {label}, what residue numbers or stretches should go on my annotated sequence?",
        "The ligand name in the entry is “{label}”. Where are its binding sites marked on the chain?",
        "If I follow the entry for binding to {label}, which parts of the protein do I mark?",
    ),
    "bond": (
        "Which cysteine positions are at the ends of the disulfide bonds in this entry?",
        "I want to mark each cysteine involved in an annotated disulfide bond. What positions do I need?",
        "For every disulfide bond on the record, could you give me its cysteine endpoints on the sequence?",
        "Where would I put a dot for each disulfide-linked cysteine listed for this protein?",
    ),
    "domain": (
        "Could you give me the boundaries for each domain listed under the name “{label}”?",
        "If I label the domains called “{label}” on this sequence, which stretches get the label?",
        "What residue range should I use for each occurrence of the annotated “{label}” domain?",
        "I'm reading about the “{label}” domain. Where does the entry mark each copy on this sequence?",
    ),
    "motif": (
        "The motif is listed as “{label}”. Which regions of the sequence carry that annotation?",
        "Could you find every stretch that the motif table calls “{label}”?",
        "I'm looking up the motif labeled “{label}”. Where does the record map it on this sequence?",
        "If I underline every annotated occurrence of the “{label}” motif, what should I underline?",
    ),
    "repeat": (
        "Where does the entry put each repeat labeled “{label}” along the chain?",
        "I'm using the repeat label “{label}”. Could you give me the boundaries of every repeat under that label?",
        "In the repeat list, which sequence ranges go with the label “{label}”?",
        "If I mark all the repeats this record calls “{label}”, which intervals do I mark?",
    ),
    "modification": (
        "Where on the sequence does the modification list use the name “{label}”?",
        "I need residue numbers for every {label} annotation. Which positions should go in my notes?",
        "Could you locate all the {modified_residues} in this entry?",
        "Which positions on this protein should carry the modification label “{label}” according to the record?",
        "I'd like to match the entry for {label} to the sequence. Which residues does it refer to?",
    ),
    "processing": (
        "Could you bracket the {processing_feature} using the full precursor's numbering?",
        "On a drawing of the entire precursor, which stretch gets the annotation for the {processing_feature}?",
        "What are the boundaries given for the {processing_feature} in this precursor sequence?",
        "I want to locate the {processing_feature} in the entry. Which part of the precursor does it cover?",
        "For the {processing_feature}, which residues would I copy from the annotated precursor?",
        "Which part of the precursor corresponds to the {processing_feature} shown in the entry?",
    ),
    "secondary": (
        "Where does each {singular} start and finish in the secondary-structure annotation?",
        "If I draw only the annotated {plural} along the chain, which stretches do I draw?",
        "I'd like a list of the residue ranges the record describes as {plural}. What goes on it?",
        "Where would I find each stretch marked as a {singular} in the protein's secondary structure?",
        "Which sections get the {singular} label when you lay the secondary-structure notes over the sequence?",
    ),
    "active": (
        "I'm collecting all the active-site labels on this enzyme. Which residue numbers do they go with?",
        "Which residues would I circle to show the active sites identified in this entry?",
        "Could you give me the positions from the active-site list for this enzyme?",
        "If I go through all the active-site annotations for this enzyme, which positions will I find?",
    ),
    "active_role": (
        "Could you locate the active-site residues described as {role} in this enzyme?",
        "Which residue positions does the active-site entry associate with {role}?",
        "If I want to highlight the active-site residues involved in {role}, which positions should I use?",
        "Where on the sequence does the active-site annotation mention {role}?",
    ),
    "signature": (
        "Could you show me the full sequence match listed for the {label}, InterPro {ipr}?",
        "I looked up {ipr}, the {label}. Where does ProLoc map the match on this protein?",
        "What range does the ProLoc match cover here for the {label} ({ipr})?",
        "Where in this sequence would I underline the match to {ipr}, the {label}?",
    ),
    "topology": (
        "What residue ranges does the topology annotation say span the membrane?",
        "Where do I draw each of the membrane-spanning segments listed for this protein?",
        "Could you give me the boundaries of every stretch labeled transmembrane in the record?",
        "If I shade the parts this entry marks as crossing the membrane, which residues get shaded?",
        "I need the sequence coordinates for all the annotated transmembrane segments. What are they?",
    ),
}

BUCKETS = {
    "Binding site": "binding", "Disulfide bond": "bond", "Domain": "domain", "Motif": "motif",
    "Repeat": "repeat", "Modified residue": "modification", "Transmembrane": "topology",
    "Signal": "processing", "Transit peptide": "processing", "Chain": "processing",
    "Propeptide": "processing", "Peptide": "processing", "Helix": "secondary",
    "Beta strand": "secondary", "Turn": "secondary", "Active site": "active",
}
SECONDARY = {"Helix": ("helix", "helices"), "Beta strand": ("beta strand", "beta strands"),
             "Turn": ("turn", "turns")}
TRANSIT = {"Chloroplast": "chloroplast transit peptide", "Mitochondrion": "mitochondrial transit peptide",
           "Thylakoid": "thylakoid transit peptide"}
PHOSPHO = {"Phosphoserine": "serines marked as phosphorylated",
           "Phosphothreonine": "threonines marked as phosphorylated",
           "Phosphotyrosine": "tyrosines marked as phosphorylated"}


def template_slots(r):
    ft, _, label = r["feature"].partition(" · ")
    if r["source"] == PROLOC:
        return "signature", {"label": r["feature"], "ipr": r["provenance"]["interpro_id"]}
    bucket = BUCKETS[ft]
    slots = {"label": label}
    if bucket == "processing":
        term = {"Signal": "signal peptide"}.get(ft, ft.lower())
        name = f"{term} labeled “{label}”" if label else term
        slots["processing_feature"] = TRANSIT.get(label, name) if ft == "Transit peptide" else name
    elif bucket == "secondary":
        slots["singular"], slots["plural"] = SECONDARY[ft]
    elif bucket == "modification":
        slots["modified_residues"] = PHOSPHO.get(label, f"residues listed as {label}")
    elif bucket == "active" and label:
        bucket, slots["role"] = "active_role", ROLES[label]
    return bucket, slots


def render_training(rows):
    # Distribute wordings evenly within each semantic bucket, independent of test text and coordinates.
    used, rendered = Counter(), {}
    for r in sorted(rows, key=lambda row: digest(SEED + "|train-wording|" + assertion(row))):
        bucket, slots = template_slots(r)
        bank = TEMPLATES[bucket]
        index = used[bucket] % len(bank)
        used[bucket] += 1
        rendered[assertion(r)] = bank[index].format(**slots), f"{bucket}/{index + 1}"
    for r in rows:
        question, template_id = rendered[assertion(r)]
        yield r, question, template_id
