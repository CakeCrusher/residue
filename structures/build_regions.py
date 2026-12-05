"""Build the four-protein region index offline. Use --check to verify the saved index."""

import argparse
import json
import math
import re
from collections import Counter, defaultdict
from pathlib import Path
from tempfile import NamedTemporaryFile

if __package__:
    from . import build as structures
else:
    import build as structures


ROOT = Path(__file__).resolve().parent
OUTPUT = ROOT.parent / "web/src/regions.data.json"
ENTRIES = {
    "P42212": ("1GFL", ["A"]),
    "P00918": ("2CBA", ["A"]),
    "P01308": ("1MSO", ["A", "B"]),
    "P0DP23": ("1CLL", ["A"]),
}
AA = {letter: code.title() for code, letter in structures.AMINO.items()}
AA_NAMES = dict(zip("ARNDCQEGHILKMFPSTWYV", (
    "alanine arginine asparagine aspartate cysteine glutamine glutamate glycine histidine "
    "isoleucine leucine lysine methionine phenylalanine proline serine threonine tryptophan tyrosine valine"
).split()))
ORDINALS = ("first second third fourth fifth sixth seventh eighth ninth tenth "
            "eleventh twelfth thirteenth fourteenth fifteenth sixteenth").split()


def span(start, end):
    return {"start": start, "end": end}


def bounds(annotation):
    loc = annotation["location"]
    if any(loc[key]["modifier"] != "EXACT" for key in ("start", "end")):
        raise ValueError(f"Uncertain location: {loc}")
    return loc["start"]["value"], loc["end"]["value"]


def slug(value):
    return re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")


def feature(identifier, label, description, spans, source, keywords):
    return dict(id=identifier, label=label, description=description, spans=spans,
                sourceUrl=source, keywords=list(dict.fromkeys(keywords)))


def uniprot_url(accession, section):
    return f"https://www.uniprot.org/uniprotkb/{accession}/entry#{section}"


def author_key(row):
    match = re.fullmatch(r"(-?\d+)([A-Za-z]?)", row[1])
    return int(match[1]), match[2]


