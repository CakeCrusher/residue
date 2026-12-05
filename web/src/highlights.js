// Spoken names and screen swatches belong to the same selection as its coordinates.
const palette = [
  ['blue', '#58abff'], ['orange', '#ff9952'], ['purple', '#b18bff'],
  ['lime', '#a5de53'], ['pink', '#fe83ad'], ['teal', '#2ac9b4'],
  ['yellow', '#f5d449'], ['red', '#f36464'], ['sky blue', '#88d9ff'],
  ['mint', '#92e9b0'], ['lavender', '#dcc0ff'], ['peach', '#ffc6a3'],
];
const colorWords = new RegExp('\\b(?:' + palette.map(([name]) => name).sort((a, b) => b.length - a.length).join('|') + ')\\b', 'gi');

export function mentionedHighlights(text, highlights = []) {
  const names = new Set();
  for (const match of text.toLowerCase().matchAll(colorWords)) {
    const before = text.slice(0, match.index), after = text.slice(match.index + match[0].length);
    const namedPart = /^\s+(?:stretch(?:es)?|patch(?:es)?|helix|helices|(?:one|part|strand|loop|bit|piece|section|segment|region|highlight|residue)s?)\b/i.test(after);
    const bare = /(?:^|\b(?:the|this|that|in|at|about|and|versus|with|compare))\s*$/i.test(before) &&
      /^(?:\s*$|\s*(?:[?.!,]|\b(?:one|and|versus|does|is|are|at)\b))/i.test(after);
    if (namedPart || bare) names.add(match[0]);
  }
  return highlights.filter(row => names.has(row.color));
}

export function assignHighlights(spans, previous = []) {
  const slots = Array(spans.length).fill(null);
  const used = new Set();
  const candidates = [];
  for (const [i, span] of spans.entries()) {
    for (const old of previous) {
      const overlap = Math.min(span.end, old.end) - Math.max(span.start, old.start) + 1;
      if (overlap <= 0) continue;
      const union = Math.max(span.end, old.end) - Math.min(span.start, old.start) + 1;
      if (overlap / union >= .4) candidates.push({i, slot:old.slot, score:overlap / union});
    }
  }
  // An insertion or a small offset refinement must not relabel an existing stretch.
  for (const {i, slot} of candidates.sort((a, b) => b.score - a.score)) {
    if (slots[i] !== null || used.has(slot)) continue;
    slots[i] = slot;
    used.add(slot);
  }
  let next = 0;
  for (let i = 0; i < slots.length; i++) {
    if (slots[i] !== null) continue;
    while (used.has(next)) next++;
    slots[i] = next;
    used.add(next++);
  }
  return colorRanges(spans, slots);
}

export function colorRanges(spans, slots) {
  const counts = new Map();
  const rows = spans.map(({start, end}, i) => {
    const slot = slots[i];
    const [color, hex] = palette[slot % palette.length];
    counts.set(color, (counts.get(color) || 0) + 1);
    return {start, end, slot, color, hex};
  });
  // Very large selections reuse hues. Pair the hue with its position in speech.
  return rows.map(row => ({...row, cue:counts.get(row.color) > 1 ? row.color + ' at ' + row.start : row.color}));
}

export function highlightContext(protein, highlights) {
  return highlights.map(({start, end, color, cue}) => {
    const observed = (protein.observedSpans || []).reduce((n, span) =>
      n + Math.max(0, Math.min(end, span.end) - Math.max(start, span.start) + 1), 0);
    return {start, end, color, ...(cue !== color ? {cue} : {}),
      visible:observed === 0 ? 'sequence only' : observed === end - start + 1 ? '3D and sequence' : 'partly in 3D'};
  });
}
