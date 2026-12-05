import library from '../src/regions.data.json' with { type: 'json' };
import { checkedSpans } from './predict.js';
const range = (spans) =>
  spans.map((s) => (s.start === s.end ? s.start : s.start + '–' + s.end)).join(', ');
const size = (spans) => spans.reduce((n, s) => n + s.end - s.start + 1, 0);
const overlap = (s, t) => Math.max(0, Math.min(s.end, t.end) - Math.max(s.start, t.start) + 1);
const kinds = new Set([
  'Domain',
  'Region',
  'Motif',
  'Binding site',
  'Active site',
  'Modified residue',
  'Helix',
  'Beta strand',
  'Turn',
  'Peptide',
  'Signal',
  'Propeptide',
  'Repeat',
]);
async function record(url) {
  try {
    const r = await fetch(url, {
      signal: AbortSignal.timeout(3000),
      cf: { cacheEverything: true, cacheTtl: 86400 },
    });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}
export async function researchSite(protein, input) {
  const spans = checkedSpans(input, protein.sequence.length);
  if (!spans.length) throw new RangeError('Specify residues for this protein.');
  const uniprot = 'https://www.uniprot.org/uniprotkb/' + protein.id + '/entry#sequence-features';
  const pdb = 'https://www.rcsb.org/structure/' + protein.pdb;
  const [entry, structure] = await Promise.all([
    record('https://rest.uniprot.org/uniprotkb/' + protein.id + '.json'),
    record('https://data.rcsb.org/rest/v1/core/entry/' + protein.pdb),
  ]);
  const valid =
    entry?.primaryAccession === protein.id && entry?.sequence?.value === protein.sequence;
  const live = valid
    ? (entry.features || [])
        .filter(
          (f) =>
            kinds.has(f.type) &&
            f.location?.start?.modifier === 'EXACT' &&
            f.location?.end?.modifier === 'EXACT',
        )
        .map((f) => ({
          label: [f.type, f.description || f.ligand?.name].filter(Boolean).join(' · '),
          spans: [{ start: f.location.start.value, end: f.location.end.value }],
          sourceUrl: uniprot,
          live: true,
        }))
    : [];
  const local = [...protein.features, ...library[protein.id]];
  const hits = [...live, ...local]
    .filter((f) => size(f.spans) < protein.sequence.length * 0.85)
    .map((f) => {
      const n = spans.reduce((v, s) => v + f.spans.reduce((a, t) => a + overlap(s, t), 0), 0);
      return { f, n, score: n / Math.sqrt(size(f.spans) * size(spans)) };
    })
    .filter((x) => x.n > 0)
    .sort((a, b) => b.score - a.score || Number(!!b.f.live) - Number(!!a.f.live));
  const evidence = [],
    seen = new Set();
  for (const { f, n } of hits) {
    const key = range(f.spans);
    if (seen.has(key)) continue;
    seen.add(key);
    evidence.push({
      label: f.label,
      spans: f.spans,
      overlap: n,
      annotated_residues: size(f.spans),
      source_url: f.sourceUrl,
      description: f.description || null,
    });
    if (evidence.length === 2) break;
  }
  const measured = spans.reduce(
    (v, s) => v + protein.observedSpans.reduce((a, t) => a + overlap(s, t), 0),
    0,
  );
  const findings = evidence
    .map(
      (f) =>
        f.label +
        ' at ' +
        range(f.spans) +
        ' (' +
        f.overlap +
        ' selected ' +
        (f.overlap === 1 ? 'residue' : 'residues') +
        ' in common)',
    )
    .join('. ');
  const sources = [
    { label: 'UniProt ' + protein.id, url: uniprot },
    { label: 'RCSB ' + protein.pdb, url: pdb },
  ];
  const citation = structure?.rcsb_primary_citation;
  if (
    typeof citation?.pdbx_database_id_DOI === 'string' &&
    /^10\.\d{4,9}\/[\w./():-]+$/i.test(citation.pdbx_database_id_DOI)
  )
    sources.push({
      label: 'Structure paper',
      url: 'https://doi.org/' + citation.pdbx_database_id_DOI,
    });
  const reference = evidence[0]?.label.toLowerCase() || '';
  const meaning = reference.includes('beta strand')
    ? ' A beta strand is a stretched segment of the backbone that can form part of a sheet.'
    : reference.includes('helix')
      ? ' A helix is a coiled section of the protein backbone.'
      : reference.includes('binding')
        ? ' A binding annotation identifies residues observed or assigned to contact a partner.'
        : reference.includes('turn')
          ? ' A turn changes the direction of the backbone over a few residues.'
          : '';
  const summary =
    (findings
      ? 'The records overlap this selection at ' + findings + '. '
      : 'The checked records give no specific feature assignment for these residues. ') +
    measured +
    ' of ' +
    size(spans) +
    ' selected residues have measured coordinates in ' +
    protein.pdb +
    '.' +
    meaning;
  const shortFindings = evidence.map((f) => {
    const label = f.label.split(' · ')[0];
    if (f.spans.length > 2) return label + ' (' + f.spans.length + ' intervals)';
    return label.includes(range(f.spans)) ? label : label + ' (' + range(f.spans) + ')';
  });
  const total = size(spans);
  const coverage =
    total === 1
      ? (measured
          ? 'This residue has measured coordinates in '
          : 'This residue has no measured coordinates in ') +
        protein.pdb +
        '.'
      : measured === total
        ? `All ${total} selected residues have measured coordinates in ${protein.pdb}.`
        : `${protein.pdb} has measured coordinates for ${measured} of the ${total} selected residues.`;
  const displaySummary =
    (shortFindings.length
      ? 'This selection overlaps ' + shortFindings.join(' and ') + '. '
      : 'The checked records have no feature assigned to this selection. ') + coverage;
  return {
    protein_id: protein.id,
    coordinate_system: 'uniprot_1_based_inclusive',
    spans,
    summary,
    display_summary: displaySummary,
    selected_residues: total,
    coverage,
    evidence,
    sources,
    uniprot: valid ? 'live' : 'local_snapshot',
    rcsb: structure?.rcsb_id === protein.pdb ? 'live' : 'local_snapshot',
  };
}
