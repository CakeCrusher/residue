"""Read canonical UniProt sequences and native feature tables without rewriting residues."""

from dataclasses import dataclass
import gzip
import hashlib
import json
import re

from scope import EXCLUDED_FUNCTION, family_for


TYPES = {"ACT_SITE": "Active site", "BINDING": "Binding site", "DOMAIN": "Domain",
         "REPEAT": "Repeat", "MOTIF": "Motif", "TRANSIT": "Transit peptide",
         "SIGNAL": "Signal", "TRANSMEM": "Transmembrane", "PEPTIDE": "Peptide",
         "PROPEP": "Propeptide", "CHAIN": "Chain", "DISULFID": "Disulfide bond",
         "HELIX": "Helix", "STRAND": "Beta strand", "TURN": "Turn",
         "MOD_RES": "Modified residue", "CROSSLNK": "Cross-link"}
AA = re.compile(r"[ACDEFGHIKLMNPQRSTVWY]+")
LOCATION = re.compile(r"(\d+)(?:\.\.(\d+))?")


@dataclass
class Entry:
    accession: str
    aliases: tuple
    taxon: int
    organism: str
    name: str
    family: str
    sequence: str
    sequence_version: int
    entry_version: int
    reviewed: bool
    features: list
    similarity: str


def valid_sequence(seq, length):
    return len(seq) == length and bool(AA.fullmatch(seq))


def crc_byte(value):
    for _ in range(8):
        value = (value >> 1) ^ (0xD800000000000000 if value & 1 else 0)
    return value


CRC64_TABLE = tuple(map(crc_byte, range(256)))


def uniprot_crc64(seq):
    value = 0
    for aa in seq.encode("ascii"):
        value = (value >> 8) ^ CRC64_TABLE[(value ^ aa) & 255]
    return f"{value:016X}"


def json_entry(raw):
    acc = raw["primaryAccession"]
    organism = raw["organism"]
    desc = raw["proteinDescription"]
    desc_name = desc.get("recommendedName") or (desc.get("submissionNames") or [{}])[0]
    name = desc_name.get("fullName", {}).get("value", "")
    functions = (t["value"] for c in raw.get("comments", []) if c["commentType"] == "FUNCTION"
                 for t in c.get("texts", []))
    if any(EXCLUDED_FUNCTION.search(t) for t in functions):
        return None
    family = family_for(acc, organism["taxonId"], name, [k["name"] for k in raw.get("keywords", [])])
    if not family or "fragment" in desc.get("flag", "").casefold():
        return None
    seq = raw["sequence"]
    if not valid_sequence(seq["value"], seq["length"]):
        return None
    if seq.get("md5") and hashlib.md5(seq["value"].encode()).hexdigest() != seq["md5"].lower():
        raise ValueError(f"Sequence MD5 mismatch for {acc}")
    if seq.get("crc64") != uniprot_crc64(seq["value"]):
        raise ValueError(f"Sequence CRC64 mismatch for {acc}")
    versions = raw["entryAudit"]
    features = []
    for ft in raw.get("features", []):
        loc = ft["location"]
        start, end = loc["start"], loc["end"]
        exact = not loc.get("sequence") and all(
            p.get("modifier") == "EXACT" and type(p.get("value")) is int for p in (start, end))
        features.append({"type": ft["type"], "note": ft.get("description", ""),
                         "location": (start["value"], end["value"]) if exact else None,
                         "ligand": ft.get("ligand", {}).get("name", ""),
                         "id": ft.get("featureId"), "evidence": [
                             "|".join(filter(None, (e["evidenceCode"],
                                 ":".join(filter(None, (e.get("source"), e.get("id")))))))
                             for e in ft.get("evidences", [])]})
    sim = next((t["value"] for c in raw.get("comments", []) if c["commentType"] == "SIMILARITY"
                for t in c.get("texts", []) if t["value"].startswith("Belongs to the ")), "")
    return Entry(acc, tuple(raw.get("secondaryAccessions", [])), organism["taxonId"],
                 organism["scientificName"], name, family, seq["value"], versions["sequenceVersion"],
                 versions["entryVersion"], raw["entryType"] == "UniProtKB reviewed (Swiss-Prot)",
                 features, sim)


