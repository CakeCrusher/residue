import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const json = path => JSON.parse(read(path));
const index = json('web/src/regions.data.json');
const entries = { P42212: '1GFL', P00918: '2CBA', P01308: '1MSO', P0DP23: '1CLL' };
const range = (start, end = start) => ({ start, end });
const bounds = f => range(f.location.start.value, f.location.end.value);
const positions = ({ start, end }) => Array.from({ length: end - start + 1 }, (_, i) => start + i);
const byId = (acc, id) => {
  const fact = index[acc].find(f => f.id === id);
  assert.ok(fact, `Missing ${id}`);
  return fact;
};

test('the offline rebuild matches the saved index and pinned sources', () => {
  execFileSync('python3', ['-B', 'structures/build_regions.py', '--check'], { cwd: fileURLToPath(root) });
  assert.deepEqual(Object.keys(index).sort(), Object.keys(entries).sort());
  const ids = Object.values(index).flat().map(f => f.id);
  assert.equal(new Set(ids).size, ids.length);
});

for (const [acc, pdb] of Object.entries(entries)) {
  const data = index[acc];
  const asset = json(`web/public/structures/${pdb.toLowerCase()}.json`);
  const record = json(`structures/sources/${acc}.json`);
  const lines = read(`structures/sources/${pdb}.pdb`).split(/\r?\n/);
  const segments = asset.chains.flatMap(c => c.segments.map(s => new Set(s.map(row => row[0]))));
  const author = new Map(asset.chains.flatMap(c =>
    c.segments.flat().map(([canonical, deposited]) => [c.id + deposited, canonical])));

  test(`${acc} uses the requested schema, exact sequence coordinates and supported sources`, () => {
    assert.equal(record.primaryAccession, acc);
    assert.equal(asset.accession, acc);
    assert.equal(asset.pdb, pdb);
    assert.equal(new Set(data.map(f => f.label)).size, data.length);
    for (const f of data) {
      assert.deepEqual(Object.keys(f).sort(), ['description', 'id', 'keywords', 'label', 'sourceUrl', 'spans']);
      assert.match(f.id, /^(uniprot|pdb)-[a-z0-9-]+$/);
      assert.ok(f.label && f.description && f.spans.length && f.keywords.every(k => typeof k === 'string' && k.length));
      assert.doesNotMatch(JSON.stringify(f), /mutagenesis|mutation|pathogen|disease|variant/i);
      if (f.id.startsWith('pdb-')) assert.equal(f.sourceUrl, `https://www.rcsb.org/structure/${pdb}`);
      else assert.ok(f.sourceUrl.startsWith(`https://www.uniprot.org/uniprotkb/${acc}/entry#`));
      let last = 0;
      for (const { start, end } of f.spans) {
        assert.ok(Number.isInteger(start) && Number.isInteger(end));
        assert.ok(last < start && start <= end && end <= record.sequence.length, f.id);
        last = end;
        const sites = positions({ start, end });
        assert.ok(segments.filter(seg => sites.some(n => seg.has(n))).length <= 1, f.id);
        if (f.id.startsWith('pdb-')) assert.ok(segments.some(seg => sites.every(n => seg.has(n))), f.id);
      }
    }
  });

  test(`${pdb} retains all distinct deposited helices and sheet strands in sequence order`, () => {
    const raw = [];
    for (const line of lines) {
      const helix = line.startsWith('HELIX '), sheet = line.startsWith('SHEET ');
      if (!helix && !sheet) continue;
      const chain = line[helix ? 19 : 21];
      if (!asset.chains.some(c => c.id === chain)) continue;
      const start = author.get(chain + line.slice(helix ? 21 : 22, helix ? 26 : 27).trim());
      const end = author.get(chain + line.slice(33, 38).trim());
      assert.ok(start && end, line);
      raw.push({ kind: helix ? 'helix' : 'strand', chain, start, end });
    }
    const elements = [];
    for (const r of raw) {
      const contains = s => r.kind === s.kind && r.chain === s.chain && s.start <= r.start && r.end <= s.end;
      if (raw.some(s => contains(s) && (s.start !== r.start || s.end !== r.end))) continue;
      if (!elements.some(contains)) elements.push(r);
    }
    for (const kind of ['helix', 'strand']) {
      const expected = elements.filter(r => r.kind === kind).sort((a, b) => a.start - b.start);
      const local = data.filter(f => f.id.startsWith('pdb-') && f.id.includes(`-${kind}-`));
      assert.deepEqual(local.map(f => f.spans), expected.map(r => [range(r.start, r.end)]));
      assert.deepEqual(local.map(f => f.label), expected.map((_, i) => `${kind === 'helix' ? 'Helix' : 'Beta strand'} ${i+1}`));
    }
    const kinds = { Helix: 'helix', 'Beta strand': 'strand', Turn: 'turn' };
    let turnCount = 0;
    for (const f of record.features.filter(f => kinds[f.type]).sort((a, b) => bounds(a).start - bounds(b).start)) {
      const { start, end } = bounds(f), kind = kinds[f.type];
      const id = `uniprot-${acc.toLowerCase()}-${kind}-${start}-${end}`;
      if (elements.some(r => r.kind === kind && r.start <= end && r.end >= start)) {
        assert.ok(!data.some(d => d.id === id), id);
        continue;
      }
      const item = byId(acc, id);
      const evidence = f.evidences.find(e => e.source === 'PDB' && e.evidenceCode === 'ECO:0007829');
      assert.deepEqual(item.spans, [range(start, end)]);
      assert.ok(item.description.includes(evidence.id));
      const label = kind === 'strand' ? 'beta strand' : kind;
      assert.equal(item.label, kind === 'turn' ? `Turn ${++turnCount}` : `${evidence.id} ${label} at ${start}–${end}`);
    }
  });

  test(`${pdb} metal contacts agree with LINK atoms and deposited distances`, () => {
    const donors = new Set();
    for (const line of lines.filter(l => l.startsWith('LINK  '))) {
      const metal = { CA: 'calcium', ZN: 'zinc' }[line.slice(47, 50).trim()];
      const n = author.get(line[21] + line.slice(22, 27).trim());
      if (!metal || !n || line.slice(59, 65).trim() !== '1555' || line.slice(66, 72).trim() !== '1555') continue;
      const id = `pdb-${pdb.toLowerCase()}-${metal}-${n}`, f = byId(acc, id);
      donors.add(id);
      assert.deepEqual(f.spans, [range(n)]);
      assert.ok(f.description.includes(line.slice(73, 78).trim()), id);
      const atom = line.slice(12, 16).trim();
      assert.ok(f.description.includes(atom === 'O' ? 'backbone carbonyl oxygen' : atom), id);
    }
    assert.deepEqual(new Set(data.filter(f => /^pdb-.*-(calcium|zinc)-\d+$/.test(f.id)).map(f => f.id)), donors);
    for (const f of record.features.filter(f => f.type === 'Binding site' && f.ligand.name !== 'substrate')) {
      const metal = { 'Ca(2+)': 'calcium', 'Zn(2+)': 'zinc' }[f.ligand.name];
      assert.ok(donors.has(`pdb-${pdb.toLowerCase()}-${metal}-${bounds(f).start}`));
    }
  });
}

