"""Build compact ribbon traces from pinned wwPDB and reviewed UniProt records."""

import argparse
import hashlib
import json
import math
import re
from collections import defaultdict
from pathlib import Path
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent
SOURCES = ROOT / "sources"
PUBLIC = ROOT.parent / "web" / "public" / "structures"
CATALOG = ROOT.parent / "web" / "src" / "catalog.js"
LOCK = ROOT / "sources.lock.json"

AMINO = dict(zip(
    "ALA ARG ASN ASP CYS GLN GLU GLY HIS ILE LEU LYS MET PHE PRO SER THR TRP TYR VAL".split(),
    "ARNDCQEGHILKMFPSTWYV",
))
# 1GFL A80 is deposited as Arg. The reviewed sequence has Gln80.
KNOWN_DIFFERENCES = {("1GFL", "A", 80): ("Q", "R")}
ENTRIES = [
    ("P42212", "1GFL", ["A"]),
    ("P00918", "2CBA", ["A"]),
    ("P01308", "1MSO", ["A", "B"]),
    ("P0DP23", "1CLL", ["A"]),
]

def source_urls():
    urls = {}
    for accession, pdb, _ in ENTRIES:
        urls[pdb + ".pdb"] = f"https://files.rcsb.org/download/{pdb}.pdb"
        base = "https://www.ebi.ac.uk/pdbe/api"
        urls[pdb + ".sifts.json"] = f"{base}/mappings/uniprot/{pdb.lower()}"
        urls[pdb + ".residues.json"] = f"{base}/pdb/entry/residue_listing/{pdb.lower()}"
        urls[accession + ".json"] = f"https://rest.uniprot.org/uniprotkb/{accession}.json"
    return urls

def digest(data):
    return hashlib.sha256(data).hexdigest()

def load_sources(download):
    SOURCES.mkdir(exist_ok=True)
    pins = json.loads(LOCK.read_text()) if LOCK.exists() else {}
    records = {}
    for name, url in source_urls().items():
        path = SOURCES / name
        if download and not path.exists():
            with urlopen(url, timeout=45) as response:
                body = response.read()
            if name in pins and digest(body) != pins[name]["sha256"]:
                raise ValueError(f"{name}: upstream bytes differ from the pinned record")
            path.write_bytes(body)
        body = path.read_bytes()
        checksum = digest(body)
        if name in pins and pins[name] != {"url": url, "sha256": checksum}:
            raise ValueError(f"{name}: source differs from lock")
        records[name] = {"url": url, "sha256": checksum}
    return records

def auth_key(number, insertion):
    return (int(number), insertion.strip())

def first_model(lines):
    inside = True
    for line in lines:
        if line.startswith("MODEL "):
            inside = int(line[10:14]) == 1
        elif line.startswith("ENDMDL"):
            inside = False
        elif inside and line.startswith(("ATOM  ", "HETATM")):
            yield line

def read_pdb(lines):
    atoms = defaultdict(list)
    secondary = []
    bridges = []
    connections = set()
    for line in first_model(lines):
        chain = line[21].strip()
        key = auth_key(line[22:26], line[26])
        item = {
            "name": line[12:16].strip(), "resname": line[17:20].strip(),
            "alt": line[16].strip(), "occ": float(line[54:60]),
            "point": [float(line[s:s+8]) for s in (30, 38, 46)],
            "serial": int(line[6:11]), "element": line[76:78].strip(),
        }
        atoms[chain, key, item["resname"]].append(item)
    for line in lines:
        if line.startswith("HELIX "):
            secondary.append((line[19].strip(), auth_key(line[21:25], line[25]),
                              auth_key(line[33:37], line[37]), "H"))
        elif line.startswith("SHEET "):
            secondary.append((line[21].strip(), auth_key(line[22:26], line[26]),
                              auth_key(line[33:37], line[37]), "E"))
        elif line.startswith("SSBOND"):
            bridges.append(((line[15].strip(), auth_key(line[17:21], line[21])),
                            (line[29].strip(), auth_key(line[31:35], line[35]))))
        elif line.startswith("CONECT"):
            serials = [int(line[i:i+5]) for i in range(6, 31, 5) if line[i:i+5].strip()]
            if serials:
                connections.update(tuple(sorted((serials[0], s))) for s in serials[1:])
    # Pick one alternate conformer per component. Shared atoms have blank altloc.
    chosen = {}
    for key, candidates in atoms.items():
        occupancies = defaultdict(list)
        for atom in candidates:
            if atom["alt"]:
                occupancies[atom["alt"]].append(atom["occ"])
        alt = min(occupancies, key=lambda a: (-sum(occupancies[a])/len(occupancies[a]), a), default="")
        chosen[key] = {a["name"]: a for a in candidates if a["alt"] in ("", alt)}
    return chosen, secondary, bridges, connections

