// A named ligand has to appear in the selected record. A nearby metal or a
// generic substrate site does not establish a measurement for another ligand.
const terms = [
  /\b(?:ATP|adenosine triphosphate)\b/i,
  /\b(?:ADP|adenosine diphosphate)\b/i,
  /\b(?:GTP|guanosine triphosphate)\b/i,
  /\bglucose\b/i,
  /\blactose\b/i,
  /\bmaltose\b/i,
  /\bsucrose\b/i,
  /\b(?:zinc|Zn(?:²⁺|2\+)?)(?![a-z])/i,
  /\bcalcium\b|\bCa(?:²⁺|2\+)/i,
  /\b(?:magnesium|Mg(?:²⁺|2\+))\b/i,
  /\b(?:iron|heme|haem)\b/i,
  /\b(?:copper|Cu(?:²⁺|2\+))\b/i,
  /\b(?:nickel|manganese|cobalt)\b/i,
  /\b(?:RNA|DNA)\b/i,
];

export function supportsLigand(question, feature) {
  if (!feature) return false;
  const evidence = [feature.label, feature.description, ...feature.questions].join(' ');
  // Limit the check to the latest clause so the guide can move between sites.
  const clause =
    question
      .trim()
      .split(/[.!?](?:\s+|$)/)
      .filter(Boolean)
      .at(-1) ?? question;
  const normalized = clause
    .toLowerCase()
    .replace(/\b(?:like|um+|uh+)\b[ ,]*/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\bzn(?:2\+?|²⁺)?(?![a-z])/g, 'zinc')
    .replace(/\bca(?:2\+|²⁺)/g, 'calcium')
    .replace(/\bmg(?:2\+|²⁺)/g, 'magnesium');
  const partners = [
    normalized.match(
      /\b(?:binds?|coordinates?|chelates?|docks?)\s+(?:to\s+)?(?:(?:a|an|the)\s+)?([a-z][a-z0-9-]*)/,
    )?.[1],
    normalized.match(/\b([a-z][a-z0-9]*)[- ]binding (?:pockets?|sites?|residues?|regions?)/)?.[1],
    normalized.match(/\b(?:pocket|binding site) (?:for|of) (?:the |a |an )?([a-z][a-z0-9-]*)/)?.[1],
    normalized.match(/\b(?:does|would|can) ([a-z][a-z0-9-]*) (?:bind|dock|attach)\s*[?!.]*$/)?.[1],
  ].filter(Boolean);
  const reference = new Set([
    'it',
    'them',
    'here',
    'there',
    'together',
    'directly',
    'inside',
    'in',
    'at',
    'on',
    'near',
    'with',
    'where',
    'each',
    'this',
    'that',
    'these',
    'those',
    'metal',
    'ion',
    'ligand',
    'substrate',
    'protein',
    'molecule',
    'calcium',
    'zinc',
    'the',
    'a',
    'an',
    'which',
    'what',
    'all',
    'both',
    'four',
    'three',
    'two',
    'one',
    'its',
    'their',
    'other',
    'some',
    'another',
    'new',
    'any',
  ]);
  if (
    partners.some((partner) => !reference.has(partner) && !evidence.toLowerCase().includes(partner))
  )
    return false;
  return terms.every((term) => !term.test(clause) || term.test(evidence));
}