test('disulfides, chromophore cross-links and proinsulin processing preserve their endpoints', () => {
  const insulin = json('structures/sources/P01308.json');
  const bonds = insulin.features.filter(f => f.type === 'Disulfide bond').map(bounds);
  const deposited = json('web/public/structures/1mso.json').details.filter(d => d.kind === 'disulfide');
  for (const { start, end } of bonds) {
    const f = byId('P01308', `uniprot-p01308-disulfide-${start}-${end}`);
    assert.deepEqual(f.spans, [range(start), range(end)]);
    assert.ok(deposited.some(d => d.residues[0] === start && d.residues[1] === end));
  }
  assert.equal(index.P01308.filter(f => f.id.includes('-disulfide-')).length, bonds.length);
  assert.deepEqual(byId('P42212', 'uniprot-p42212-chromophore-link-65-67').spans, [range(65), range(67)]);
  for (const [a, b, motif] of [[55, 56, 'RR'], [88, 89, 'KR']]) {
    const f = byId('P01308', `uniprot-p01308-processing-${a}-${b}`);
    assert.deepEqual(f.spans, [range(a, b)]);
    assert.equal(insulin.sequence.value.slice(a-1, b), motif);
    assert.match(f.description, /no coordinates in 1MSO/);
  }
});

test('EF-hand domains and the five individual donors for each ion match reviewed annotations', () => {
  const annotations = json('structures/sources/P0DP23.json').features;
  for (const n of [1, 2, 3, 4]) {
    const domain = annotations.find(f => f.type === 'Domain' && f.description === `EF-hand ${n}`);
    assert.deepEqual(byId('P0DP23', `uniprot-p0dp23-ef-hand-${n}`).spans, [bounds(domain)]);
    const ligands = annotations.filter(f => f.type === 'Binding site' && f.ligand.label === String(n));
    const group = byId('P0DP23', `uniprot-p0dp23-calcium-${n}-ligands`);
    assert.deepEqual(group.spans, ligands.map(bounds));
    assert.equal(group.spans.length, 5);
  }
});

