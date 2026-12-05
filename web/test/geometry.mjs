import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { proteins } from '../src/catalog.js';
import { measurementById, spatialSelection } from '../worker/geometry.js';

const byId = new Map(proteins.map(p => [p.id, p]));
const span = (start, end = start) => ({ start, end });
const positions = spans => spans.flatMap(({ start, end }) =>
  Array.from({ length: end - start + 1 }, (_, i) => start + i));

// Independent reference: the original fixed-column PDB ATOM records, in author
// numbering and at deposited precision. All pair fixtures use single-conformer CAs.
function depositedAtoms(pdb, chain) {
  const path = new URL(`../../structures/sources/${pdb}.pdb`, import.meta.url);
  const atoms = new Map();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.startsWith('ATOM  ') || line[21] !== chain ||
        line.slice(12, 16).trim() !== 'CA' || line[16] !== ' ') continue;
    atoms.set(Number(line.slice(22, 26)), [30, 38, 46].map(i => Number(line.slice(i, i + 8))));
  }
  return atoms;
}

function separation(a, b) {
  assert.ok(a && b, 'both reference atoms must be present');
  return Math.hypot(...a.map((v, i) => v - b[i]));
}

for (const [id, pdb, question, a, b, expected] of [
  ['P42212', '1GFL', 'How far apart are Ser65 and Gly67?', [65, 'A', 65], [67, 'A', 67], '3.2'],
  ['P01308', '1MSO', 'How far is chain B residue thirty-one from residue ninety-six on chain A?',
    [31, 'B', 7], [96, 'A', 7], '4.6'],
  ['P0DP23', '1CLL', 'In human calmodulin, what is the distance between residues twenty-one and thirty-two?',
    [21, 'A', 20], [32, 'A', 31], '6.5'],
  ['P00918', '2CBA', 'Measure the Cα–Cα distance from Thr199 to Thr198.',
    [199, 'A', 200], [198, 'A', 199], '3.8'],
]) {
  test(`${pdb} measures mapped canonical anchors against the deposited C-alpha atoms`, () => {
    const measured = separation(depositedAtoms(pdb, a[1]).get(a[2]), depositedAtoms(pdb, b[1]).get(b[2]));
    assert.equal(measured.toFixed(1), expected);
    const result = spatialSelection(byId.get(id), question);
    assert.equal(result.measurement.angstroms.toFixed(1), expected);
    assert.ok(result.id && result.measurement && result.label && result.description && result.sourceUrl);
    assert.deepEqual(result.spans, [a[0], b[0]].sort((x, y) => x - y).map(n => span(n)));
    assert.equal(result.sourceUrl, 'https://www.rcsb.org/structure/' + pdb);
    assert.ok(result.label.length > 0);
    assert.ok(result.description.includes(expected + ' Å'));
    assert.ok(result.description.includes(`residue ${a[0]} (chain ${a[1]})`));
    assert.ok(result.description.includes(`residue ${b[0]} (chain ${b[1]})`));
    assert.match(result.description, /straight-line.*measured C-alpha/i);
    assert.ok(result.description.includes('1-based canonical UniProt ' + id));
  });
}

test('a radius selects every measured neighbor and keeps disjoint runs separate', () => {
  const atoms = depositedAtoms('1GFL', 'A');
  const expected = [...atoms].filter(([n, point]) =>
    n >= 2 && n <= 230 && n !== 66 && separation(atoms.get(66), point) <= 6).map(([n]) => n);
  const result = spatialSelection('P42212', 'Could you show me which residues are within six ångströms of Tyr66?');
  assert.deepEqual(positions(result.spans), expected);
  assert.deepEqual(spatialSelection('P42212', 'Show neighbors of Tyr66 within 6A.'), result);
  assert.deepEqual(spatialSelection('P42212', 'Which residues are around Tyr66, within six angstroms?'), result);
  assert.deepEqual(result.spans, [span(62, 63), span(65), span(67, 68)]);
  assert.ok(result.id && result.measurement && result.label && result.description && result.sourceUrl);
  assert.equal(result.sourceUrl, 'https://www.rcsb.org/structure/1GFL');
  assert.match(result.description, /5 other measured residues/);
  assert.match(result.description, /nearest is residue 65 .* at 3\.6 Å/);
  assert.match(result.description, /excludes the anchor/);
  assert.match(result.description, /Binding or causation requires separate evidence/);
});

