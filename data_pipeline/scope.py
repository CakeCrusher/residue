"""Positive eligibility rules for ordinary food, photosynthesis and cell biology."""

import re


# Exact NCBI taxon IDs, including the S288C laboratory strain of baking yeast.
COHORTS = {
    "arabidopsis": (3702,),
    "yeast": (559292,),
    "food-grains": (4530, 39947, 39946, 4577, 4565, 4513, 4555, 4498),
    "food-plants": (3562, 3888, 3847, 3885, 4081, 4113, 3659, 3661, 3712,
                    3708, 3750, 29760, 4236, 4039, 161934, 4232),
    "algae": (3055, 3077),
}
PLANTS_YEAST = frozenset(t for group in COHORTS.values() for t in group)
CONTROL_FAMILIES = {"P42212": (6100, "green fluorescent protein"),
                    "P00918": (9606, "carbonic anhydrase"),
                    "P01308": (9606, "insulin")}
MAMMAL = {"P60709": "actins", "P68133": "actins", "P02452": "fibrillar collagen",
          "P02461": "fibrillar collagen",
          "P02511": "alpha-crystallins", "P69905": "globins", "P68871": "globins",
          "P02144": "globins"}

# Recommended full names are matched from the beginning. Clustering keys join
# homologous series across species, isoforms and organelles conservatively.
FAMILIES = [
    (r"(?:Ribulose (?:bisphosphate|biphosphate) carboxylase|Ribulose-1,5-bisphosphate carboxylase)(?:/oxygenase)? large (?:chain|subunit)", "RuBisCO large subunit"),
    (r"(?:Ribulose (?:bisphosphate|biphosphate) carboxylase|Ribulose-1,5-bisphosphate carboxylase)(?:/oxygenase)? small (?:chain|subunit)", "RuBisCO small subunit"),
    (r"(?:Chlorophyll [Aa]-[Bb] binding protein|Light-harvesting (?:chlorophyll|complex))", "light-harvesting chlorophyll proteins"),
    (r"(?:Photosystem I|Photosystem II|Oxygen-evolving enhancer protein|Cytochrome b6(?:-f)? complex)\b", None),
    (r"(?:ATP synthase|ATPase) subunit ", None),
    (r"(?:Large|Small) ribosomal subunit protein (?:u|b|e|m|c)?[LS]\d+", None),
    (r"(?:(?:Chloroplast|Mitochondrial) )?(?:(?:30|40|50|60)S )?(?:Acidic )?ribosomal protein (?:u|b|e)?[LS]\d+", None),
    (r"(?:Alpha|Beta|Gamma)?[ -]?tubulin\b|Tubulin [abg](?:lpha|eta|amma)", "tubulins"),
    (r"Actin(?:[ -]\d+|,|$)", "actins"),
    (r"Histone H(?:1|2A|2B|3|4)\b", None),
    (r"(?:Calmodulin(?:[ -]\d+)?|Ferredoxin(?:[ -]\d+)?)\b", None),
    (r"(?:Plastocyanin|Cytochrome f|Cytochrome b6|Phosphoribulokinase|Sedoheptulose-1,7-bisphosphatase)\b", None),
    (r"(?:Fructose(?:-1,6)?-bisphosphatase|Fructose(?:-1,6)?-bisphosphate aldolase|Triosephosphate isomerase|Glyceraldehyde-3-phosphate dehydrogenase|Phosphoglycerate kinase|Enolase|Pyruvate kinase)\b", None),
    (r"(?:Malate dehydrogenase|Citrate synthase|Aconitate hydratase|Isocitrate dehydrogenase|Succinate dehydrogenase|Fumarate hydratase)\b", None),
    (r"(?:Alpha-amylase|Beta-amylase|Starch synthase|Granule-bound starch synthase|Sucrose synthase|Sucrose-phosphate synthase|Phosphoglucomutase|Glucose-6-phosphate isomerase|Hexokinase)\b", None),
    (r"(?:Phosphoglycerate mutase|Ribose-5-phosphate isomerase|Ribulose-phosphate 3-epimerase|Transketolase|Transaldolase|Acetolactate synthase|Glutamine synthetase|Carbonic anhydrase)\b", None),
    (r"(?:Glutelin|Glycinin|Phaseolin|Vicilin|Legumin)\b", None),
]
FAMILIES = [(re.compile(p, re.I), group) for p, group in FAMILIES]
UNSUITABLE = re.compile(
    r"\b(?:toxi(?:ns?|city)|cytotoxi\w*|insecticid\w*|venom|virulen\w*|pathogen\w*|antibiotic|antimicrobial|"
    r"antifungal|antibacterial|resistan\w*|allergenic|allergen\w*|defensin|"
    r"viral|virus|antiviral|immun\w*|inhibitor|pseudogene)\b", re.I)