def geometry(record, structure, lines):
    pdb = structure["pdb"]
    # Read individual HELIX records: distinct, adjacent helices share 'H' in the trace.
    intervals = set()
    for chain in structure["chains"]:
        chain_id = chain["id"]
        for line in lines:
            if line.startswith("HELIX ") and line[19] == line[31] == chain_id:
                kind, subtype = "helix", {1: "alpha", 5: "3₁₀"}[int(line[38:40])]
                begin = structures.auth_key(line[21:25], line[25])
                end = structures.auth_key(line[33:37], line[37])
            elif line.startswith("SHEET ") and line[21] == line[32] == chain_id:
                kind, subtype = "strand", "beta"
                begin = structures.auth_key(line[22:26], line[26])
                end = structures.auth_key(line[33:37], line[37])
            else:
                continue
            # The trace already splits at missing positions, chain breaks and Cα gaps.
            for segment in chain["segments"]:
                sites = [row[0] for row in segment if begin <= author_key(row) <= end]
                if sites:
                    if sites != list(range(sites[0], sites[-1] + 1)):
                        raise ValueError(f"Discontinuous trace: {pdb} {chain_id} {sites}")
                    intervals.add((sites[0], sites[-1], chain_id, kind, subtype))

    # PDB sheets can list one physical strand twice, including a shorter registration.
    elements = []
    for start, end, chain, kind, subtype in sorted(intervals):
        if any(c == chain and k == kind and a <= start and end <= b and (a,b) != (start,end)
               for a, b, c, k, _ in intervals):
            continue
        elements.append((start, end, kind, chain, subtype))

    counts = Counter()
    chain_counts = Counter()
    result = []
    for start, end, kind, chain, subtype in elements:
        counts[kind] += 1
        chain_counts[chain, kind] += 1
        n = counts[kind]
        name = f"Helix {n}" if kind == "helix" else f"Beta strand {n}"
        term = f"{subtype} {kind}"
        description = (f"Residues {start}–{end} form a {term} in chain {chain} of {pdb}."
                       if subtype != "alpha" else
                       f"Residues {start}–{end} form an alpha helix in chain {chain} of {pdb}.")
        keywords = [f"{kind} {n}", f"{ORDINALS[n-1]} {kind}", term]
        if kind == "strand":
            keywords.append(f"{ORDINALS[n-1]} beta strand")
        if pdb == "1GFL" and kind == "strand":
            description += " It is one of the eleven strands in the GFP barrel wall."
            keywords.extend([f"barrel strand {n}", f"{ORDINALS[n-1]} barrel strand"])
        if subtype == "3₁₀":
            keywords.extend(["3-10 helix", "three ten helix"])
        if pdb == "1MSO":
            chain_n = chain_counts[chain, kind]
            keywords.extend([f"{chain}-chain {kind} {chain_n}", f"{ORDINALS[chain_n-1]} {chain}-chain {kind}"])
        result.append(feature(f"pdb-{pdb.lower()}-{chain.lower()}-{kind}-{start}-{end}",
                              name, description, [span(start, end)],
                              f"https://www.rcsb.org/structure/{pdb}", keywords))

    # Keep novel experimental annotations, including turns and sequence-only
    # precursor geometry. Boundary differences between models do not create new
    # helices or strands in the displayed model's numbered series.
    kinds = {"Helix": "helix", "Beta strand": "strand", "Turn": "turn"}
    annotations = sorted((f for f in record["features"] if f["type"] in kinds), key=bounds)
    turn_count = 0
    for annotation in annotations:
        start, end = bounds(annotation)
        kind = kinds[annotation["type"]]
        if any(k == kind and a <= end and start <= b for a, b, k, _, _ in elements):
            continue
        evidence, = {e["id"] for e in annotation["evidences"]
                     if e["source"] == "PDB" and e["evidenceCode"] == "ECO:0007829"}
        term = {"helix": "helix", "strand": "beta strand", "turn": "backbone turn"}[kind]
        description = f"UniProt maps residues {start}–{end} to a {term} in the experimental structure {evidence}."
        for a, b, local_kind, _, subtype in elements:
            if a <= start and end <= b:
                local_term = "an alpha helix" if subtype == "alpha" else f"a {subtype} {local_kind}"
                description += f" In {pdb} these residues fall within {local_term}."
                break
        # Only the displayed structure supplies plain helix/strand ordinals.
        # A feature from another model is identified by that model and its range.
        name = f"{evidence} {term} at {start}–{end}"
        keywords = [f"{term} in {evidence}", f"{term} at {start}"]
        if kind == "turn":
            turn_count += 1
            name = f"Turn {turn_count}"
            keywords = [f"turn {turn_count}", f"{ORDINALS[turn_count-1]} turn", term]
        result.append(feature(f"uniprot-{record['primaryAccession'].lower()}-{kind}-{start}-{end}",
                              name, description,
                              [span(start, end)], uniprot_url(record["primaryAccession"], "structure"),
                              keywords))
    return result


def residue(sequence, position):
    return f"{AA[sequence[position-1]]}{position}"


def site_keywords(sequence, position):
    code = sequence[position-1]
    return [residue(sequence, position), f"{code}{position}", f"{AA_NAMES[code]} {position}"]


def names(items):
    if len(items) < 3:
        return " and ".join(items)
    return ", ".join(items[:-1]) + ", and " + items[-1]


