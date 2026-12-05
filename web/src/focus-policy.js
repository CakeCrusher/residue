export const statementEnded = (text, final) => final || /[.!?…][”’"')\]]*\s*$/.test(text);

// Jev estimates whether the speaker is moving to a different subject. This is
// a camera decision, independent of the biological accuracy of the offsets.
export function switchThreshold(role, sameUtterance, ageMs, previousStrength) {
  const floor = role === 'guide' ? .72 : sameUtterance ? .65 : .36;
  const margin = role === 'guide' ? .12 : sameUtterance ? .08 : 0;
  const fresh = Math.min(.99, Math.max(.94, previousStrength + margin));
  const weight = Math.exp(-Math.max(0, ageMs - 1500) / 6000);
  return floor + (fresh - floor) * weight;
}

export function overlapRatio(a, b) {
  let i = 0, j = 0, overlap = 0;
  const size = spans => spans.reduce((n, s) => n + s.end - s.start + 1, 0);
  while (i < a.length && j < b.length) {
    const x = a[i], y = b[j];
    overlap += Math.max(0, Math.min(x.end, y.end) - Math.max(x.start, y.start) + 1);
    if (x.end <= y.end) i++;
    else j++;
  }
  return overlap / (size(a) + size(b) - overlap || 1);
}