test('GFP pocket distances reproduce from deposited side-chain and chromophore atoms', () => {
  const asset = json('web/public/structures/1gfl.json');
  const ring = asset.details.find(d => d.kind === 'chromophore');
  const map = new Map(asset.chains[0].segments.flat().map(([n, author]) => [author, n]));
  const atoms = read('structures/sources/1GFL.pdb').split('\n')
    .filter(l => l.startsWith('ATOM  ') && l[21] === 'A')
    .map(l => ({ n: map.get(l.slice(22, 27).trim()), atom: l.slice(12, 16).trim(),
      xyz: [30, 38, 46].map(i => Number(l.slice(i, i+8))), element: l.slice(76, 78).trim() }));
  const labels = new Set(ring.atoms.map(([name]) => name));
  const probes = atoms.filter(a => labels.has(`${a.n}.${a.atom}`));
  assert.equal(probes.length, labels.size);
  const nearest = new Map();
  for (const { n, atom, xyz, element } of atoms) {
    if (!n || ring.residues.includes(n) || ['N', 'C', 'CA', 'O', 'OXT'].includes(atom) || ['H','D'].includes(element)) continue;
    for (const probe of probes) {
      const d = Math.hypot(...xyz.map((v, i) => v - probe.xyz[i]));
      if (d <= 4 && (!nearest.has(n) || d < nearest.get(n).d)) nearest.set(n, { atom, probe, d });
    }
  }
  const contacts = index.P42212.filter(f => f.id.includes('-chromophore-contact-'));
  assert.deepEqual(contacts.map(f => f.spans), [...nearest.keys()].sort((a, b) => a-b).map(n => [range(n)]));
  for (const f of contacts) {
    const { atom, probe, d } = nearest.get(f.spans[0].start);
    assert.ok(f.description.includes(`atom ${atom} `), f.id);
    assert.ok(f.description.includes(probe.atom), f.id);
    assert.ok(f.description.includes(`${d.toFixed(2)} Å`), f.id);
  }
});

test('reviewed modifications, processing and small activator sites retain their evidence scope', () => {
  for (const acc of Object.keys(entries)) {
    const annotations = json(`structures/sources/${acc}.json`).features;
    for (const annotation of annotations.filter(f => f.type === 'Modified residue')) {
      const chemicalName = annotation.description.split(';')[0];
      const found = index[acc].filter(f => f.keywords.includes(chemicalName) &&
        f.spans.length === 1 && f.spans[0].start === bounds(annotation).start);
      assert.equal(found.length, 1, `${acc} ${chemicalName} ${bounds(annotation).start}`);
      assert.deepEqual(found[0].spans, [bounds(annotation)]);
      if (annotation.evidences.some(e => e.evidenceCode === 'ECO:0000250')) {
        assert.match(found[0].description, /by similarity/);
      }
    }
    for (const annotation of annotations.filter(f => f.type === 'Site')) {
      const f = byId(acc, `uniprot-${acc.toLowerCase()}-site-${bounds(annotation).start}`);
      assert.deepEqual(f.spans, [bounds(annotation)]);
      assert.equal(f.description.includes('histamine'), annotation.description.includes('histamine'));
      assert.equal(f.description.includes('His64'), annotation.description.includes('H-64'));
    }
  }
});