def metal_features(record, structure, lines):
    """Match deposited coordinating atoms to reviewed sites using author identifiers."""
    seq, pdb = record["sequence"]["value"], structure["pdb"]
    rows = {(c["id"], author_key(row)): row[0] for c in structure["chains"]
            for segment in c["segments"] for row in segment}
    links = defaultdict(list)
    for line in lines:
        if not line.startswith("LINK  ") or (line[59:65].strip(), line[66:72].strip()) != ("1555", "1555"):
            continue
        site = rows.get((line[21], structures.auth_key(line[22:26], line[26])))
        metal = {"CA": "calcium", "ZN": "zinc"}.get(line[47:50].strip())
        if site is not None and metal is not None:
            assert structures.AMINO[line[17:20].strip()] == seq[site-1]
            ion = (line[51], structures.auth_key(line[52:56], line[56]))
            links[site].append((metal, ion, line[12:16].strip(), float(line[73:78])))

    reviewed = {}
    groups = defaultdict(list)
    for f in record["features"]:
        if f["type"] == "Binding site" and f["ligand"]["name"] in {"Ca(2+)", "Zn(2+)"}:
            a, b = bounds(f)
            assert a == b
            reviewed[a] = f["ligand"]
    # 1MSO additionally contains a deposited zinc contact in the insulin B chain.
    if pdb == "1MSO":
        assert set(links) == {34} and not reviewed
    elif set(links) != set(reviewed):
        raise ValueError(f"{pdb}: deposited and reviewed metal ligands disagree")

    result = []
    for site, contacts in sorted(links.items()):
        metal, ion, _, _ = contacts[0]
        assert all((m, i) == (metal, ion) for m, i, _, _ in contacts)
        n = reviewed[site].get("label") if site in reviewed else None
        atom_names = [atom for _, _, atom, _ in contacts]
        distances = names([f"{distance:.2f}" for _, _, _, distance in contacts])
        if n:
            assert reviewed[site]["name"] == "Ca(2+)" and metal == "calcium"
            groups[int(n)].append((site, ion))
        elif site in reviewed:
            assert reviewed[site]["name"] == "Zn(2+)" and metal == "zinc"
        if atom_names == ["O"]:
            donor = "its backbone carbonyl oxygen"
        elif len(atom_names) == 2:
            assert set(atom_names) == {"OE1", "OE2"}
            donor = "both side-chain oxygens (OE1 and OE2)"
        elif atom_names[0].startswith("O"):
            donor = f"a side-chain oxygen ({atom_names[0]})"
        else:
            assert atom_names[0] in {"NE2", "ND1"} and seq[site-1] == "H"
            donor = f"a histidine ring nitrogen ({atom_names[0]})"
        target = f"calcium ion {n}" if n else "zinc"
        site_name = residue(seq, site)
        subject = f"{site_name} (B10 in mature insulin)" if pdb == "1MSO" else site_name
        description = f"In {pdb}, {subject} coordinates {target} through {donor}."
        if len(contacts) == 1:
            description += f" The atom is {distances} Å from the ion."
        else:
            description += f" The two oxygen atoms lie {distances} Å from the ion."
        result.append(feature(f"pdb-{pdb.lower()}-{metal}-{site}", f"{site_name} {metal} ligand",
                              description, [span(site, site)], f"https://www.rcsb.org/structure/{pdb}",
                              [*site_keywords(seq, site), f"{metal} coordination", f"{metal} binding",
                               donor, *([f"EF-hand {n}"] if n else []), *(["His B10"] if pdb == "1MSO" else [])]))
    if groups:
        ions = {n: {ion for _, ion in sites} for n, sites in groups.items()}
        assert set(ions) == {1, 2, 3, 4}
        assert all(len(centers) == 1 for centers in ions.values()) and len(set.union(*ions.values())) == 4
        acc = record["primaryAccession"]
        for n, contacts in sorted(groups.items()):
            sites = sorted(site for site, _ in contacts)
            ligands = names([residue(seq, p) for p in sites])
            result.append(feature(f"uniprot-{acc.lower()}-calcium-{n}-ligands", f"Calcium {n} ligands",
                                  f"{ligands} supply the protein ligands for the {ORDINALS[n-1]} calcium "
                                  f"ion. These five positions belong to EF-hand {n}.",
                                  [span(p, p) for p in sites], uniprot_url(acc, "function"),
                                  [f"{ORDINALS[n-1]} calcium ligands", f"calcium {n} coordination",
                                   f"EF-hand {n} donors"]))
    return result