test('insulin neighborhoods span both displayed chains and preserve the precursor gap', () => {
  const question = 'Which residues are within 6Å of canonical residue 31?';
  const result = spatialSelection('P01308', question);
  assert.deepEqual(result.spans, [span(30), span(32), span(34, 35), span(96)]);
  const wide = spatialSelection('P01308', 'Show all residues within a radius of 100 angstroms of position 31.');
  assert.deepEqual(wide.spans, [span(25, 30), span(32, 54), span(90, 110)]);
  assert.match(wide.description, /50 other measured residues/);
  const included = spatialSelection('P01308', question.slice(0, -1) + ', including the anchor.');
  assert.deepEqual(included.spans, [span(30), span(31), span(32), span(34, 35), span(96)]);
  assert.match(included.description, /anchor is highlighted separately at 0\.0 Å/);
});

test('membership uses the measured separation before rounding it for speech', () => {
  const within = radius => spatialSelection('P42212', `What is within ${radius} angstroms of residue 65?`);
  const outside = within('three point one five');
  assert.deepEqual(outside.spans, []);
  assert.deepEqual(Object.keys(outside).sort(), ['description', 'spans']);
  const inside = within('3.17');
  assert.deepEqual(inside.spans, [span(67)]);
  assert.match(inside.description, /nearest is residue 67 .* at 3\.2 Å/);

  // The two stored CAs differ by (557, -288, 744) hundredths: exactly 9.73 Å.
  const withinCalmodulin = radius => positions(spatialSelection('P0DP23',
    `Which positions are within ${radius} Å of residue 98?`).spans);
  assert.equal(557 ** 2 + 288 ** 2 + 744 ** 2, 973 ** 2);
  assert.ok(withinCalmodulin('9.73').includes(138));
  assert.ok(!withinCalmodulin('9.729').includes(138));
});

test('voice numbers, typed units and canonical residue names identify the same anchors', () => {
  const expectedPair = [span(94), span(119)];
  for (const question of [
    'Can you tell me how far apart histidine ninety-four and one hundred nineteen are?',
    'What’s the distance in angstroms between His94 and H119?',
    'What is the 3D distance between 94 and 119?',
    'How many angstroms apart are the alpha carbons of positions ninety four and one hundred and nineteen?',
    'Please measure the distance from residue ninety-four to residue one nineteen in carbonic anhydrase II.',
  ]) {
    assert.deepEqual(spatialSelection('P00918', question)?.spans, expectedPair, question);
  }
  assert.deepEqual(spatialSelection('P42212', 'How far is it from residue 66 to residue two oh three?')?.spans,
    [span(66), span(203)]);
  const radius = phrase => spatialSelection('P00918', `Highlight the residues within ${phrase} of His94.`);
  assert.deepEqual(radius('five and a half angstroms'), radius('5.5 Å'));
  assert.deepEqual(radius('five point five angstroms'), radius('5.5 Å'));
  assert.ok(radius('5.5 Å').spans.length);
});

test('missing, out-of-range, nonintegral and mismatched anchors give an empty explanation', () => {
  for (const [id, question, reason] of [
    ['P01308', 'How far apart are residues 31 and 60?', /no measured C-alpha.*60/],
    ['P01308', 'Which residues are within five angstroms of chain A residue 7?', /no measured C-alpha.*7/],
    ['P0DP23', 'Which residues lie within 7 Å of position 149?', /no measured C-alpha.*149/],
    ['P00918', 'How far is residue zero from residue 119?', /1 to 260/],
    ['P42212', 'What is the distance between residues 65 and 239?', /1 to 238/],
    ['P42212', 'How close are positions 65.5 and 66?', /whole canonical/],
    ['P01308', 'How far is chain A residue 31 from residue 96?', /maps to chain B/],
    ['P01308', 'Measure the distance between chain B residues 31 and 96.', /96 maps to chain A/],
    ['P01308', 'Measure the distance between residues 31 and 96 in chain A.', /31 maps to chain B/],
    ['P00918', 'How far is Gly94 from His119?', /Position 94 is H/],
    ['P42212', 'How far apart are residue 65 and residue 65?', /distinct/],
    ['P42212', 'What is within minus four angstroms of residue 65?', /positive/],
    ['P42212', 'Find residues within 0 Å of residue 65.', /positive/],
  ]) {
    const answer = spatialSelection(id, question);
    assert.deepEqual(answer?.spans, [], question);
    assert.match(answer.description, reason);
  }
});