def native_features(lines):
    current = None
    for line in lines:
        key, value = line[5:13].strip(), line[13:].strip()
        if key:
            if current:
                yield feature_from_parts(*current)
            current = (key, value, [])
        elif current:
            current[2].append(value)
    if current:
        yield feature_from_parts(*current)


def feature_from_parts(key, location, lines):
    values = dict(re.findall(r'/(\w+)="([^"]*)"', " ".join(lines)))
    loc = LOCATION.fullmatch(location)
    evidence = values.get("evidence", "").replace(" ", "")
    return {"type": TYPES.get(key, key), "note": values.get("note", ""), "id": values.get("id"),
            "location": (int(loc[1]), int(loc[2] or loc[1])) if loc else None,
            "ligand": values.get("ligand", ""), "evidence": evidence.split(",") if evidence else []}


def flat_entry(lines):
    fields = {}
    for line in lines:
        fields.setdefault(line[:2], []).append(line)
    def value(key):
        return " ".join(line[5:].strip() for line in fields.get(key, ()))
    ids = value("AC").rstrip(";").split("; ")
    taxon = re.match(r"NCBI_TaxID=(\d+)", value("OX"))
    desc = value("DE")
    recname = re.search(r"(?:RecName|SubName): Full=([^;{]+)", desc)
    if not taxon or not recname or re.search(r"Flags: [^;]*Fragment", desc, re.I):
        return None
    name = recname[1].strip()
    taxon = int(taxon[1])
    family = family_for(ids[0], taxon, name, [value("KW")])
    if not family:
        return None
    comments = value("CC")
    if any(EXCLUDED_FUNCTION.search(t) for t in re.findall(r"-!- FUNCTION: (.*?)(?= -!- |$)", comments)):
        return None
    seq = "".join("".join(fields.get("  ", ())).split())
    sq = value("SQ")
    length = re.match(r"SEQUENCE\s+(\d+) AA;", sq)
    if not length or not valid_sequence(seq, int(length[1])):
        return None
    checksum = re.search(r"([0-9A-F]{16}) CRC64", sq)
    if not checksum or checksum[1] != uniprot_crc64(seq):
        raise ValueError(f"Sequence CRC64 mismatch for {ids[0]}")
    dates = value("DT")
    sv = re.search(r"sequence version (\d+)", dates, re.I)
    ev = re.search(r"entry version (\d+)", dates, re.I)
    if not (sv and ev):
        raise ValueError(f"Missing sequence or entry version for {ids[0]}")
    # Preserve only the membership sentence. Other prose can describe shared
    # folds or associated enzymes that do not establish homology.
    sim = re.search(r"-!- SIMILARITY: (Belongs to the [^.]+\.)", comments)
    return Entry(ids[0], tuple(ids[1:]), taxon, value("OS").rstrip("."), name, family, seq,
                 int(sv[1]), int(ev[1]), " Reviewed;" in value("ID"),
                 list(native_features(fields.get("FT", ()))), sim[1] if sim else "")


def load_files(paths):
    entries = {}
    for path in paths:
        if path.suffix == ".json":
            parsed = json.loads(path.read_bytes())
            stream = (json_entry(r) for r in (parsed["results"] if "results" in parsed else [parsed]))
            for entry in stream:
                keep(entries, entry)
        else:
            opener = gzip.open if path.suffix == ".gz" else open
            with opener(path, "rt", encoding="utf-8") as f:
                lines = []
                for line in f:
                    if line.startswith("//"):
                        keep(entries, flat_entry(lines))
                        lines = []
                    else:
                        lines.append(line.rstrip("\n"))
                if lines:
                    raise ValueError(f"Incomplete final record in {path}")
    return entries


def keep(entries, entry):
    if entry is None:
        return
    prev = entries.get(entry.accession)
    if prev and (prev.sequence != entry.sequence or prev.entry_version != entry.entry_version):
        raise ValueError(f"Conflicting source versions for {entry.accession}")
    if not prev or (entry.reviewed and not prev.reviewed):
        entries[entry.accession] = entry