def chromophore_contacts(record, structure, lines):
    """Closest side-chain heavy atom within 4.0 Å of the deposited GFP chromophore."""
    seq = record["sequence"]["value"]
    ring, = (d for d in structure["details"] if d["kind"] == "chromophore")
    sites = structures.canonical_map("1GFL", "P42212", "A", seq)
    atoms = structures.read_pdb(lines)[0]
    side = {p: atoms["A", key, name] for key, (p, name) in sites.items()}
    probes = {}
    for label, *_ in ring["atoms"]:
        pos, atom = label.split(".")
        probes[(int(pos), atom)] = side[int(pos)][atom]["point"]
    result = []
    for site, group in sorted(side.items()):
        if site in ring["residues"]:
            continue
        pairs = ((math.dist(a["point"], xyz), atom, p, target) for atom, a in group.items()
                 if atom not in {"C", "O", "N", "CA", "OXT"} and a["element"] not in {"H", "D"}
                 for (p, target), xyz in probes.items())
        nearest = min(pairs, default=None)
        if nearest is None or nearest[0] > 4.0:
            continue
        distance, atom, pos, target = nearest
        site_name = residue(seq, site)
        target_name = {"OH": "phenolic oxygen (OH)", "O": "carbonyl oxygen (O)"}.get(target, f"ring carbon {target}")
        result.append(feature(f"pdb-1gfl-a-chromophore-contact-{site}", f"{site_name} chromophore contact",
                              f"{site_name} faces the chromophore in 1GFL. Its side-chain atom {atom} "
                              f"lies {distance:.2f} Å from the {target_name} of {residue(seq, pos)}.",
                              [span(site, site)], "https://www.rcsb.org/structure/1GFL",
                              [*site_keywords(seq, site), "chromophore pocket", "chromophore neighbor"]))
    return result


