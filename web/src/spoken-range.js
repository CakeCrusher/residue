const units =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
    ' ',
  );
const tens = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};
const amino = {
  alanine: 'A',
  arginine: 'R',
  asparagine: 'N',
  aspartate: 'D',
  cysteine: 'C',
  glutamate: 'E',
  glutamine: 'Q',
  glycine: 'G',
  histidine: 'H',
  isoleucine: 'I',
  leucine: 'L',
  lysine: 'K',
  methionine: 'M',
  phenylalanine: 'F',
  proline: 'P',
  serine: 'S',
  threonine: 'T',
  tryptophan: 'W',
  tyrosine: 'Y',
  valine: 'V',
  ala: 'A',
  arg: 'R',
  asn: 'N',
  asp: 'D',
  cys: 'C',
  glu: 'E',
  gln: 'Q',
  gly: 'G',
  his: 'H',
  ile: 'I',
  leu: 'L',
  lys: 'K',
  met: 'M',
  phe: 'F',
  pro: 'P',
  ser: 'S',
  thr: 'T',
  trp: 'W',
  tyr: 'Y',
  val: 'V',
};
const countWords = [...units, ...Object.keys(tens), 'hundred'];
const cardinal = new RegExp(
  '\\b(?:' + countWords.join('|') + ')(?:[ -]+(?:' + countWords.join('|') + '))*\\b',
  'gi',
);
function digits(text) {
  return text
    .toLowerCase()
    .replace(/hundred and (?=(?:[a-z]+))/g, 'hundred ')
    .replace(cardinal, (phrase) => {
      let value = 0;
      for (const word of phrase.split(/[ -]+/))
        value =
          word === 'hundred'
            ? Math.max(1, value) * 100
            : value + (tens[word] ?? units.indexOf(word));
      return String(value);
    });
}
const identities = new RegExp('\\b(' + Object.keys(amino).join('|') + ')\\s*(\\d+)\\b', 'g');
export function requestedRanges(question, sequence) {
  const t = digits(question).replace(/[–—]/g, '-');
  const ids = [...t.matchAll(identities)];
  const shortIdentity = /\b([acdefghiklmnpqrstvwy])(\d+)\b/g;
  const named = [...t.matchAll(shortIdentity)];
  const cue =
    /\b(?:residues?|positions?|amino acids?|sequence numbers?)\s*(?:number[s]?\s*)?(?:[a-z]{1,4}\s*)?\d|\bfrom \d+ (?:to|through|until) \d+|\b\d+\s*(?:through|to|-)\s*\d+/.exec(
      t,
    );
  if (!cue && !ids.length && !named.length) return null;
  const start = Math.min(
    cue?.index ?? Infinity,
    ids[0]?.index ?? Infinity,
    named[0]?.index ?? Infinity,
  );
  const region = t
    .slice(Number.isFinite(start) ? start : 0)
    .split(/[.!?;]/, 1)[0]
    .replace(identities, '$2')
    .replace(shortIdentity, '$2')
    .replace(/(\d\s+(?:to|through|until)\s+)(?:residue|position|amino acid)\s+(?=\d)/g, '$1');
  const found = Array.from(
    region.matchAll(
      /(?<![a-z0-9])(\d+)(?![a-z0-9])(?:\s*(?:to|through|until|-)\s*(\d+)(?![a-z0-9]))?/g,
    ),
    (m) => ({ start: +m[1], end: +(m[2] ?? m[1]) }),
  );
  if (!found.length) return null;
  if (found.some((s) => s.start < 1 || s.end < s.start || s.end > sequence.length))
    return {
      error: `This sequence runs from residue 1 to ${sequence.length}. Which positions would you like to see?`,
    };
  const mismatches = [
    ...ids.map((x) => [amino[x[1]], +x[2]]),
    ...named.map((x) => [x[1].toUpperCase(), +x[2]]),
  ].filter(([aa, n]) => sequence[n - 1] !== aa);
  if (mismatches.length) {
    const [aa, n] = mismatches[0];
    return {
      error: `Position ${n} is ${sequence[n - 1]} in this reference sequence. I can show you residue ${n} by its number.`,
    };
  }
  const spans = [];
  for (const s of found.sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = spans.at(-1);
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else spans.push(s);
  }
  return { spans };
}