test('ordinary range selections, ambiguous measurements and reported speech do not issue selections', () => {
  for (const question of [
    'Show me residues 94 and 119.', 'Show residues 94 through 119.', 'Which parts of the fold are close?',
    'How many residues apart are positions 94 and 119 in the sequence?',
    'How far apart are the side chains of residues 94 and 119?', 'How far is zinc from His94?',
    'What is the distance between residue 94 and the active site?', 'How far apart are 5 and 9?',
    'How far apart are residues 94 and 96 and 119?', 'How far apart are residues 94–96 and 119?',
    'How far apart are residue one hundred and nineteen?', 'How far apart are residues twenty thirty and 65?',
    'Which residues are within 6 Å of residues 94 and 96?', 'Which residues are within 6 of residue 94?',
    'What is within 6 Å of residues one hundred and nineteen?',
    'Which residues are within 6 nm of residue 94?', 'Which residues are within 4 to 8 Å of residue 94?',
    'Which residues bind within 5 Å of residue 94?', 'Which residues near 94 cause zinc binding?',
    'What is the distance between His94 and His119 in insulin?', 'Which kinase residues are within 8 Å of His94?',
    'Do not measure the distance between His94 and His119.',
    'The C-alpha distance between residues 94 and 119 is 5.5 Å.',
    'Residues within eight angstroms of residue 94 form a pocket.',
    'The guide asks: How far apart are residues 94 and 119?', '"Show residues within 6 Å of His94."',
    'How far apart are residues 94 and 119? Now change the selection.',
    'Measure the distance between residues 94 and 119 to improve binding.',
  ]) assert.equal(spatialSelection('P00918', question), null, question);
});

test('only the pinned reference and a literal visitor question are accepted', () => {
  const question = 'How far apart are residues 65 and 67?';
  for (const protein of [null, {}, 'unknown', { id: 'P42212', sequence: 'A' }, { id: 'P42212', pdb: '1MSO' }])
    assert.equal(spatialSelection(protein, question), null);
  for (const input of [null, 42, { role: 'guide', text: question }, '', 'x'.repeat(721) + question])
    assert.equal(spatialSelection('P42212', input), null);
});

test('the UI wrapper can restore measured selections and serialize the four public fields', () => {
  for (const [question, metadata] of [
    ['How far apart are residues 31 and 96?', { kind: 'distance', positions: [31, 96], angstroms: 4.6 }],
    ['What is within 5.5 Å of residue 31, including the anchor?', { kind: 'neighbors', anchor: 31, radius: 5.5 }],
    ['What is within 0.0000001 Å of residue 31, including the anchor?', { kind: 'neighbors', anchor: 31, radius: 1e-7 }],
  ]) {
    const selection = spatialSelection('P01308', question);
    const { spans, label, description, sourceUrl } = selection;
    assert.deepEqual(JSON.parse(JSON.stringify(selection)), { spans, label, description, sourceUrl });
    assert.deepEqual(selection.measurement, metadata);
    const restored = measurementById('P01308', selection.id);
    assert.deepEqual(restored, selection);
    assert.deepEqual(restored.measurement, metadata);
  }
  const anchorOnly = spatialSelection('P01308', 'What is within 0.5 Å of residue 31, including the anchor?');
  assert.deepEqual(anchorOnly.spans, [span(31)]);
  assert.match(anchorOnly.description, /0 other measured residues/);
  assert.match(anchorOnly.description, /anchor is highlighted separately at 0\.0 Å/);
  assert.equal(measurementById('P01308', 'distance-31-999'), null);
  assert.equal(measurementById('P01308', 'near-31-5; more text'), null);
});