def reviewed_features(record, structure):
    acc = record["primaryAccession"]
    seq = record["sequence"]["value"]
    annotations = record["features"]
    rows = {row[0]: (chain["id"], row[1]) for chain in structure["chains"]
            for seg in chain["segments"] for row in seg}
    bridges = {tuple(d["residues"]) for d in structure["details"] if d["kind"] == "disulfide"}
    result = []

    def add(key, label, description, spans, keywords, section="ptm_processing"):
        result.append(feature(f"uniprot-{acc.lower()}-{key}", label, description,
                              spans, uniprot_url(acc, section), keywords))

    # Only these reviewed feature types can supply copy. Whole-sequence identity
    # and protein-partner binding regions have no small, localized site to add.
    for item in annotations:
        kind = item["type"]
        if kind not in {"Initiator methionine", "Signal", "Propeptide", "Peptide", "Chain",
                        "Domain", "Repeat", "Modified residue", "Cross-link", "Disulfide bond",
                        "Active site", "Binding site"}:
            continue
        a, b = bounds(item)
        site = residue(seq, a)
        place = [span(a, b)]
        desc = item["description"]
        words = site_keywords(seq, a)
        similar = any(e["evidenceCode"] == "ECO:0000250" for e in item.get("evidences", []))

        if kind == "Initiator methionine":
            assert a == b == 1 and seq[0] == "M" and desc == "Removed"
            add("initiator-met-1", "Initiator methionine removal",
                f"The starting methionine is removed. {residue(seq, 2)} becomes the first "
                "residue of the mature chain.", place, [*words, "initiator methionine", "Met removal"])
        elif kind == "Chain" and a > 1:
            add(f"mature-chain-{a}-{b}", f"Mature {desc.lower()} chain",
                f"The mature chain runs from {site} to {residue(seq, b)} after the starting "
                "methionine is removed.", place, ["mature chain", "processed chain"])
        elif kind == "Signal":
            add(f"signal-peptide-{a}-{b}", "Preproinsulin signal peptide",
                f"Residues {a}–{b} direct the insulin precursor into the secretory pathway. "
                f"The signal peptide ends at {residue(seq, b)}, just before the B chain.",
                place, ["signal sequence", "leader peptide", "signal peptide cleavage"])
        elif kind == "Propeptide":
            assert desc == "C peptide"
            add(f"c-peptide-{a}-{b}", "Insulin C-peptide",
                f"The connecting peptide spans {site} to {residue(seq, b)}. It is released "
                "when proinsulin is processed into mature insulin.", place,
                ["C peptide", "connecting peptide", "propeptide"])
        elif kind == "Peptide":
            chain = {"Insulin A chain": "A", "Insulin B chain": "B"}[desc]
            add(f"mature-{chain.lower()}-{a}-{b}", f"Mature insulin {chain} chain",
                f"{site} and {residue(seq, b)} are the ends of insulin’s {b-a+1}-residue "
                f"{chain} chain. They are {chain}1 and {chain}{b-a+1} in mature-chain numbering.",
                place, [f"{chain} chain", f"mature {chain} peptide"])
        elif kind in {"Domain", "Repeat"}:
            if desc.startswith("EF-hand "):
                n = int(desc.split()[-1])
                ordinal = ORDINALS[n-1]
                lobe = "N-terminal" if n <= 2 else "C-terminal"
                add(f"ef-hand-{n}", desc, f"Residues {a}–{b} form the {ordinal} EF-hand in "
                    f"calmodulin’s {lobe} lobe. This repeat contains the loop that binds "
                    f"calcium ion {n}.", place, [f"{ordinal} EF-hand", f"EF-hand repeat {n}",
                    f"EF hand {('I','II','III','IV')[n-1]}", "helix-loop-helix"], "family_and_domains")
            else:
                assert desc == "Alpha-carbonic anhydrase"
                add(f"domain-{a}-{b}", "Alpha-carbonic anhydrase domain",
                    f"Residues {a}–{b} make up the alpha-carbonic anhydrase domain. "
                    "Its folded chain brings together the three histidines that bind zinc.",
                    place, ["alpha carbonic anhydrase domain", "catalytic domain"], "family_and_domains")
        elif kind == "Disulfide bond":
            assert seq[a-1] == seq[b-1] == "C" and (a, b) in bridges
            chain_a, auth_a = rows[a]
            chain_b, auth_b = rows[b]
            mature_pair = f"{chain_a}{auth_a}–{chain_b}{auth_b}"
            location = (f"within the {chain_a} chain" if chain_a == chain_b
                        else f"between the {chain_a} and {chain_b} chains")
            add(f"disulfide-{a}-{b}", f"Cys{a}–Cys{b} disulfide",
                f"The sulfur atoms of Cys{a} and Cys{b} form a disulfide bond {location}. "
                f"In mature insulin the pair is {mature_pair}.", [span(a, a), span(b, b)],
                [*words, *site_keywords(seq, b), mature_pair, "disulfide bridge",
                 "intrachain disulfide" if chain_a == chain_b else "interchain disulfide"])
        elif kind == "Cross-link":
            if desc == "5-imidazolinone (Ser-Gly)":
                assert seq[a-1:b] == "SYG"
                add(f"chromophore-link-{a}-{b}", "Ser65–Gly67 chromophore cross-link",
                    f"The backbone C atom of {site} bonds to the backbone N atom of {residue(seq, b)}. "
                    "This link closes the five-membered ring of the GFP chromophore.",
                    [span(a, a), span(b, b)], [*words, *site_keywords(seq, b), "ring closure",
                    "imidazolinone", "chromophore cyclization", "backbone cross-link"])
            else:
                partners = {"Glycyl lysine isopeptide (Lys-Gly) (interchain with G-Cter in SUMO2); alternate":
                            ("SUMO2", "SUMOylation"),
                            "Glycyl lysine isopeptide (Lys-Gly) (interchain with G-Cter in ubiquitin); alternate":
                            ("ubiquitin", "ubiquitination")}
                partner, chemistry = partners[desc]
                assert a == b and seq[a-1] == "K"
                evidence = " by similarity to a related protein" if similar else ""
                add(f"{slug(chemistry)}-{a}", f"{site} {chemistry}",
                    f"UniProt annotates {site} as an attachment site for {partner}{evidence}. "
                    f"The side chain can form an isopeptide bond with the terminal glycine of {partner}.",
                    place, [*words, partner, chemistry, "isopeptide cross-link"])
        elif kind == "Modified residue":
            assert a == b
            chemistry = desc.split(";")[0]
            if chemistry == "(Z)-2,3-didehydrotyrosine":
                label = "chromophore oxidation"
                detail = f"Oxidation converts {site} to didehydrotyrosine as the GFP chromophore matures."
            elif chemistry.startswith("Phospho"):
                label = "phosphorylation"
                if similar:
                    enzyme = " by CaMK4" if "by CaMK4" in desc else ""
                    detail = f"UniProt annotates phosphorylation of {site}{enzyme} by similarity to a related protein."
                else:
                    detail = f"UniProt reports a phosphate group on the side chain of {site}."
            elif chemistry.startswith("N-acetyl"):
                label = "N-terminal acetylation"
                detail = f"An acetyl group caps the amino end of {site}, the first residue of the mature chain."
            elif chemistry == "N6-acetyllysine":
                label = "side-chain acetylation"
                detail = f"UniProt records an acetyl group on the side-chain nitrogen of {site}."
            elif chemistry in {"N6,N6,N6-trimethyllysine", "N6-methyllysine"}:
                label = "trimethylation" if "trimethyl" in chemistry else "monomethylation"
                groups = "three methyl groups" if "trimethyl" in chemistry else "one methyl group"
                detail = f"UniProt reports a form of calmodulin with {groups} on the side-chain nitrogen of {site}."
            else:
                raise ValueError(f"Unrecognized modification: {desc}")
            add(f"{slug(label)}-{a}", f"{site} {label}", detail, place, [*words, chemistry, label])
        elif kind == "Active site":
            assert desc == "Proton donor/acceptor"
            add(f"proton-shuttle-{a}", f"{site} proton shuttle", f"{site} can accept and donate "
                "a proton during the reaction catalyzed by carbonic anhydrase.", place,
                [*words, "proton donor", "proton acceptor", "proton shuttle"], "function")
        elif kind == "Binding site":
            ligand = item["ligand"]
            if ligand["name"] == "substrate":
                add(f"substrate-{a}-{b}", "Substrate-binding threonines",
                    f"{site} and {residue(seq, b)} are the two adjacent threonines that "
                    "UniProt identifies at the substrate-binding site.", place,
                    [*words, *site_keywords(seq, b), "substrate binding"], "function")
    if acc == "P00918":
        sites = [f for f in annotations if f["type"] == "Site"]
        relay = [bounds(f)[0] for f in sites if "proton-transfer properties of H-64" in f["description"]]
        binding = [bounds(f)[0] for f in sites if "including histamine and L-histidine" in f["description"]]
        assert relay and binding and all(a == b for a, b in map(bounds, sites))
        for f in sites:
            p, _ = bounds(f)
            site = residue(seq, p)
            if p in relay and p in binding:
                label = f"{site} proton transfer and activator binding"
                detail = (f"{site} helps tune proton transfer by His64 and takes part in binding "
                          "small activators including histamine and L-histidine.")
            elif p in relay:
                label = f"{site} proton-transfer site"
                detail = f"{site} helps tune proton transfer by His64, the enzyme’s proton shuttle."
            else:
                assert p in binding
                label = f"{site} activator-binding site"
                detail = f"{site} takes part in the binding of activators including histamine and L-histidine."
            words = site_keywords(seq, p)
            if p in relay:
                words.append("His64 proton transfer")
            if p in binding:
                words.extend(["histamine binding", "L-histidine binding"])
            add(f"site-{p}", label, detail, [span(p, p)], words, "function")
        add("proton-transfer-network", "Sites supporting the His64 proton shuttle",
            f"{names([residue(seq, p) for p in relay])} help tune proton transfer by His64.",
            [span(p, p) for p in relay], ["proton transfer network", "proton relay neighbors"], "function")
        add("activator-binding", "Histamine and L-histidine binding",
            f"{names([residue(seq, p) for p in binding])} take part in binding small activators "
            "including histamine and L-histidine.", [span(p, p) for p in binding],
            ["histamine binding", "L-histidine binding", "activator binding"], "function")
    if acc == "P01308":
        products = sorted((bounds(f), f["description"]) for f in annotations if f["type"] in {"Peptide", "Propeptide"})
        assert [label for _, label in products] == ["Insulin B chain", "C peptide", "Insulin A chain"]
        for ((_, left), label1), ((right, _), label2) in zip(products, products[1:]):
            a, b = left + 1, right - 1
            assert b == a+1 and seq[a-1:b] in {"RR", "KR"}
            pair = f"{residue(seq, a)} and {residue(seq, b)}"
            before, after = (label.replace("Insulin ", "").replace("C peptide", "C-peptide") for label in (label1, label2))
            add(f"processing-{a}-{b}", f"{before}/{after} processing site",
                f"{pair} lie between the {before} and the {after} in proinsulin. These two basic "
                "residues are removed during processing.", [span(a, b)],
                ["dibasic cleavage site", "processing junction", f"{AA[seq[a-1]]}-{AA[seq[b-1]]}"])
    return result