def canonical_map(pdb, accession, chain, sequence):
    def source(suffix):
        return json.loads((SOURCES / (pdb + suffix)).read_text())[pdb.lower()]
    regions = source(".sifts.json")["UniProt"][accession]["mappings"]
    regions = [r for r in regions if r["chain_id"] == chain]
    residues = next(c["residues"] for m in source(".residues.json")["molecules"]
                    for c in m["chains"] if c["chain_id"] == chain)
    mapped = {}
    for region in regions:
        begin = region["start"]["residue_number"]
        end = region["end"]["residue_number"]
        assert end-begin == region["unp_end"]-region["unp_start"]
        for r in residues:
            label = r["residue_number"]
            if begin <= label <= end and r["observed_ratio"] > 0:
                pos = region["unp_start"] + label-begin
                name = r["residue_name"]
                identity = (sequence[pos-1], AMINO[name])
                if identity[0] != identity[1]:
                    assert KNOWN_DIFFERENCES.get((pdb, chain, pos)) == identity, (pdb, chain, pos, identity)
                key = auth_key(r["author_residue_number"], r["author_insertion_code"])
                assert key not in mapped
                mapped[key] = (pos, name)
    assert mapped, f"No observed SIFTS-mapped residues in {pdb} {chain}"
    return mapped

def point(atom):
    return [round(v, 2) + 0.0 for v in atom["point"]]

def component(kind, residues, atoms, named_bonds=(), connections=()):
    atoms = [a for a in atoms if a and a["element"] not in ("H", "D")]
    lookup = {a["name"]: i for i, a in enumerate(atoms)}
    serials = {a["serial"]: i for i, a in enumerate(atoms)}
    bonds = {(lookup[a], lookup[b]) for a, b in named_bonds if a in lookup and b in lookup}
    bonds.update((serials[a], serials[b]) for a, b in connections if a in serials and b in serials)
    return {"kind": kind, "residues": sorted(set(residues)),
            "atoms": [[a["name"], *point(a)] for a in atoms], "bonds": sorted(bonds)}

