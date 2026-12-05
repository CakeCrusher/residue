const coordinates = 'uniprot_1_based_inclusive';

export function checkedSpans(data, length) {
  if (!Array.isArray(data) || data.length > length) throw new Error('Invalid span count');
  const spans = [];
  let lastEnd = 0;
  for (const s of data) {
    if (
      !s ||
      !Number.isInteger(s.start) ||
      !Number.isInteger(s.end) ||
      s.start <= lastEnd ||
      s.end < s.start ||
      s.end > length
    )
      throw new Error('Invalid residue coordinates');
    spans.push({ start: s.start, end: s.end });
    lastEnd = s.end;
  }
  return spans;
}

async function callModel(env, request, timeout) {
  if (!env.TUNED_URL || !env.TUNED_SECRET) throw new Error('Sequence model unavailable');
  const endpoint = new URL(env.TUNED_URL);
  if (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.modal.run'))
    throw new Error('Invalid sequence model address');
  return fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(timeout),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.TUNED_SECRET}` },
    body: JSON.stringify(request),
  });
}

export async function preparePrediction(env, protein_id) {
  const response = await callModel(env, { protein_id, prepare: true }, 15000);
  await response.body?.cancel();
  if (!response.ok) throw new Error('Model preparation is unavailable');
}

export async function tunedPrediction(env, { protein, latest }, visual = false) {
  const request = { protein_id: protein.id, sequence: protein.sequence, question: latest.text };
  if (visual) request.visual = true;
  const response = await callModel(env, request, 75000);
  if (!response.ok) throw new Error('Sequence model unavailable');
  const out = await response.json();
  if (out.protein_id !== protein.id || out.coordinate_system !== coordinates)
    throw new Error('Invalid sequence model response');
  const spans = checkedSpans(out.spans, protein.sequence.length);
  return {
    protein_id: protein.id,
    coordinate_system: coordinates,
    model_version: typeof out.model_version === 'string' ? out.model_version : null,
    selection: out.selection === 'best_available' ? 'best_available' : 'standard',
    spans,
    localizer: 'tuned-flash',
    feature: null,
    confidence: null,
    grounding: 'sequence_prediction',
    reply: spans.length
      ? 'The sequence model selected these residues for your question.'
      : 'The sequence model returned no residues for this question.',
  };
}