def check_spans(features, structure, length):
    segments = [{row[0] for row in segment} for chain in structure["chains"] for segment in chain["segments"]]
    observed = set.union(*segments)
    ids = set()
    for f in features:
        fid = f["id"]
        if fid in ids or not re.fullmatch(r"(uniprot|pdb)-[a-z0-9-]+", fid):
            raise ValueError(f"Invalid or duplicate region ID: {fid}")
        ids.add(fid)
        sites = set()
        for interval in f["spans"]:
            a, b = interval["start"], interval["end"]
            positions = set(range(a, b+1))
            if not 1 <= a <= b <= length or sites & positions:
                raise ValueError(f"Invalid canonical span for {fid}: {a}–{b}")
            if sum(bool(s & positions) for s in segments) > 1:
                raise ValueError(f"{fid} spans a gap in {structure['pdb']}")
            sites.update(positions)
        if not sites:
            raise ValueError(f"Empty feature: {fid}")
        if sites <= observed:
            continue
        if fid.startswith("pdb-"):
            raise ValueError(f"Unobserved PDB coordinates for {fid}")
        # A reviewed sequence annotation keeps its original boundaries, including
        # removed peptides and unresolved termini. Only the overlapping atoms exist.
        seen = sorted(sites & observed)
        pdb = structure["pdb"]
        if not seen:
            f["description"] += f" This site has no coordinates in {pdb}."
        else:
            runs = []
            for pos in seen:
                if runs and runs[-1][1] == pos-1:
                    runs[-1][1] = pos
                else:
                    runs.append([pos, pos])
            visible = names([str(a) if a == b else f"{a}–{b}" for a, b in runs])
            f["description"] += f" The {pdb} trace covers {visible} within this region."


