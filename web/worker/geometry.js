import gfp from '../public/structures/1gfl.json' with { type: 'json' };
import insulin from '../public/structures/1mso.json' with { type: 'json' };
import calmodulin from '../public/structures/1cll.json' with { type: 'json' };
import anhydrase from '../public/structures/2cba.json' with { type: 'json' };
import { proteins } from '../src/catalog.js';
import { requestedRanges } from '../src/spoken-range.js';

// The asset rows start with canonical position, author position, secondary structure and CA xyz.
const structures = new Map();
for (const asset of [gfp, insulin, calmodulin, anhydrase]) {
  const reference = proteins.find((p) => p.id === asset.accession && p.pdb === asset.pdb);
  const points = new Map();
  for (const chain of asset.chains) {
    for (const segment of chain.segments) {
      for (const [position, , , x, y, z] of segment) {
        points.set(position, { position, chain: chain.id, segment, x, y, z });
      }
    }
  }
  structures.set(reference.id, { reference, points, chainCount: asset.chains.length });
}

const small =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
    ' ',
  );
const tens = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');

function underHundred(text) {
  const unit = small.indexOf(text);
  if (unit >= 0) return unit;
  const [ten, one, extra] = text.split(' ');
  const decade = tens.indexOf(ten);
  if (decade < 0 || extra) return null;
  if (!one) return (decade + 2) * 10;
  const digit = small.indexOf(one);
  return digit > 0 && digit < 10 ? (decade + 2) * 10 + digit : null;
}

function wholeNumber(text) {
  if (/^\d+$/.test(text)) return Number(text);
  const hundred =
    /^(?:(a|one|two|three|four|five|six|seven|eight|nine) )?hundred(?: (?:and )?(.+))?$/.exec(text);
  if (hundred) {
    const rest = hundred[2] ? underHundred(hundred[2]) : 0;
    return rest === null ? null : 100 * Math.max(1, small.indexOf(hundred[1])) + rest;
  }
  // Voice shorthand such as "one nineteen" and "two oh three".
  const short = /^(one|two) (?:(oh|zero) )?(.+)$/.exec(text);
  if (short) {
    const rest = underHundred(short[3]);
    if (rest !== null && (short[2] ? rest < 10 : rest >= 10))
      return 100 * small.indexOf(short[1]) + rest;
  }
  return underHundred(text);
}

function numberValue(text) {
  if (/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) return Number(text);
  text = text.replace(/(?<=[a-z])-(?=[a-z])/g, ' ');
  const negative = /^(?:negative|minus) /.test(text);
  if (negative) text = text.slice(text.indexOf(' ') + 1);
  let value;
  if (text.endsWith(' and a half')) {
    const whole = wholeNumber(text.replace(/ and a half$/, ''));
    if (whole !== null) value = whole + 0.5;
  } else if (text.includes('point ')) {
    const decimal = /^(?:(.+) )?point (.+)$/.exec(text);
    if (!decimal) return null;
    const whole = decimal[1] ? wholeNumber(decimal[1]) : 0;
    const fraction = decimal[2]
      .split(' ')
      .map((word) => (/^\d$/.test(word) ? +word : small.indexOf(word)));
    if (whole !== null && fraction.every((n) => n >= 0 && n <= 9))
      value = Number(whole + '.' + fraction.join(''));
  } else {
    value = wholeNumber(text);
  }
  return value == null ? null : negative ? -value : value;
}

const proteinNames = {
  P42212: ['gfp', 'green fluorescent protein'],
  P01308: ['insulin', 'human insulin'],
  P0DP23: ['calmodulin', 'calmodulin-1', 'human calmodulin'],
  P00918: ['ca ii', '(?:human )?carbonic anhydrase (?:ii|2|two)'],
};

