export const briefings = {
  P42212: {
    opening: 'This is green fluorescent protein. It absorbs light and gives some of that energy back as green light. I’m listening.',
    intro: 'The crystal jelly’s green fluorescent protein gives off green light when it absorbs energy. Look down its barrel to find the three amino acids that form its light-emitting center.',
    readingUrl: 'https://en.wikipedia.org/wiki/Green_fluorescent_protein',
    readingLabel: 'Green fluorescent protein on Wikipedia',
    context: 'The 1GFL structure shows a hollow barrel around the light-emitting center. The broad arrows trace stretches of a single chain folded side by side. One arrow runs from V11 to V22. Both ends are valine, and the numbers tell you which comes first along the chain. At the barrel seam, two stretches more than 160 letters apart lie next to each other. S65, Y66 and G67 sit in the middle of the barrel. As GFP matures, atoms from these three neighbors form a single group called the chromophore. The crystal shows where that group sits. Measurements of the light GFP emits put its green peak between 507 and 510 nanometers.',
    tour: [
      {
        site: 'barrel-wall',
        hook: 'What do the eleven strands surround when you look down the barrel?',
        why: 'The eleven highlighted stretches wrap around the chromophore. Follow a turn between two strands to see how one chain makes the wall.',
      },
      {
        site: 'barrel-strand',
        hook: 'If both ends of this strand are labeled V, how can you tell which way it runs?',
        why: 'The arrow follows the backbone from valine 11 toward valine 22. Its tip points toward the higher sequence number.',
      },
      {
        site: 'barrel-seam',
        hook: 'What happens to the gap between residues 41–48 and 217–227 when you look at the fold?',
        why: 'The numbers count steps along the chain. In the crystal the two stretches lie side by side, closing the seam in the barrel.',
      },
      {
        site: 'chromophore',
        hook: 'Why does selecting one chromophore pick out three letters in a row?',
        why: 'S, Y and G stand for serine, tyrosine and glycine. At positions 65–67, these neighbors supply the atoms that form GFP’s light-emitting group.',
      },
    ],
  },
  P00918: {
    opening: 'This is carbonic anhydrase II. It helps your body regulate acidity by speeding up a reaction between carbon dioxide and water. I’m listening.',
    intro: 'Human carbonic anhydrase II helps regulate acidity. Its zinc-containing pocket speeds the reversible reaction between carbon dioxide and water to form bicarbonate and a proton.',
    readingUrl: 'https://en.wikipedia.org/wiki/Carbonic_anhydrase_2',
    readingLabel: 'Carbonic anhydrase II on Wikipedia',
    context: 'H94, H96 and H119 occupy different positions along the sequence. Each H stands for histidine. There are 22 letters between H96 and H119, yet the 2CBA crystal structure places all three histidines around one zinc ion. Each holds the metal with its side chain, the part of an amino acid that branches off the backbone. A fourth histidine, H64, sits farther from the zinc. It helps a proton move between the active site and the surrounding water. Nearby, two consecutive threonines help bind the reacting molecule. A sequence prediction can suggest which letters to inspect. The crystal locates the metal, and the reviewed UniProt record identifies the jobs of the surrounding residues.',
    tour: [
      {
        site: 'zinc-site',
        hook: 'H94 and H96 are nearly neighbors in the sequence. Where does H119 land in the fold?',
        why: 'All three histidines reach the same zinc ion. Tracing the backbone between H96 and H119 shows how a longer stretch brings the third side chain back to the metal.',
      },
      {
        site: 'proton-shuttle',
        hook: 'H64 is also a histidine. How does its position compare with the three that hold zinc?',
        why: 'H64 sits farther out in the pocket. It can accept and give up a proton, helping the enzyme exchange protons with the surrounding water.',
      },
      {
        site: 'substrate-site',
        hook: 'Where would you point to show someone the substrate site if the reacting molecule is missing from the picture?',
        why: 'Look for the two T letters at 198 and 199 beside the zinc. UniProt identifies these threonines as part of the site that binds the substrate, the molecule the enzyme acts on.',
      },
    ],
  },
  P01308: {
    opening: 'This is insulin. It tells cells when blood sugar rises so they can take up glucose. I’m listening.',
    intro: 'The insulin that helps regulate blood sugar begins as one long chain. In the mature hormone, sulfur bonds hold two much shorter chains together.',
    readingUrl: 'https://en.wikipedia.org/wiki/Insulin',
    readingLabel: 'Insulin on Wikipedia',
    context: 'The insulin precursor contains 110 amino acids. The first 24 make a signal peptide that directs the new protein into the cell’s secretory pathway. B comes next, followed by the connecting peptide and then A. The cell removes the signal and connecting peptides as insulin matures. This explains why you can select both segments in the sequence while the 1MSO structure shows the mature hormone. The longer B chain has 30 residues and the shorter A chain has 21. Each C in the sequence marks a cysteine with a sulfur atom. Bonds between pairs of these atoms join A to B in two places and close a loop within A.',
    tour: [
      {
        site: 'signal-peptide',
        hook: 'Why does the sequence start 24 letters before the first chain you can see?',
        why: 'Residues 1–24 guide the newly made precursor into the pathway for secretion. The cell removes this signal peptide before insulin matures.',
      },
      {
        site: 'b-chain',
        hook: 'Which ribbon can you follow from F25 into a long central coil?',
        why: 'F25 is phenylalanine, the first residue of the B chain. Follow the backbone toward residue 54 to trace the longer of the two mature chains.',
      },
      {
        site: 'c-peptide',
        hook: 'Which stretch once connected the two ribbons you see in mature insulin?',
        why: 'Positions 57–87 form the connecting peptide in proinsulin. Its place between B and A is easiest to see by reading along the precursor sequence.',
      },
      {
        site: 'a-chain',
        hook: 'How many short coils can you trace between G90 and N110?',
        why: 'These last 21 letters of the precursor make the A chain. Starting at glycine 90, trace the two short helices that fold against B.',
      },
      {
        site: 'disulfides',
        hook: 'C95 and C96 are neighbors on A. Do their sulfur bridges lead to the same chain?',
        why: 'The bridge from C95 returns to C100 on A. The one from C96 crosses to C31 on B. A third bridge joins C43 on B to C109 on A.',
      },
    ],
  },
  P0DP23: {
    opening: 'This is calmodulin. It senses calcium inside a cell and changes shape to help other proteins respond. I’m listening.',
    intro: 'Calmodulin helps cells sense changes in calcium. In this structure, each of its two rounded ends holds a pair of calcium ions.',
    readingUrl: 'https://en.wikipedia.org/wiki/Calmodulin',
    readingLabel: 'Calmodulin on Wikipedia',
    context: 'Calmodulin has two lobes in the 1CLL crystal structure. The chain curves around two separate calcium ions, then forms a long helix on its way to the other pair. Each binding loop sits between two helices. Together the helices and their loop form a shape called an EF-hand. The first loop spans twelve residues from D21 to E32, and five of those residues supply atoms that bind its calcium ion directly. The last loop spans D130 to E141. Both loops begin with aspartate (D) and end with glutamate (E), with different letters in between. This crystal captured calcium already bound. A structure with the sites empty would let you compare the shapes of the lobes.',
    tour: [
      {
        site: 'first-calcium-loop',
        hook: 'Where do the first and last letters of the loop from D21 to E32 end up?',
        why: 'Trace the curve between them. The aspartate at one end and the glutamate at the other both contribute atoms that bind the same calcium ion.',
      },
      {
        site: 'second-calcium-loop',
        hook: 'A second calcium ion sits in the same lobe as the first.',
        why: 'D57 to E68 marks a separate twelve-residue loop around this ion. The first two loops account for both calcium sites at this end of the protein.',
      },
      {
        site: 'central-helix',
        hook: 'What keeps the two lobes connected across the gap you see in this crystal?',
        why: 'One continuous stretch of backbone forms the long central helix at residues 66–93. Following it takes you from one pair of sites to the other.',
      },
      {
        site: 'third-calcium-loop',
        hook: 'Which loop do you reach first as you leave the central helix for the other lobe?',
        why: 'D94 begins the third loop just after the helix ends. Follow it to E105 to trace the first calcium site in the second lobe.',
      },
      {
        site: 'fourth-calcium-loop',
        hook: 'What pattern can you spot if you line up the fourth loop with the first?',
        why: 'Each twelve-letter stretch has D as its first, third and fifth letters, and E as its last. You can recognize the repeated shape even where the letters differ.',
      },
      {
        site: 'calcium-ligands',
        hook: 'When you switch from a whole loop to its calcium ligands, which letters stay highlighted?',
        why: 'Count from the start of each loop. The residues in positions 1, 3, 5, 7 and 12 supply atoms that bind calcium, giving five contributing residues per loop and twenty in all.',
      },
    ],
  },
};