def build_index():
    pins = json.loads(structures.LOCK.read_text())
    index = {}
    for accession, (pdb, chains) in ENTRIES.items():
        for name in (f"{accession}.json", f"{pdb}.pdb", f"{pdb}.sifts.json", f"{pdb}.residues.json"):
            if structures.digest((ROOT / "sources" / name).read_bytes()) != pins[name]["sha256"]:
                raise ValueError(f"{name} differs from its pinned digest")
        record = json.loads((ROOT / "sources" / f"{accession}.json").read_text())
        if record["primaryAccession"] != accession or record["entryType"] != "UniProtKB reviewed (Swiss-Prot)":
            raise ValueError(f"Expected reviewed canonical entry {accession}")
        structure = structures.build_structure(accession, pdb, chains, record)
        asset = structures.PUBLIC / f"{pdb.lower()}.json"
        if asset.read_text() != structures.serialize(structure):
            raise ValueError(f"{asset.name} differs from the PDB and SIFTS rebuild")
        lines = (ROOT / "sources" / f"{pdb}.pdb").read_text().splitlines()
        features = geometry(record, structure, lines) + reviewed_features(record, structure)
        features.extend(metal_features(record, structure, lines))
        if accession == "P42212":
            features.extend(chromophore_contacts(record, structure, lines))
        check_spans(features, structure, record["sequence"]["length"])
        index[accession] = sorted(features, key=lambda f: (f["spans"][0]["start"], f["id"]))
    return index


def serialize(index):
    # Keep one fact per line so a source change has a readable, local diff.
    proteins = []
    for accession, features in index.items():
        entries = ",\n".join("    " + structures.serialize(f).strip() for f in features)
        proteins.append(f'  "{accession}": [\n{entries}\n  ]')
    return "{\n" + ",\n".join(proteins) + "\n}\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="compare the index to the pinned sources")
    args = parser.parse_args()
    index = build_index()
    data = serialize(index)
    if args.check:
        if not OUTPUT.is_file() or OUTPUT.read_text() != data:
            raise SystemExit("Region index differs from the source rebuild")
    elif not OUTPUT.is_file() or OUTPUT.read_text() != data:
        # A concurrent web build will always see one complete JSON document.
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=OUTPUT.parent, delete=False) as temporary:
            temp_path = Path(temporary.name)
            try:
                temporary.write(data)
                temporary.flush()
                temp_path.chmod(0o644)
                temp_path.replace(OUTPUT)
            finally:
                temp_path.unlink(missing_ok=True)
    print(", ".join(f"{accession} {len(features)}" for accession, features in index.items()))


if __name__ == "__main__":
    main()