EXCLUDED_FUNCTION = re.compile(r"\b(?:toxins?|toxic|cytotoxi\w*|venom|insecticid\w*|"
                               r"virulen\w*|pathogen\w*|antibiotic resistance|antimicrob\w*|"
                               r"antifungal|antibacterial|immune|immunity|viral|viruses|virus)\b", re.I)

PROLOC_LABELS = {
    "IPR020878": "RuBisCO large-subunit active-site signature",
    "IPR017443": "ferredoxin-like N-terminal domain of the RuBisCO large subunit",
    "IPR001236": "N-terminal domain of lactate/malate dehydrogenase",
    "IPR022383": "C-terminal domain of lactate/malate dehydrogenase",
    "IPR001252": "malate dehydrogenase active-site signature",
    "IPR001345": "phosphoglycerate mutase active-site signature",
    "IPR015911": "phosphoglycerate kinase conserved signature",
    "IPR020861": "triosephosphate isomerase active-site signature",
    "IPR029768": "class I fructose-bisphosphate aldolase active-site signature",
    "IPR003008": "tubulin/FtsZ GTPase domain",
    "IPR018316": "tubulin/FtsZ two-layer sandwich domain",
    "IPR017975": "conserved tubulin signature",
    "IPR013838": "beta-tubulin autoregulation signature",
    "IPR004001": "conserved actin signature",
    "IPR007125": "core histone H2A/H2B/H3 domain",
    "IPR001041": "ferredoxin-type iron–sulfur-binding domain",
    "IPR006058": "2Fe–2S ferredoxin iron–sulfur-binding signature",
    "IPR019818": "isocitrate/isopropylmalate dehydrogenase conserved signature",
}


def family_for(accession, taxon, name, keywords):
    if accession in CONTROL_FAMILIES:
        organism, group = CONTROL_FAMILIES[accession]
        return group if taxon == organism else None
    if accession in MAMMAL:
        return MAMMAL[accession] if taxon == 9606 and not UNSUITABLE.search(name) else None
    if taxon not in PLANTS_YEAST or UNSUITABLE.search(name + " " + " ".join(keywords)):
        return None
    if re.match(r"(?:Calmodulin|Ferredoxin|Actin|Tubulin)[ -](?:like|binding|related|dependent|interacting)", name, re.I):
        return None
    if name.startswith("Calmodulin ") and not re.match(r"Calmodulin \d+\b", name, re.I):
        return None
    for pattern, group in FAMILIES:
        match = pattern.match(name)
        if match:
            if group:
                return group
            if match.group().lower() in {"photosystem i", "photosystem ii", "atp synthase subunit",
                                         "atp synthase subunit ", "atpase subunit "}:
                # Keep subunit names, dropping targeting suffixes and copy numbers.
                unit = re.split(r",| protein | isoform | chloroplast| mitochondrial", name, 1, flags=re.I)[0]
                return re.sub(r"[- ]\d+$", "", unit).casefold()
            return re.sub(r"[- ]\d+$", "", match.group().strip()).casefold()
    return None