function requestText(question, reference) {
  let text = question
    .normalize('NFC')
    .replace(/(\d)A\b/g, '$1 Å')
    .toLowerCase()
    .trim()
    .replace(/[.!?]+$/, '')
    .replace(/\bwhat['’]s\b/g, 'what is')
    .replace(/ångstr[öo]ms?|angstr[öo]ms?|å/gu, ' angstrom ')
    .replace(/(?:c[- ]?(?:alpha|α)|(?:alpha|α)[- ]carbons?)\b|c[- ]?α/gu, 'c-alpha')
    .replace(/c-alpha\s*(?:[-–—]|-?to-?)\s*c-alpha/g, 'c-alpha')
    .replace(/\b3[- ]d\b/g, '3d')
    .replace(/\s+/g, ' ')
    .trim();
  text = text.replace(/^please[, ]+/, '').replace(/,? please$/, '');
  const names = [
    ...proteinNames[reference.id],
    reference.pdb.toLowerCase(),
    reference.id.toLowerCase(),
  ];
  const contexts = [
    ...names,
    '3d',
    'three dimensions',
    'space',
    '(?:this|the) (?:folded |crystal )?(?:structure|protein)',
  ];
  const context = '(?:' + contexts.join('|') + ')';
  const prefix = new RegExp('^(?:in|for) ' + context + ',? ');
  const suffix = new RegExp(
    '(?:,? in ' + context + '| in angstrom| (?:using|between) (?:the |their )?c-alpha atoms?)$',
  );
  const spatialContext =
    prefix.test(text) || suffix.test(text) || /\b(?:c-alpha|angstrom|3d|spatial)\b/.test(text);
  text = text
    .replace(prefix, '')
    .replace(suffix, '')
    .replace(/^(?:can|could|would) you (?:please )?/, '')
    .replace(/^(?:tell me|show me|measure) (?=(?:how|which|what) )/, '');
  return { text, spatialContext };
}

const atomPrefix = /^(?:the )?c-alpha(?: atoms?)? (?:of|at|in|on|for) /;
const residuePrefix =
  /^(?:the )?(?:(?:canonical|uniprot) )?(?:residues?|positions?|amino acids?|sites?)(?: numbers?)?(?: +|(?=\d))/;

function readAnchor(text, sequence) {
  let chain;
  const atom = atomPrefix.test(text);
  text = text.replace(atomPrefix, '');
  const before = /^chain ([a-z]) /.exec(text);
  const after = /(?: (?:in |on |of )?chain ([a-z])| \(chain ([a-z])\))$/.exec(text);
  if (before && after) return null;
  if (before) {
    chain = before[1];
    text = text.slice(before[0].length);
  }
  if (after) {
    chain = after[1] || after[2];
    text = text.slice(0, after.index);
  }
  const noun = residuePrefix.exec(text);
  if (noun) text = text.slice(noun[0].length);
  let position = numberValue(text);
  let named = null;
  if (position === null) {
    // Reuse the viewer's canonical amino-acid names, abbreviations and identity check.
    const identity = /^([a-z]+)(?: +|(?=\d))(.+)$/.exec(text);
    if (!identity) return null;
    position = numberValue(identity[2].trim());
    if (!Number.isSafeInteger(position) || position < 0) return null;
    named = requestedRanges(identity[1] + position, sequence);
    if (!named) return null;
  }
  return {
    position,
    chain: chain?.toUpperCase(),
    error: named?.error,
    explicit: Boolean(noun || atom || chain || named),
    plural: Boolean(noun && /\b(?:residues|positions|amino acids|sites)\b/.test(noun[0])),
    trailingChainOnly: Boolean(after && !noun),
  };
}

// Match whole visitor utterances. Residue mentions inside explanations, quotes or extra
// clauses never become a camera selection. "and" may also belong to a spoken hundred.
const distanceNoun =
  /^(?:(?:what is|measure|calculate|find|show(?: me)?|give me|tell me) (?:the )?)?(?:(?:measured|3d|spatial|straight[- ]line|c-alpha) )*(?:distance|separation)(?: in angstrom)? (between|from) (.+)$/;
function distanceRequest(text, sequence, spatialContext) {
  const noun = distanceNoun.exec(text);
  let phrase, connector;
  if (noun) {
    phrase = noun[2];
    connector = noun[1] === 'from' ? 'to' : 'and';
  } else {
    const pair =
      /^(?:how (?:far apart|close together|close) are|how far are|how many angstrom (?:apart are|separate|are there between|are between|are)) (.+)$/.exec(
        text,
      ) || /^how (?:far apart|close together) (.+) are$/.exec(text);
    const fromTo = /^how far is it from (.+)$/.exec(text);
    const from = /^how (far|close) is (.+)$/.exec(text);
    if (pair) {
      phrase = pair[1].replace(/ (?:apart|from each other|to each other)$/, '');
      connector = 'and';
    } else if (fromTo) {
      phrase = fromTo[1];
      connector = 'to';
    } else if (from) {
      phrase = from[2];
      connector = from[1] === 'far' ? 'from' : 'to';
    } else return null;
  }
  if (connector === 'and' && readAnchor(phrase, sequence)) return null;
  const parts = phrase.split(' ' + connector + ' ');
  const candidates = [];
  for (let i = 1; i < parts.length; i++) {
    const left = readAnchor(parts.slice(0, i).join(' ' + connector + ' '), sequence);
    const right = readAnchor(parts.slice(i).join(' ' + connector + ' '), sequence);
    if (!left || !right || !(spatialContext || left.explicit || right.explicit)) continue;
    // "Chain B residues 31 and 96" and "residues 31 and 96 in chain B"
    // qualify both members of the shared plural noun phrase.
    if (left.plural && left.chain && !right.chain) right.chain = left.chain;
    if (left.plural && !left.chain && right.trailingChainOnly) left.chain = right.chain;
    candidates.push([left, right]);
  }
  return candidates.length === 1 ? candidates[0] : null;
}

const neighborhoodLeads = [
  /^(?:which|what|how many) (?:other )?(?:residues|amino acids|positions|neighbors)(?: (?:are|lie|fall|sit)(?: located)?)?$/,
  /^what (?:is|lies|falls)$/,
  /^are there (?:any |other )*residues$/,
  /^(?:show(?: me)?|find|highlight|select|list|identify)(?: (?:all |the |other )*(?:residues|amino acids|positions|neighbors|everything)(?: that (?:are|lie|fall))?)?$/,
  /^(?:residues|neighbors)$/,
];
const radiusWithUnit = /^(?:(?:a |the )?radius of |a )?(.+?)[ -]+(?:angstrom|a)(?: radius)?$/;
const anchorFirst =
  /^(?:(?:what is|(?:which|what) residues (?:are|lie)) (?:near|around)|(?:show(?: me)?|list|find|highlight) (?:the )?(?:residues (?:near|around)|neighbors of)) (.+?),?$/;
function neighborhoodRequest(text, sequence, spatialContext) {
  const include =
    /,? (?:including|include) (?:the )?(?:anchor(?: residue)?|center|central residue)(?: itself)?$/.exec(
      text,
    );
  const within = /^(?:(.+?) )?within (.+)$/.exec(text.slice(0, include?.index));
  if (!within) return null;
  const lead = within[1] || '';
  let quantity, center;
  if (!lead || neighborhoodLeads.some((pattern) => pattern.test(lead))) {
    const relative = /^(.+?(?:angstrom|\ba)(?: radius)?) (?:of|from|around) (.+)$/.exec(within[2]);
    if (!relative) return null;
    [, quantity, center] = relative;
  } else {
    const first = anchorFirst.exec(lead);
    if (!first) return null;
    center = first[1];
    quantity = within[2];
  }
  const measure = radiusWithUnit.exec(quantity);
  if (!measure) return null;
  // Large and small decimal radii can also appear in scientific notation in history IDs.
  const radius = /^\d+(?:\.\d+)?e[+-]?\d+$/.test(measure[1])
    ? Number(measure[1])
    : numberValue(measure[1]);
  const anchor = readAnchor(center, sequence);
  if (radius === null || !anchor || anchor.plural) return null;
  if (!(spatialContext || anchor.explicit || /residues|amino acids|positions/.test(lead)))
    return null;
  return { anchor, radius, includeAnchor: Boolean(include) };
}

const empty = (description) => ({ spans: [], description });

// The worker's UI wrapper reads these two fields directly for history and drawing.
// The public selection serializes to spans, label, description and sourceUrl.
function withViewerMeasurement(selection, id, measurement) {
  return Object.defineProperties(selection, {
    id: { value: id },
    measurement: { value: measurement },
  });
}

export function measurementById(protein, id) {
  if (typeof id !== 'string' || id.length > 60) return null;
  const pair = /^distance-(\d+)-(\d+)$/.exec(id);
  const neighbors = /^near-(\d+)-(\d+(?:\.\d+)?(?:e[+-]?\d+)?)(-center)?$/.exec(id);
  const question = pair
    ? `How far apart are residues ${pair[1]} and ${pair[2]}?`
    : neighbors
      ? `Which residues are within ${neighbors[2]} angstroms of residue ${neighbors[1]}${neighbors[3] ? ', including the anchor' : ''}?`
      : null;
  const result = question && spatialSelection(protein, question);
  return result?.spans.length ? result : null;
}
const singleton = (position) => ({ start: position, end: position });
function distance(a, b) {
  // The assets store hundredths of an angstrom. Integer differences keep a residue
  // exactly on a decimal radius inside the sphere, even for negative coordinates.
  const dx = Math.round((a.x - b.x) * 100);
  const dy = Math.round((a.y - b.y) * 100);
  const dz = Math.round((a.z - b.z) * 100);
  return Math.sqrt(dx * dx + dy * dy + dz * dz) / 100;
}
const siteName = (point) => `residue ${point.position} (chain ${point.chain})`;

function validate(anchor, { reference, points }) {
  const { position, chain } = anchor;
  if (!Number.isSafeInteger(position) || position < 1 || position > reference.sequence.length)
    return `Use a whole canonical UniProt ${reference.id} position from 1 to ${reference.sequence.length}.`;
  if (anchor.error) return anchor.error;
  const point = points.get(position);
  if (!point)
    return `PDB ${reference.pdb} has no measured C-alpha for canonical UniProt ${reference.id} residue ${position}.`;
  if (chain && point.chain !== chain)
    return `Canonical UniProt ${reference.id} residue ${position} maps to chain ${point.chain} in PDB ${reference.pdb}. Use canonical positions for each chain.`;
  return null;
}

function neighborSpans(neighbors) {
  const spans = [];
  let previous;
  for (const point of neighbors.sort((a, b) => a.position - b.position)) {
    if (previous && point.segment === previous.segment && point.position === previous.position + 1)
      spans.at(-1).end = point.position;
    else spans.push(singleton(point.position));
    previous = point;
  }
  return spans;
}

export function spatialSelection(protein, question) {
  const structure = structures.get(typeof protein === 'string' ? protein : protein?.id);
  if (!structure || typeof question !== 'string' || question.length > 720) return null;
  const { reference, points } = structure;
  if (
    (protein.sequence != null && protein.sequence !== reference.sequence) ||
    (protein.pdb != null && protein.pdb !== reference.pdb)
  )
    return null;
  const { text, spatialContext } = requestText(question, reference);
  const pair = distanceRequest(text, reference.sequence, spatialContext);
  const neighborhood = pair ? null : neighborhoodRequest(text, reference.sequence, spatialContext);
  if (!pair && !neighborhood) return null;
  for (const anchor of pair || [neighborhood.anchor]) {
    const error = validate(anchor, structure);
    if (error) return empty(error);
  }
  const sourceUrl = 'https://www.rcsb.org/structure/' + reference.pdb;
  const numbering = `Positions use 1-based canonical UniProt ${reference.id} numbering. Binding or causation requires separate evidence.`;
  if (pair) {
    const [a, b] = pair.map((anchor) => points.get(anchor.position));
    if (a === b)
      return empty('Choose two distinct canonical residues for a distance between anchors.');
    const angstroms = distance(a, b).toFixed(1);
    return withViewerMeasurement(
      {
        spans: [a.position, b.position].sort((x, y) => x - y).map(singleton),
        label: `C-alpha distance between residues ${a.position} and ${b.position}`,
        description: `In PDB ${reference.pdb}, the straight-line distance between the measured C-alpha atoms of ${siteName(a)} and ${siteName(b)} is ${angstroms} Å. ${numbering}`,
        sourceUrl,
      },
      `distance-${a.position}-${b.position}`,
      {
        kind: 'distance',
        positions: [a.position, b.position],
        angstroms: Number(angstroms),
      },
    );
  }
  const { radius, includeAnchor } = neighborhood;
  if (!Number.isFinite(radius) || radius <= 0)
    return empty('Use a positive, finite radius in angstroms.');
  const anchor = points.get(neighborhood.anchor.position);
  const neighbors = [];
  let nearest;
  for (const point of points.values()) {
    if (point === anchor) continue;
    const separation = distance(point, anchor);
    if (separation <= radius) {
      neighbors.push(point);
      if (!nearest || separation < nearest.separation) nearest = { point, separation };
    }
  }
  const count = neighbors.length;
  let description = `In PDB ${reference.pdb}, ${count} other measured ${count === 1 ? 'residue lies' : 'residues lie'} within ${radius} Å of ${siteName(anchor)} by straight-line C-alpha distance.`;
  if (structure.chainCount > 1) description += ' The search covers both displayed chains.';
  if (nearest)
    description += ` The nearest is ${siteName(nearest.point)} at ${nearest.separation.toFixed(1)} Å.`;
  const spans = neighborSpans(neighbors);
  if (includeAnchor) {
    spans.push(singleton(anchor.position));
    spans.sort((a, b) => a.start - b.start);
    description += ' The anchor is highlighted separately at 0.0 Å.';
  } else description += ' The selection excludes the anchor.';
  description += ' ' + numbering;
  if (!spans.length) return empty(description);
  return withViewerMeasurement(
    {
      spans,
      label: `Residues within ${radius} Å of ${anchor.position}`,
      description,
      sourceUrl,
    },
    `near-${anchor.position}-${radius}${includeAnchor ? '-center' : ''}`,
    {
      kind: 'neighbors',
      anchor: anchor.position,
      radius,
    },
  );
}
