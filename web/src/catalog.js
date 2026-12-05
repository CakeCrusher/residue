// Generated from structures/catalog.data.json and pinned experimental records by structures/build.py.
const base = import.meta.env?.BASE_URL ?? '/';

export const proteins = [
  {
    "name": "Green fluorescent protein",
    "commonName": "GFP",
    "shortDescription": "An eleven-stranded barrel shelters the light-emitting chromophore of the crystal jelly.",
    "color": "#a4ec86",
    "structureNote": "1GFL chain A contains the native Ser65–Tyr66–Gly67 chromophore. Position 80 is Arg in this crystal and Gln in the canonical sequence. The mapped trace covers residues 2–230.",
    "features": [
      {
        "id": "chromophore",
        "label": "Chromophore",
        "description": "Ser65, Tyr66 and Gly67 form the light-emitting ring at the heart of the barrel.",
        "questions": [
          "Where does GFP’s green light come from?",
          "Which residues form the chromophore?"
        ],
        "spans": [
          {
            "start": 65,
            "end": 67
          }
        ],
        "sourceUrl": "https://www.uniprot.org/uniprotkb/P42212/entry#ptm_processing"
      },
      {
        "id": "barrel-strand",
        "label": "Barrel strand",
        "description": "Val11 to Val22 form one strand in the β-barrel wall. Its arrow follows the backbone from the amino end toward the carboxyl end.",
        "questions": [
          "Show me a strand of the fluorescent barrel.",
          "Which region forms the first long beta strand?"
        ],
        "spans": [
          {
            "start": 11,
            "end": 22
          }
        ],
        "sourceUrl": "https://www.rcsb.org/structure/1GFL"
      },
      {
        "id": "barrel-seam",
        "label": "Barrel seam",
        "description": "These two stretches sit beside each other where the barrel closes, although they lie far apart in the sequence.",
        "questions": [
          "Where do distant parts of the sequence meet in the barrel wall?",
          "Show me the barrel seam."
        ],
        "spans": [
          {
            "start": 41,
            "end": 48
          },
          {
            "start": 217,
            "end": 227
          }
        ],
        "sourceUrl": "https://www.rcsb.org/structure/1GFL"
      },
      {
        "id": "barrel-wall",
        "label": "Entire barrel wall",
        "description": "Eleven β-strands wrap around the chromophore. Each highlighted interval forms one strand of the wall.",
        "questions": [
          "Which parts build the whole beta barrel?",
          "Show all eleven strands surrounding the chromophore."
        ],
        "spans": [
          {
            "start": 11,
            "end": 22
          },
          {
            "start": 25,
            "end": 36
          },
          {
            "start": 41,
            "end": 48
          },
          {
            "start": 92,
            "end": 100
          },
          {
            "start": 105,
            "end": 115
          },
          {
            "start": 118,
            "end": 128
          },
          {
            "start": 148,
            "end": 155
          },
          {
            "start": 160,
            "end": 170
          },
          {
            "start": 176,
            "end": 187
          },
          {
            "start": 199,
            "end": 208
          },
          {
            "start": 217,
            "end": 227
          }
        ],
        "sourceUrl": "https://www.rcsb.org/structure/1GFL"
      }
    ],
    "id": "P42212",
    "species": "Aequorea victoria",
    "pdb": "1GFL",
    "sequence": "MSKGEELFTGVVPILVELDGDVNGHKFSVSGEGEGDATYGKLTLKFICTTGKLPVPWPTLVTTFSYGVQCFSRYPDHMKQHDFFKSAMPEGYVQERTIFFKDDGNYKTRAEVKFEGDTLVNRIELKGIDFKEDGNILGHKLEYNYNSHNVYIMADKQKNGIKVNFKIRHNIEDGSVQLADHYQQNTPIGDGPVLLPDNHYLSTQSALSKDPNEKRDHMVLLEFVTAAGITHGMDELYK",
    "observedSpans": [
      {
        "start": 2,
        "end": 230
      }
    ],
    "resolution": 1.9,
    "structureUrl": "structures/1gfl.json"
  },
  {
    "name": "Carbonic anhydrase II",
    "commonName": "CA II",
    "shortDescription": "This human enzyme uses a single zinc ion to help carbon dioxide and water interconvert with bicarbonate and a proton.",
    "color": "#72d6de",
    "structureNote": "The native zinc-containing enzyme is shown as chain A of 2CBA. Its deposited residue numbering skips a position within the chain. All site labels follow UniProt.",
    "features": [
      {
        "id": "zinc-site",
        "label": "Zinc-binding site",
        "description": "His94, His96 and His119 hold the catalytic zinc ion. Folding brings the three histidine side chains together.",
        "questions": [
          "Which residues bind the zinc ion?",
          "Show me the metal-binding site."
        ],
        "spans": [
          {
            "start": 94,
            "end": 94
          },
          {
            "start": 96,
            "end": 96
          },
          {
            "start": 119,
            "end": 119
          }
        ],
        "sourceUrl": "https://www.uniprot.org/uniprotkb/P00918/entry#function"
      },
      {
        "id": "proton-shuttle",
        "label": "Proton shuttle",
        "description": "His64 helps transfer a proton between the enzyme’s active site and the surrounding solution.",
        "questions": [
          "Which residue shuttles protons?",
          "Where is histidine 64?"
        ],
        "spans": [
          {
            "start": 64,
            "end": 64
          }
        ],
        "sourceUrl": "https://www.uniprot.org/uniprotkb/P00918/entry#function"
      },
      {
        "id": "substrate-site",
        "label": "Substrate-binding site",
        "description": "The threonines at positions 198 and 199 form part of the substrate-binding site beside the catalytic zinc.",
        "questions": [
          "Which residues belong to the substrate-binding site?",
          "Show the substrate-binding threonines."
        ],
        "spans": [
          {
            "start": 198,
            "end": 199
          }
        ],
        "sourceUrl": "https://www.uniprot.org/uniprotkb/P00918/entry#function"
      }
    ],
    "id": "P00918",
    "species": "Homo sapiens",
    "pdb": "2CBA",
    "sequence": "MSHHWGYGKHNGPEHWHKDFPIAKGERQSPVDIDTHTAKYDPSLKPLSVSYDQATSLRILNNGHAFNVEFDDSQDKAVLKGGPLDGTYRLIQFHFHWGSLDGQGSEHTVDKKKYAAELHLVHWNTKYGDFGKAVQQPDGLAVLGIFLKVGSAKPGLQKVVDVLDSIKTKGKSADFTNFDPRGLLPESLDYWTYPGSLTTPPLLECVTWIVLKEPISVSSEQVLKFRKLNFNGEGEPEELMVDNWRPAQPLKNRQIKASFK",
    "observedSpans": [
      {
        "start": 3,
        "end": 260
      }
    ],
    "resolution": 1.54,
    "structureUrl": "structures/2cba.json"
  },
  {
    "name": "Insulin",
    "commonName": "Insulin",
    "shortDescription": "Two short peptide chains, joined by disulfide bonds, form the mature human hormone.",
    "color": "#ffa381",
    "structureNote": "1MSO chains A and B form one mature insulin molecule. The signal peptide, connecting peptide and processing sites of the 110-residue precursor have no coordinates in this view.",
    "features": [
      {
        "id": "a-chain",
        "label": "Mature A chain",
        "description": "The 21 residues of the A chain occupy positions 90–110 in the precursor. Two short helices fold against the B chain.",
        "questions": [
          "Where is the mature A chain?",
          "Which precursor residues become the A chain?"
        ],
        "spans": [
          {
            "start": 90,
            "end": 110
          }
        ],
        "sourceUrl": "https://www.uniprot.org/uniprotkb/P01308/entry#ptm_processing"
      },
      {
        "id": "b-chain",
        "label": "Mature B chain",
        "description": "The 30-residue B chain folds around a central helix. Its first phenylalanine is residue 25 of the precursor.",
        "questions": [
          "Where is the mature B chain?",
          "Which residues make up insulin’s longer chain?"
        ],
        "spans": [
          {
            "start": 25,
            "end": 54
          }
        ],
        "sourceUrl": "https://www.uniprot.org/uniprotkb/P01308/entry#ptm_processing"
      },
      {
        "id": "disulfides",
        "label": "Disulfide bridges",
        "description": "Cys31–Cys96 and Cys43–Cys109 join the two chains. Cys95–Cys100 closes a loop within the A chain.",
        "questions": [
          "Which cysteines form insulin’s disulfide bonds?",
          "Where are the three disulfide bridges?"
        ],
        "spans": [
          {
            "start": 31,
            "end": 31
          },
          {
            "start": 43,
            "end": 43
          },
          {
            "start": 95,
            "end": 96
          },
          {
            "start": 100,
            "end": 100
          },
          {
            "start": 109,
            "end": 109
          }
        ],
        "sourceUrl": "https://www.uniprot.org/uniprotkb/P01308/entry#ptm_processing"
      },
      {
        "id": "signal-peptide",
        "label": "Signal peptide",
        "description": "The first 24 residues direct the newly made precursor into the secretory pathway. The signal peptide is removed before insulin matures.",
        "questions": [
          "Which part directs insulin into the secretory pathway?",
          "Where is the signal peptide?"
        ],
        "spans": [
          {
            "start": 1,
            "end": 24
          }
        ],
        "sourceUrl": "https://www.uniprot.org/uniprotkb/P01308/entry#ptm_processing",
        "sequenceOnly": true
      },
      {
        "id": "c-peptide",
        "label": "Connecting peptide",
        "description": "The C-peptide connects the future B and A chains in proinsulin. Processing removes it from mature insulin.",
        "questions": [
          "Where is the C-peptide in the insulin precursor?",
          "Which piece between the two mature chains is removed?"
        ],
        "spans": [
          {
            "start": 57,
            "end": 87
          }
        ],
        "sourceUrl": "https://www.uniprot.org/uniprotkb/P01308/entry#ptm_processing",
        "sequenceOnly": true
      }
    ],
    "id": "P01308",
    "species": "Homo sapiens",
    "pdb": "1MSO",
    "sequence": "MALWMRLLPLLALLALWGPDPAAAFVNQHLCGSHLVEALYLVCGERGFFYTPKTRREAEDLQVGQVELGGGPGAGSLQPLALEGSLQKRGIVEQCCTSICSLYQLENYCN",
    "observedSpans": [
      {
        "start": 25,
        "end": 54
      },
      {
        "start": 90,
        "end": 110
      }
    ],
    "resolution": 1.0,
    "structureUrl": "structures/1mso.json"
  },
  {
    "name": "Calmodulin-1",
    "commonName": "Calmodulin",
    "shortDescription": "Four calcium-binding loops give this two-lobed protein a way to sense changes in cellular calcium.",
    "color": "#b8a0f2",
    "structureNote": "1CLL chain A shows calcium-bound human calmodulin. The deposited mature-chain numbering begins one position earlier than canonical UniProt numbering.",
    "features": [
      {
        "id": "first-calcium-loop",
        "label": "First calcium loop",
        "description": "Residues 21–32 span the first calcium-binding loop. Five positions in this loop supply protein ligands for the ion.",
        "questions": [
          "Where is the first calcium-binding loop?",
          "Which interval surrounds the first calcium ion?"
        ],
        "spans": [
          {
            "start": 21,
            "end": 32
          }
        ],
        "sourceUrl": "https://www.uniprot.org/uniprotkb/P0DP23/entry#function"
      },
      {
        "id": "fourth-calcium-loop",
        "label": "Fourth calcium loop",
        "description": "The fourth calcium-binding loop occupies residues 130–141 in the C-terminal lobe.",
        "questions": [
          "Where is the last calcium-binding loop?",
          "Show me the fourth calcium site."
        ],
        "spans": [
          {
            "start": 130,
            "end": 141
          }
        ],
        "sourceUrl": "https://www.uniprot.org/uniprotkb/P0DP23/entry#function"
      },
      {
        "id": "central-helix",
        "label": "Central helix",
        "description": "In this calcium-bound crystal, a long helix crosses the space between the two lobes.",
        "questions": [
          "Where is the helix that connects the lobes?",
          "Show the central helix."
        ],
        "spans": [
          {
            "start": 66,
            "end": 93
          }
        ],
        "sourceUrl": "https://www.rcsb.org/structure/1CLL"
      },
      {
        "id": "second-calcium-loop",
        "label": "Second calcium loop",
        "description": "Residues 57–68 form the second calcium-binding loop in the N-terminal lobe. The crystal places a calcium ion inside the loop.",
        "questions": [
          "Where is the second calcium-binding loop?",
          "Show calcium-binding loop number 2."
        ],
        "spans": [
          {
            "start": 57,
            "end": 68
          }
        ],
        "sourceUrl": "https://www.rcsb.org/structure/1CLL"
      },
      {
        "id": "third-calcium-loop",
        "label": "Third calcium loop",
        "description": "Residues 94–105 form the third calcium-binding loop in the C-terminal lobe. The crystal places a calcium ion inside the loop.",
        "questions": [
          "Where is the third calcium-binding loop?",
          "Show calcium-binding loop number 3."
        ],
        "spans": [
          {
            "start": 94,
            "end": 105
          }
        ],
        "sourceUrl": "https://www.rcsb.org/structure/1CLL"
      },
      {
        "id": "calcium-ligands",
        "label": "Calcium ligands",
        "description": "Four calcium ions sit in separate loops. These 20 protein positions supply atoms that coordinate the ions in this crystal.",
        "questions": [
          "Which residues directly coordinate all four calcium ions?",
          "Where are all of calmodulin’s calcium ligands?"
        ],
        "spans": [
          {
            "start": 21,
            "end": 21
          },
          {
            "start": 23,
            "end": 23
          },
          {
            "start": 25,
            "end": 25
          },
          {
            "start": 27,
            "end": 27
          },
          {
            "start": 32,
            "end": 32
          },
          {
            "start": 57,
            "end": 57
          },
          {
            "start": 59,
            "end": 59
          },
          {
            "start": 61,
            "end": 61
          },
          {
            "start": 63,
            "end": 63
          },
          {
            "start": 68,
            "end": 68
          },
          {
            "start": 94,
            "end": 94
          },
          {
            "start": 96,
            "end": 96
          },
          {
            "start": 98,
            "end": 98
          },
          {
            "start": 100,
            "end": 100
          },
          {
            "start": 105,
            "end": 105
          },
          {
            "start": 130,
            "end": 130
          },
          {
            "start": 132,
            "end": 132
          },
          {
            "start": 134,
            "end": 134
          },
          {
            "start": 136,
            "end": 136
          },
          {
            "start": 141,
            "end": 141
          }
        ],
        "sourceUrl": "https://www.uniprot.org/uniprotkb/P0DP23/entry#function"
      }
    ],
    "id": "P0DP23",
    "species": "Homo sapiens",
    "pdb": "1CLL",
    "sequence": "MADQLTEEQIAEFKEAFSLFDKDGDGTITTKELGTVMRSLGQNPTEAELQDMINEVDADGNGTIDFPEFLTMMARKMKDTDSEEEIREAFRVFDKDGNGYISAAELRHVMTNLGEKLTDEEVDEMIREADIDGDGQVNYEEFVQMMTAK",
    "observedSpans": [
      {
        "start": 5,
        "end": 148
      }
    ],
    "resolution": 1.7,
    "structureUrl": "structures/1cll.json"
  }
].map(protein => ({ ...protein, structureUrl: base + protein.structureUrl }));
