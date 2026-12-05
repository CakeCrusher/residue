# Measured protein ribbons

The viewer draws each chain from experimental α-carbon coordinates. Deposited helix and sheet assignments control the ribbon shape. Arrows point toward the carboxyl terminus. All public positions are **1-based, inclusive positions in the full canonical UniProt sequence**.

| Protein | Selected crystal chains | Resolution | Canonical positions drawn |
| --- | --- | ---: | --- |
| Green fluorescent protein · P42212 | 1GFL A | 1.90 Å | 2–230 |
| Carbonic anhydrase II · P00918 | 2CBA A | 1.54 Å | 3–260 |
| Insulin · P01308 | 1MSO A and B | 1.00 Å | B 25–54, A 90–110 |
| Calmodulin-1 · P0DP23 | 1CLL A | 1.70 Å | 5–148 |

**GFP.** The 1GFL model records Ser65, Tyr66 and Gly67 as three separate residues. Its measured Ser65 carbonyl carbon and Gly67 nitrogen have an explicit cross-link. The display includes that bond and the rings of the mature chromophore. Ser65 lacks a backbone carbonyl oxygen in this deposit. The two downstream residues keep their own α carbons and numbers. The construct has an unmapped Ala1 and a sequence difference at position 80, where the crystal has Arg and canonical GFP has Gln. The ribbon uses the deposited coordinates. The catalog sequence comes from UniProt. [1GFL](https://www.rcsb.org/structure/1GFL) · [P42212](https://www.uniprot.org/uniprotkb/P42212/entry)

**Carbonic anhydrase II.** Author numbering skips a number within the chain. The trace and all feature spans use the PDBe/SIFTS mapping. The zinc and three coordinating histidine side chains have measured coordinates. Canonical Thr198–Thr199 correspond to author Thr199–Thr200. [2CBA](https://www.rcsb.org/structure/2CBA) · [P00918](https://www.uniprot.org/uniprotkb/P00918/entry)

**Insulin.** One mature hormone comprises deposited chains A and B. Both use author numbering beginning at 1. In the precursor, B1 corresponds to Phe25 and A1 to Gly90. The signal peptide, connecting peptide and cleavage residues appear only in the canonical sequence. The three disulfide bridges use measured sulfur positions and deposited SSBOND assignments. [1MSO](https://www.rcsb.org/structure/1MSO) · [P01308](https://www.uniprot.org/uniprotkb/P01308/entry)

**Calmodulin.** The calcium-bound structure shows two lobes and a long connecting helix. Mature-chain numbering is offset by one relative to UniProt. Four deposited calcium ions are shown. The coordinating residues agree with the four reviewed ligand sets. [1CLL](https://www.rcsb.org/structure/1CLL) · [P0DP23](https://www.uniprot.org/uniprotkb/P0DP23/entry)

## Integration

`web/src/catalog.js` exports the named `proteins` array. Every entry has its accession, names, species, PDB ID, canonical sequence, short description, hex accent, local structure URL and sourced features. The additional fields are `observedSpans`, `resolution` in ångströms and `structureNote`. The asset URL respects the Vite base path. Questions and descriptions are authored in `catalog.data.json`.

```js
import { proteins } from './catalog.js';
import { createMoleculeView } from './molecule.js';

const view = createMoleculeView(canvas);
await view.load(proteins[0]);
view.focus([{ start: 65, end: 67 }]);
view.reset();
view.dispose();
```

Give the canvas an explicit, untransformed CSS width and height. The default background is transparent. The parent can reserve an asymmetric composition rectangle with `setFrame({ left, top, width, height })` in canvas CSS pixels. A callback receiving `{ width, height }` can calculate a responsive frame on resize. Pass `null` to use the whole canvas. The projection follows this frame during orbit, focus and reset.

| Option or method | Behavior |
| --- | --- |
| `palette` | Optional hex colors. Defaults are `ribbon: '#f2e8d6'`, `secondChain: '#cfbeaa'` and `depth: '#534945'`. The protein’s `color` supplies the focused accent. |
| `background` | A CSS hex color fills the canvas. Omit it or pass `null` for transparency. A dark warm ground such as `#191816` complements the default ribbon. The parent’s green ground works with `ribbon: '#efe8cb'` and `depth: '#213c2e'`. |
| `reducedMotion` and `setReducedMotion(value)` | A Boolean overrides the OS preference. Pass `null` to follow the system. Reduced motion removes idle movement and snaps focus transitions. |
| `frame` | Initial framing rectangle or callback, with the same shape as `setFrame`. |
| `maxPixelRatio` | Defaults to 1.8 for WebGL and is capped at 1.5 for the software path. |
| `renderer: 'canvas2d'` | Selects the software renderer explicitly. Automatic selection prefers WebGL2. |
| `onStatus(event)` | Reports `state` as `loading`, `ready` or `error`, plus `mode` and the protein accession. Ready events include `observedCount`. Errors include `message` and reject `load`. |
| `onFocus(event)` | Reports normalized `spans`, `requestedCount`, `observedCount` and `observedSpans`. Overlapping requests count each position once. |
| `zoom(factor)` | A value above 1 zooms in around the current target. |
| `mode` | Read-only `'webgl'` or `'canvas2d'`. |

Drag to orbit and scroll or pinch to zoom. A focused canvas also accepts the arrow keys, plus, minus and Home. Focus fits the union of the measured parts of all requested intervals. A fully unobserved interval returns to the overview with an observed count of zero. Focus requests made during loading apply when that structure arrives. Starting another load cancels the old request.

The WebGL surface uses smooth normals, beveled ribbons, directional shadows, residue packing and distance-dependent color. The camera candidate search estimates occlusion from other residues and favors a readable angle on the GFP ring. A translucent accent pass shows the real positions of selected fragments behind foreground ribbons. Software rendering uses a coarser version of the same mesh, coloring, projection and interaction model. A lost WebGL context switches to this path until restoration. The production bundle includes all four compact coordinate assets, so switching among catalog entries also works after disconnection. The same JSON files remain individually available at each catalog entry’s structure URL. A caller supplying an additional structure URL can load its compatible JSON on demand.

## Rebuild and verify

The `sources/` directory holds the original wwPDB PDB file, reviewed UniProt JSON, PDBe/SIFTS segment mapping and PDBe residue listing for each entry. `sources.lock.json` records every official URL and SHA-256 digest. The Python preprocessor uses only the standard library.

```sh
python3 structures/build.py --check
python3 structures/build.py
node structures/verify.mjs
```

The first command rebuilds the generated catalog and assets in memory, checks the feature claims against source annotations and compares every generated byte. The second writes the outputs. `--download` retrieves missing source records from the recorded public endpoints and checks their hashes. Node verification uses the Three.js dependency in `web/node_modules`. Pass an output SVG path to `verify.mjs` to capture the software renderer’s overview and focus views for each protein. [Visual checkpoint](preview.webp)

For each selected chain, preprocessing maps PDB label-sequence positions to canonical positions using SIFTS and obtains the corresponding author identifiers from the residue listing. It checks measured residue identities against the canonical sequence, including the explicit 1GFL exception. It uses model 1 and the highest-mean-occupancy alternate conformer, with alphabetical tie-breaking and shared atoms retained. Each missing mapped position or α-carbon spacing above 4.6 Å starts a separate ribbon. Secondary assignments come from the PDB HELIX and SHEET records. A smooth cartoon interpolates the trace and softens strand pleating.

Each local asset contains `chains[].segments[]` with rows in the following order.

```text
[canonicalPosition, authorPosition, "H" | "E" | "C", caX, caY, caZ, oxygenDx, oxygenDy, oxygenDz]
```

Positions and carbonyl oxygen offsets are in ångströms rounded to 0.01 Å. A zero offset records an unavailable oxygen. Chemical details contain measured atom positions plus indexed bonds. Standard covalent connectivity supplies the histidine rings and regular chromophore bonds. The GFP ring closure and insulin bridges are confirmed by the deposited connectivity. A 3.05 Å donor search identifies observed protein ligands for the deposited metal ions. The builder checks the resulting ligand sets against UniProt. The scene omits crystallographic copies, solvent and unrelated ligands.

## Credits

Experimental coordinates are from the Worldwide Protein Data Bank archive. UniProt supplies the canonical sequences and reviewed annotations under CC BY 4.0. The PDBe team and the UniProt Consortium provide the SIFTS mappings. [wwPDB usage policy](https://www.wwpdb.org/about/usage-policies) · [UniProt license](https://www.uniprot.org/help/license) · [SIFTS](https://www.ebi.ac.uk/pdbe/docs/sifts/)

- F. Yang, L. G. Moss and G. N. Phillips Jr. determined the GFP structure used here. [Original article](https://doi.org/10.1038/nbt1096-1246)
- K. Håkansson, M. Carlsson, L. A. Svensson and A. Liljas determined the carbonic anhydrase structure. [Original article](https://doi.org/10.1016/0022-2836%2892%2990531-N)
- G. D. Smith, W. A. Pangborn and R. H. Blessing determined the T6 human insulin structure. [Original article](https://doi.org/10.1107/S0907444902023685)
- R. Chattopadhyaya, W. E. Meador, A. R. Means and F. A. Quiocho determined the calmodulin structure. [Original article](https://doi.org/10.1016/0022-2836%2892%2990324-D)