def build_structure(accession, pdb, chains, record):
    canonical = record["sequence"]["value"]
    lines = (SOURCES / (pdb + ".pdb")).read_text().splitlines()
    assert lines[0][62:66] == pdb and record["primaryAccession"] == accession
    method = next(l[10:].strip() for l in lines if l.startswith("EXPDTA"))
    resolution = next(float(l.split()[3]) for l in lines if l.startswith("REMARK   2 RESOLUTION.") and "ANGSTROMS" in l)
    all_atoms, secondary, bridges, connections = read_pdb(lines)
    result = {"version": 1, "pdb": pdb, "accession": accession, "method": method,
              "resolution": resolution, "chains": [], "details": []}
    mapped = {}
    donors = []
    for chain in chains:
        sites = canonical_map(pdb, accession, chain, canonical)
        segments = []
        last_site = None
        last_ca = None
        for key, (site, name) in sorted(sites.items(), key=lambda pair: pair[1][0]):
            atoms = all_atoms[chain, key, name]
            ca = atoms.get("CA")
            if ca is None:
                continue
            mapped[chain, key] = ([site], atoms)
            ss = next((s for c, begin, end, s in secondary if c == chain and begin <= key <= end), "C")
            author = str(key[0]) + key[1]
            xyz = ca["point"]
            oxygen = atoms.get("O")
            guide = [round(o-a, 2) + 0.0 for o, a in zip(oxygen["point"], xyz)] if oxygen else [0, 0, 0]
            if last_site != site-1 or last_ca is None or math.dist(last_ca, xyz) > 4.6:
                segments.append([])
            segments[-1].append([site, author, ss, *point(ca), *guide])
            last_site, last_ca = site, xyz
            donors.extend((site, a) for a in atoms.values() if a["element"] in ("N", "O", "S"))
        result["chains"].append({"id": chain, "segments": segments})
    if pdb == "1GFL":
        # In THIS deposition the mature chromophore uses separate SER/TYR/GLY
        # records. The Ser65 C – Gly67 N cross-link is an explicit CONECT.
        pocket = {}
        for site in (65, 66, 67):
            for name, atom in mapped["A", (site, "")][1].items():
                label = f"{site}.{name}"
                pocket[label] = {**atom, "name": label}
        ring = ("65.CA-65.C 65.C-66.N 66.N-66.CA 66.CA-66.C 66.C-67.N "
                "67.N-67.CA 66.CA-66.CB 66.CB-66.CG 66.CG-66.CD1 "
                "66.CG-66.CD2 66.CD1-66.CE1 66.CD2-66.CE2 66.CE1-66.CZ "
                "66.CE2-66.CZ 66.CZ-66.OH 66.C-66.O")
        bonds = [pair.split("-") for pair in ring.split()]
        names = dict.fromkeys(n for pair in bonds for n in pair)
        crosslink = tuple(sorted([pocket["65.C"]["serial"], pocket["67.N"]["serial"]]))
        assert crosslink in connections and "O" not in mapped["A", (65,"")][1]
        result["details"].append(component("chromophore", [65, 66, 67],
                                          [pocket[n] for n in names], bonds, [crosslink]))
    for a, b in bridges:
        if a in mapped and b in mapped:
            ids_a, atoms_a = mapped[a]
            ids_b, atoms_b = mapped[b]
            atoms = [atoms_a.get("CA"), atoms_a.get("CB"), atoms_a.get("SG"),
                     atoms_b.get("SG"), atoms_b.get("CB"), atoms_b.get("CA")]
            if all(atoms):
                assert 1.75 <= math.dist(atoms[2]["point"], atoms[3]["point"]) <= 2.35
                detail = component("disulfide", ids_a + ids_b, atoms)
                detail["bonds"] = [[i, i+1] for i in range(5)]
                detail["atomSites"] = [ids_a[0]] * 3 + [ids_b[0]] * 3
                result["details"].append(detail)
    for (chain, key, name), atoms in all_atoms.items():
        if (pdb, name) not in (("2CBA", "ZN"), ("1CLL", "CA")):
            continue
        ion = atoms[name]
        coordinated = {site for site, a in donors if math.dist(ion["point"], a["point"]) < 3.05}
        if coordinated:
            result["details"].append(component("zinc" if name == "ZN" else "calcium", coordinated, [ion]))
        if name == "ZN":
            histidine = "CA-CB CB-CG CG-ND1 ND1-CE1 CE1-NE2 NE2-CD2 CD2-CG"
            bonds = [pair.split("-") for pair in histidine.split()]
            for ids, side in mapped.values():
                if ids[0] in coordinated and "ND1" in side and "NE2" in side:
                    names = dict.fromkeys(n for pair in bonds for n in pair)
                    result["details"].append(component("histidine", ids, [side.get(n) for n in names], bonds))
    return result

def observed_spans(chains):
    sites = sorted(row[0] for chain in chains for segment in chain["segments"] for row in segment)
    assert sites and len(set(sites)) == len(sites)
    spans = []
    for site in sites:
        if spans and site == spans[-1]["end"]+1:
            spans[-1]["end"] = site
        else:
            spans.append({"start": site, "end": site})
    return spans

def verify_features(accession, record, structure, features):
    """Check each curated claim against UniProt annotations or the PDB topology."""
    selections = {f["id"]: {n for span in f["spans"] for n in range(span["start"], span["end"]+1)}
                  for f in features}
    rows = {r[0]: r for ch in structure["chains"] for seg in ch["segments"] for r in seg}
    def places(kind, **filters):
        found = []
        for f in record["features"]:
            if f["type"] != kind or any(f.get(k) != v for k, v in filters.items()):
                continue
            a, b = (f["location"][key]["value"] for key in ("start", "end"))
            found.append((a, b))
        return found
    def span(a, b):
        return set(range(a, b+1))
    def donors(ligand):
        return {f["location"]["start"]["value"] for f in record["features"]
                if f["type"] == "Binding site" and f.get("ligand", {}).get("name") == ligand}
    details = structure["details"]
    if accession == "P42212":
        ring = next(d for d in details if d["kind"] == "chromophore")
        assert selections["chromophore"] == set(ring["residues"]) == span(65, 67)
        assert (65, 67) in places("Cross-link") and (66, 66) in places("Modified residue")
        assert record["sequence"]["value"][64:67] == "SYG"
        assert all(rows[n][2] == "E" for n in selections["barrel-strand"] | selections["barrel-seam"])
        assert selections["barrel-wall"] == {n for n, r in rows.items() if r[2] == "E"}
        seam = next(f["spans"] for f in features if f["id"] == "barrel-seam")
        a, b = (span(s["start"], s["end"]) for s in seam)
        assert min(math.dist(rows[i][3:6], rows[j][3:6]) for i in a for j in b) < 5.5
    elif accession == "P00918":
        zinc = next(d for d in details if d["kind"] == "zinc")
        assert selections["zinc-site"] == set(zinc["residues"]) == donors("Zn(2+)")
        assert selections["proton-shuttle"] == {n for n, _ in places("Active site")}
        substrate = next(f["location"] for f in record["features"] if f.get("ligand", {}).get("name") == "substrate")
        assert selections["substrate-site"] == span(substrate["start"]["value"], substrate["end"]["value"])
    elif accession == "P01308":
        for chain in ("A", "B"):
            bounds, = places("Peptide", description=f"Insulin {chain} chain")
            assert selections[chain.lower()+"-chain"] == span(*bounds)
        assert selections["signal-peptide"] == span(*places("Signal")[0])
        assert selections["c-peptide"] == span(*places("Propeptide", description="C peptide")[0])
        bridges = {tuple(d["residues"]) for d in details if d["kind"] == "disulfide"}
        assert bridges == set(places("Disulfide bond"))
        assert selections["disulfides"] == {n for pair in bridges for n in pair}
    elif accession == "P0DP23":
        metals = sorted((d["residues"] for d in details if d["kind"] == "calcium"), key=min)
        assert len(metals) == 4 and {n for site in metals for n in site} == donors("Ca(2+)")
        assert selections["first-calcium-loop"] == span(min(metals[0]), max(metals[0]))
        assert selections["second-calcium-loop"] == span(min(metals[1]), max(metals[1]))
        assert selections["third-calcium-loop"] == span(min(metals[2]), max(metals[2]))
        assert selections["calcium-ligands"] == donors("Ca(2+)")
        assert selections["fourth-calcium-loop"] == span(min(metals[3]), max(metals[3]))
        assert all(rows[n][2] == "H" for n in selections["central-helix"])

def serialize(value, pretty=False):
    args = {"indent": 2} if pretty else {"separators": (",", ":")}
    return json.dumps(value, ensure_ascii=False, allow_nan=False, **args) + "\n"

def emit(path, data, check):
    if check:
        if not path.exists() or path.read_text() != data:
            raise SystemExit(f"Generated output differs: {path.relative_to(ROOT.parent)}")
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        if not path.exists() or path.read_text() != data:
            path.write_text(data)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--download", action="store_true", help="fetch missing source records from their official URLs")
    parser.add_argument("--check", action="store_true", help="rebuild in memory and compare with checked-in outputs")
    args = parser.parse_args()
    pins = load_sources(args.download)
    descriptions = json.loads((ROOT / "catalog.data.json").read_text())
    catalog = []
    for accession, pdb, chains in ENTRIES:
        record = json.loads((SOURCES / (accession + ".json")).read_text())
        structure = build_structure(accession, pdb, chains, record)
        observed = observed_spans(structure["chains"])
        seen = {p for s in observed for p in range(s["start"], s["end"]+1)}
        item = dict(descriptions[accession])
        sequence = record["sequence"]["value"]
        assert re.fullmatch("[ACDEFGHIKLMNPQRSTVWY]+", sequence)
        assert re.fullmatch("#[0-9a-fA-F]{6}", item["color"])
        ids = set()
        for feature in item["features"]:
            assert feature["id"] not in ids and feature["questions"]
            ids.add(feature["id"])
            assert feature["sourceUrl"].startswith("https://")
            assert all(1 <= s["start"] <= s["end"] <= len(sequence) and
                       (set(range(s["start"], s["end"]+1)).isdisjoint(seen) if feature.get("sequenceOnly") else
                        set(range(s["start"], s["end"]+1)) <= seen) for s in feature["spans"]), feature
        verify_features(accession, record, structure, item["features"])
        item.update(id=accession, species=record["organism"]["scientificName"], pdb=pdb,
                    sequence=sequence, observedSpans=observed, resolution=structure["resolution"],
                    structureUrl="structures/" + pdb.lower() + ".json")
        catalog.append(item)
        emit(PUBLIC / (pdb.lower() + ".json"), serialize(structure), args.check)
        print(f"{pdb} {accession}: {len(seen)}/{len(sequence)} measured Cα positions; {observed}; "
              f"{len(structure['details'])} chemical details")
    module = ("// Generated from structures/catalog.data.json and pinned experimental records by structures/build.py.\n"
              "const base = import.meta.env?.BASE_URL ?? '/';\n\n"
              "export const proteins = " + serialize(catalog, pretty=True).rstrip() +
              ".map(protein => ({ ...protein, structureUrl: base + protein.structureUrl }));\n")
    emit(CATALOG, module, args.check)
    emit(LOCK, serialize(pins, pretty=True), args.check)

if __name__ == "__main__":
    main()
