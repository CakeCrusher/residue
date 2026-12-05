import { supportsLigand } from './ligands.js';
import { tunedPrediction } from './predict.js';
import { proteins } from '../src/catalog.js';

export const PINNED_MODEL = '@cf/cloudflare/clairic-flash';
export const catalogById = new Map(proteins.map((p) => [p.id, p]));
export const coordinateSystem = 'uniprot_1_based_inclusive';
export const formatRanges = (spans) =>
  spans.map(({ start, end }) => (start === end ? `${start}` : `${start}–${end}`)).join(', ');

const plain = (text) =>
  text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/β/g, ' beta ')
    .replace(/α/g, ' alpha ')
    .replace(/\bzn\s*2\+|\bzn\b/g, 'zinc')
    .replace(/\bca\s*2\+/g, 'calcium')
    .replace(/\bwhat['’]s\b/g, 'what is')
    .replace(/['’]s\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const proteinNames = new Map(
  proteins.map((p) => {
    const shortName = p.name.replace(/^green |(?:[- ]\d+| II)$/gi, '');
    return [p.id, [p.name, p.commonName, shortName].map(plain)];
  }),
);
function replaceProteinName(text, protein, replacement) {
  let phrase = ' ' + text + ' ';
  for (const name of proteinNames.get(protein.id))
    phrase = phrase.replaceAll(' ' + name + ' ', ' ' + replacement + ' ');
  return phrase.trim();
}
const ignored = new Set(
  (
    'a an the this that these those which who what where when why how is are was were be been being does do did doing can could may might will would ' +
    'i my we us our you your me it its they them their there here of off from with and or at in into to for on out as by so if ' +
    'please just actually now kindly really again about more also instead then let s look looking take show showing tell give point find pick ' +
    'see zoom focus highlight explain locate located identify say named called happens happen responsible make makes made gives causes come comes ' +
    'part parts piece section sections stretch stretches segment segments bit bits region regions area spot place site sites position positions residue residues protein proteins molecule molecules structure structural ' +
    'enzyme chain chains amino acid acids side sidechain sidechains view specific particular which one any directly together up down around inside ' +
    'sit sits sitting found lie lies help helps belong belongs get gets hold holds holding held grab grabs grip grips gripping cradle cradles ' +
    'clasp clasps anchor anchors produce produces has have having some supply supplies used use uses but both keep keeps exactly right meant ' +
    'love like know mind someone kind sort within very location thing itself source generates generate originates originate ' +
    'think should start want overview'
  ).split(/\s+/),
);
const aliases = new Map(
  Object.entries({
    glows: 'light',
    glow: 'light',
    glowing: 'light',
    shine: 'light',
    shines: 'light',
    fluorescence: 'light',
    fluorescent: 'light',
    fluoresce: 'light',
    fluoresces: 'light',
    emit: 'light',
    emits: 'light',
    emitting: 'light',
    luminous: 'light',
    color: 'light',
    colour: 'light',
    fluorophore: 'chromophore',
    binds: 'binding',
    bind: 'binding',
    bound: 'binding',
    attaches: 'binding',
    attach: 'binding',
    dock: 'binding',
    docks: 'binding',
    coordinates: 'coordinate',
    coordinated: 'coordinate',
    coordinating: 'coordinate',
    coordination: 'coordinate',
    chelate: 'coordinate',
    chelates: 'coordinate',
    ligate: 'coordinate',
    atom: 'ion',
    cavity: 'pocket',
    ionized: 'ion',
    metallic: 'metal',
    cofactor: 'ion',
    disulphide: 'disulfide',
    disulphides: 'disulfide',
    sulfide: 'disulfide',
    sulphide: 'disulfide',
    hydrogen: 'proton',
    relay: 'shuttle',
    relays: 'shuttle',
    ferries: 'shuttle',
    shuttling: 'shuttle',
    helices: 'helix',
    helical: 'helix',
    hinge: 'central',
    middle: 'central',
    connect: 'join',
    connects: 'join',
    link: 'join',
    links: 'join',
    linked: 'join',
    joined: 'join',
    bridging: 'bridge',
    entire: 'whole',
    complete: 'whole',
    last: 'fourth',
    separates: 'between',
    distant: 'apart',
    lock: 'close',
    closes: 'close',
    shut: 'close',
    touch: 'meet',
    move: 'transfer',
    carries: 'transfer',
    carry: 'transfer',
    passes: 'transfer',
    pass: 'transfer',
    solvent: 'solution',
    enclosing: 'surround',
    surrounding: 'surround',
    wraps: 'wrap',
    outside: 'wall',
    core: 'heart',
    sulfur: 'disulfide',
    sulphur: 'disulfide',
  }),
);
const weak = new Set([
  'binding',
  'pocket',
  'ion',
  'coordinate',
  'active',
  'catalytic',
  'first',
  'long',
  'short',
  'form',
  'between',
  'near',
  'beside',
  'number',
]);
const relationWords = new Set([
  'binding',
  'pocket',
  'coordinate',
  'ion',
  'form',
  'between',
  'near',
  'beside',
  'number',
]);
function terms(text, protein) {
  let phrase = replaceProteinName(plain(text), protein, '');
  phrase = phrase
    .replace(/\bfluorescent barrel\b/g, 'barrel')
    .replace(
      /\b(?:so (?:it|they) can help (?:the|this) reaction|to do (?:that|its) chemistry)$/,
      '',
    )
    .replace(
      /\b(?:holds?|keeps?) ((?:(?:the|its|these|those|two|mature|peptide) )*chains) together\b/g,
      'join $1',
    )
    .replace(
      /\b(?:([ab]) chain|chain ([ab]))\b/g,
      (_, before, after) => (before || after) + 'chain',
    )
    .replace(
      /\b(his|cys|ser|tyr|gly|thr|val)\s*(?=\d)/g,
      (_, aa) =>
        ({
          his: 'histidine',
          cys: 'cysteine',
          ser: 'serine',
          tyr: 'tyrosine',
          gly: 'glycine',
          thr: 'threonine',
          val: 'valine',
        })[aa] + ' ',
    )
    .replace(
      /\b(loop|site|ion)(?: number)? (one|two|three|four|[1-4])\b/g,
      (_, noun, n) =>
        ({
          one: 'first',
          two: 'second',
          three: 'third',
          four: 'fourth',
          1: 'first',
          2: 'second',
          3: 'third',
          4: 'fourth',
        })[n] +
        ' ' +
        noun,
    )
    .replace(
      /\b(1st|2nd|3rd|4th)\b/g,
      (n) => ({ '1st': 'first', '2nd': 'second', '3rd': 'third', '4th': 'fourth' })[n],
    );
  const tokens = phrase
    .trim()
    .split(/\s+/)
    .filter((w) => w && !ignored.has(w))
    .map((w) => {
      const singular = w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w;
      return aliases.get(w) ?? aliases.get(singular) ?? singular;
    });
  return [...new Set(tokens)];
}

const index = new Map(
  proteins.map((protein) => [
    protein.id,
    protein.features.map((feature) => {
      const label = new Set(terms(feature.label, protein));
      const questions = new Set(terms(feature.questions.join(' '), protein));
      const record = new Set([...label, ...questions, ...terms(feature.description, protein)]);
      // The overview explicitly identifies what shelters GFP's chromophore and what joins mature insulin.
      if (feature.id === 'barrel-wall') for (const w of ['shelter', 'protect']) record.add(w);
      if (feature.id === 'disulfides') {
        record.add('mature');
        questions.add('join');
      }
      if (feature.id === 'a-chain') record.add('shorter');
      const anchors = new Set(
        [
          ...label,
          ...questions,
          ...[...record].filter((w) =>
            /^(?:\d+|histidine|cysteine|threonine|serine|tyrosine|glycine|valine|shorter)$/.test(w),
          ),
        ].filter((w) => !weak.has(w)),
      );
      const length = feature.spans.reduce((n, span) => n + span.end - span.start + 1, 0);
      return {
        feature,
        label,
        questions,
        record,
        anchors,
        countWord: ['zero', 'one', 'two', 'three', 'four'][length],
      };
    }),
  ]),
);

// A binding request needs evidence for its partner even when it also names a real structural region.
export function asksAboutBinding(text) {
  const newest = partsOfTurn(text).at(-1) ?? text;
  return /\b(?:bind(?:s|ing)?|bound|pockets?|cavit(?:y|ies)|ligands?|receptors?|coordinat(?:e|es|ed|ing|ion)|chelat(?:e|es|ing)|ligat(?:e|es)|dock(?:s|ing)?|attach(?:es|ed)?)\b/.test(plain(newest));
}

function siteEvidence(protein, text) {
  const phrase = plain(text);
  const rows = index.get(protein.id);
  const literal = rows.find(({ feature }) =>
    [feature.label, ...feature.questions].some((q) => plain(q) === phrase),
  )?.feature;
  if (literal) return { literal, match: literal, candidates: [literal] };
  const query = terms(text, protein);
  const binding = asksAboutBinding(text);
  // Flash may interpret an unfamiliar verb in a paraphrase. The named objects and
  // qualifiers still need support in the same record, even for a confident enum.
  const verb = phrase.match(
    /\b(?:residues|amino acids|side chains|positions|stretches|parts|what) ([a-z]+) (?:the|an?|its|that|this)\b/,
  )?.[1];
  const verbTerms = verb ? terms(verb, protein) : [];
  const ordinal = query.find((w) => /^(?:first|second|third|fourth|fifth|sixth)$/.test(w));
  const ranked = [];
  for (const { feature, label, questions, record, anchors, countWord } of rows) {
    if (!query.some((w) => anchors.has(w))) continue;
    // A ligand must be a documented binding partner. It can also be mentioned as a neighbor.
    if (
      binding &&
      !['binding', 'coordinate', 'ligand'].some((w) => label.has(w) || questions.has(w))
    )
      continue;
    if (
      binding &&
      ['zinc', 'calcium', 'metal'].some(
        (w) => query.includes(w) && !label.has(w) && !questions.has(w),
      )
    )
      continue;
    if (
      protein.id === 'P0DP23' &&
      feature.id.endsWith('-calcium-loop') &&
      !(ordinal ? label.has(ordinal) : query.some((w) => /^\d+$/.test(w) && record.has(w)))
    )
      continue;
    // The connecting peptide joins chains in the precursor. Mature insulin has disulfide bonds.
    if (
      feature.id === 'c-peptide' &&
      query.includes('join') &&
      !query.some((w) =>
        ['precursor', 'proinsulin', 'peptide', 'future', 'processing', 'removed'].includes(w),
      )
    )
      continue;
    const missing = query.filter((w) => !record.has(w) && w !== countWord && !relationWords.has(w));
    if (missing.some((w) => !verbTerms.includes(w))) continue;
    const score = query.reduce((sum, w) => {
      if (weak.has(w) || !record.has(w)) return sum;
      const frequency = rows.filter((r) => r.record.has(w)).length;
      return sum + (label.has(w) ? 4 : questions.has(w) ? 2 : 1) / frequency;
    }, 0);
    if (score > 0) ranked.push({ feature, score, covered: !missing.length });
  }
  ranked.sort((a, b) => b.score - a.score);
  const [best, second] = ranked.filter((r) => r.covered);
  const match = best && best.score - (second?.score ?? 0) >= 0.5 ? best.feature : null;
  return { match, candidates: ranked.map((r) => r.feature) };
}

export function evidenceMatch(protein, latest) {
  return siteEvidence(protein, latest).match;
}

export function normalizeMoment(input) {
  const protein = catalogById.get(input.protein_id);
  if (!protein || typeof input.latest?.text !== 'string') return null;
  const line = (x) => ({
    role: x?.role === 'guide' ? 'guide' : 'visitor',
    text: String(x?.text ?? '')
      .replace(/[\u0000-\u001f]/g, ' ')
      .trim()
      .slice(-720),
  });
  const latest = line(input.latest);
  if (!latest.text) return null;
  const history = Array.isArray(input.history)
    ? input.history
        .slice(-6)
        .map(line)
        .filter((x) => x.text)
    : [];
  const current = protein.features.find((f) => f.id === input.focus) ?? null;
  return {
    protein,
    latest,
    history,
    current,
    final: input.final === true,
    model: input.model === 'tuned' ? 'tuned' : 'flash',
  };
}

const definition =
  /\b(?:what (?:is|are)|what do you mean by|what is meant by|define|explain|describe|tell me about) (?:an? |the )?(proteins?|amino acids?(?: residues?)?|residues?)(?: (?:is|are|in (?:simple terms|this context)|to me|please|exactly))?$/;
function generalAnswer(protein, text) {
  const p = plain(text).replace(/ (?:in (?:simple|plain) (?:terms|english)|please|exactly)$/, '');
  const concept =
    p.match(definition)?.[1] ??
    p.match(/\bwhat (?:an? )?(proteins?|amino acids?|residues?) (?:is|are)$/)?.[1] ??
    p.match(/\bwhat (?:does|do) (?:an? |the word )?(proteins?|amino acids?|residues?) mean$/)?.[1];
  const subject = replaceProteinName(p, protein, 'this protein');
  if (
    /\bhow many (?:amino acids|residues)(?: (?:does (?:this protein|it) (?:have|contain)|(?:are (?:there )?)?in (?:this|the) (?:protein|molecule|sequence)|make up this protein))?$/.test(
      subject,
    )
  )
    return `The canonical ${protein.commonName} sequence has ${protein.sequence.length} residues. The residue count opens its full sequence.`;
  if (
    concept?.startsWith('protein') ||
    /\bwhat (?:is a protein|are proteins) made (?:of|from)$/.test(p)
  )
    return 'A protein is made of one or more chains of amino acids. The order of those amino acids helps the chain fold into a shape that lets it do a particular job.';
  if (concept?.startsWith('amino acid') && !concept.includes('residue'))
    return 'An amino acid is a small molecule that can link to other amino acids to form a protein. Each kind has a different side chain, which affects how the protein folds and what it can do.';
  if (concept)
    return 'A residue is one amino acid after it has joined a protein chain. The numbers in this viewer identify residues by their positions along the chain.';
  if (
    /\b(?:tour|overview)(?: (?:of|around) (?:it|(?:this|the)(?: whole)? (?:protein|molecule|enzyme)))?$/.test(
      subject,
    ) ||
    /\bpick (?:one|a) feature(?: and tell me how it works)?$/.test(p) ||
    /\b(?:what is|tell me about|introduce|describe|explain) (?:this|the)(?: whole)? (?:protein|molecule|enzyme)$/.test(
      subject,
    ) ||
    /\b(?:what does (?:this protein|this molecule|this enzyme) do|how does (?:this protein|this molecule|this enzyme) work)$/.test(
      subject,
    )
  )
    return protein.shortDescription;
  return null;
}

const partsOfTurn = (text) =>
  text
    .trim()
    .replace(/[.!?]+$/, '')
    .split(
      /[.!?]+\s+|[,;—]\s*(?=(?:show|where|what|which|how about)\b)|\b(?:actually\s*,|(?:actually|but|and now|now|instead)\s+(?=where|what|which|show|let|how about))\s*/i,
    )
    .map((s) => s.trim())
    .filter(Boolean);
const referenceWords = new Set(
  'and so ok okay yes please can could would you we i like to me us tell show take look at point out see highlight zoom in on focus where what which how does do is are was that this those these there here it its them the one ones again exactly more about work works site region part residue residues amino acids bind binds hold holds place coordinate coordinates located current highlighted ion ions onto'.split(
    ' ',
  ),
);
const isReference = (text) =>
  /\b(?:it|that|those|this|them|there|here|these|highlighted|current)\b/.test(text) &&
  /\b(?:where|what|which|how|show|take|look|point|highlight|zoom|focus|tell)\b/.test(text) &&
  text.split(' ').every((w) => referenceWords.has(w));
const acknowledgment = /^(?:ok|okay|yes|ah|sure|great|right|thanks|thank you|i see|got it)$/;

export function catalogSubject(moment) {
  const { protein, latest, history, current } = moment;
  const parts = partsOfTurn(latest.text);
  const text = parts.pop() ?? latest.text;
  const reply = generalAnswer(protein, text);
  if (reply) return { text, reply, candidates: [], match: null };
  const phrase = plain(text);
  const numbered = phrase.match(/^(?:and |now )?(?:what about |how about |where is |show me )?(?:the )?(first|second|third|fourth|last) one(?: again)?$/);
  if (!numbered && !isReference(phrase)) return { text, ...siteEvidence(protein, text) };
  // Explicit references to the display use the focus. Other pronouns use the most recent subject,
  // even when that subject has no annotation. Never skip past it to an older, verified site.
  const previous = [...history.flatMap((line) => partsOfTurn(line.text)), ...parts]
    .reverse()
    .find((line) => {
      const p = plain(line);
      return !acknowledgment.test(p) && !isReference(p);
    });
  let match =
    previous && !/\b(?:current|highlighted|here)\b/.test(phrase)
      ? evidenceMatch(protein, previous)
      : protein.features.find((f) => f.id === current?.id);
  if (numbered) {
    const calcium = match?.id.endsWith('-calcium-loop') || match?.id === 'calcium-ligands';
    match = calcium ? evidenceMatch(protein, numbered[1] + ' calcium loop') : null;
  }
  if (!match && !previous && /^(?:what does it do|how does it work)$/.test(phrase))
    return { text, reply: protein.shortDescription, match: null, candidates: [] };
  const compatible =
    match &&
    (!/\b(?:binds?|coordinates?)\b/.test(phrase) ||
      siteEvidence(protein, text + ' ' + match.label).candidates.includes(match));
  return {
    text,
    match: compatible ? match : null,
    candidates: compatible ? [match] : [],
    reference: compatible ? match.label : null,
  };
}

const asks = (text) =>
  /[?]|^(?:please |and |so )*(?:what|why|which|where|how|does|can|could|would|show|highlight|zoom|focus|take me|explain|define)\b/i.test(
    text,
  );
const siteWords =
  /\b(?:binding|binds?|pocket|ligands?|loops?|site|residues?|amino acids?|protein|molecule|structure)\b/i;
function fallbackDecision(moment, subject) {
  const { protein } = moment;
  const { text, match, reply, candidates } = subject;
  const question = asks(text) || /\?\s*$/.test(moment.latest.text);
  const topic = terms(text, protein);
  const mentionsFeature = index
    .get(protein.id)
    .some(({ anchors }) => topic.some((w) => anchors.has(w)));
  const related = Boolean(
    reply ||
      match ||
      candidates.length ||
      mentionsFeature ||
      siteWords.test(text) ||
      plain(text).includes(plain(protein.commonName)),
  );
  const ready = Boolean(
    !reply && (match || candidates.length || (related && question && siteWords.test(text))),
  );
  return {
    question: Number(question),
    related: Number(related),
    pointing: Number(Boolean(match || candidates.length)),
    ready: Number(ready),
    router: 'local',
  };
}

// Live decisions require a valid response from Jev. The annotation benchmark
// below retains its standalone router for offline comparisons.
export async function approveTranscript(env, {protein, latest, current, history, final, viewContext, colors}) {
  const unavailable = { router: 'jev-unavailable', approved: false, retry: true };
  if (!env.TYPESAFE_API_KEY) return unavailable;
  try {
    const response = await fetch('https://api.typesafe.ai/v1/systemone', {
      method: 'POST', signal: AbortSignal.timeout(2600),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.TYPESAFE_API_KEY },
      body: JSON.stringify({ model: 'jev-latest',
        state: { molecule: protein.commonName + '. ' + protein.shortDescription,
          showing: current ? current.label + ' (' + formatRanges(current.spans) + ')' : 'whole molecule',
          ...(colors ? {highlight_colors:colors.map(s => s.cue + ' ' + formatRanges([s])).join(', ')} : {}),
          ...(viewContext ? {last_camera_move:viewContext} : {}), recent: history.slice(-3), latest, end_of_utterance: final },
        questions: { forward: { type: 'noul', instructions:
          'Should Clairic try to show a region of this protein to illustrate the newest words? Favor yes whenever a visual might help. Approve a visitor asking why or how, wondering aloud, describing the shape, asking to continue, referring to something just mentioned, or requesting viewer controls. Approve a guide actively describing a visible feature or introducing the next part of a tour. Use recent speech to interpret pronouns. An unfinished sentence can already identify its subject. The speaker needs no site name, residue number, or navigation verb. Score low for greetings, filler alone, a list of optional future stops, unrelated conversation, words with no subject yet, or a guide merely reading back the already displayed numbers.' },
          ...(current ? { change_view: { type: 'noul', instructions:
            'How confident are you the speaker wants a DIFFERENT visual subject than the current highlight? Compare the newest words to the topic that last moved the camera and the recent discussion. Near 1 for a genuinely new visitor question about another feature, an explicit correction or next stop, or a guide deliberately introducing a distinct new part of the fold. A novice can describe the new target without knowing a name. Near 0 for an explanation of the present subject, definitions, caveats, cross-references, reading positions, or discussing a colored stretch already listed in highlight_colors. The visitor or guide can contrast two visible colors while staying on the same subject. “Now we are looking at …” reports the display. Distinguish that from a deliberate move to teach something else. A sentence mentioning another residue or structure in passing does not change the subject. Judge the change of subject independently of how long it has been on screen.' } } : {}) } }),
    });
    if (!response.ok) return unavailable;
    const body = await response.json();
    const answer = body.answers?.forward;
    if (body.truncated || answer?.valid === false || answer?.complete === false ||
        !Number.isFinite(answer?.noul) || answer.noul < 0 || answer.noul > 1) return unavailable;
    const change = body.answers?.change_view;
    const score = change?.valid !== false && change?.complete !== false &&
      Number.isFinite(change?.noul) && change.noul >= 0 && change.noul <= 1 ? change.noul : null;
    return { router: 'jev', approved: answer.noul >= .30, forward: answer.noul,
      ...(current ? {change_view:score} : {}) };
  } catch {
    return unavailable;
  }
}

export async function routeMoment(env, moment, subject = catalogSubject(moment)) {
  if (!env.TYPESAFE_API_KEY) return fallbackDecision(moment, subject);
  const { protein, latest, history, current } = moment;
  try {
    const response = await fetch('https://api.typesafe.ai/v1/systemone', {
      method: 'POST',
      signal: AbortSignal.timeout(3500),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.TYPESAFE_API_KEY}`,
      },
      body: JSON.stringify({
        model: 'jev-latest',
        state: {
          molecule: `${protein.name} (${protein.commonName}). ${protein.shortDescription}`,
          showing: current?.label ?? 'whole molecule',
          recent: history,
          latest,
        },
        questions: {
          question: {
            type: 'noul',
            instructions:
              'Do the newest words ask a question or request an explanation or view? Judge either speaker equally. An unfinished fragment without a recognizable request scores low.',
          },
          related: {
            type: 'noul',
            instructions:
              'Are the newest words about this molecule, a feature of it, or basic protein biology? Use recent discussion only to resolve references. Unrelated subjects score low.',
          },
          pointing: {
            type: 'noul',
            instructions:
              'Would showing a region of this molecule help explain these words? Give credit to ordinary why or how questions, informal descriptions like flat arrows, and references to what either speaker just said. A request to move the camera is optional.',
          },
          ready: {
            type: 'noul',
            instructions:
              'Could the viewer already choose a useful visual example for this thought? Everyday words, a feature named in a recent answer, or a request to continue can be enough. A visitor can ask for an explanation without knowing a site name or residue number.',
          },
        },
      }),
    });
    if (!response.ok) throw new Error('router unavailable');
    const { answers } = await response.json();
    const scores = Object.fromEntries(
      ['question', 'related', 'pointing', 'ready'].map((k) => [k, answers?.[k]?.noul]),
    );
    if (Object.values(scores).some((n) => !Number.isFinite(n) || n < 0 || n > 1))
      throw new Error('router schema');
    return { ...scores, router: 'jev' };
  } catch {
    return fallbackDecision(moment, subject);
  }
}

const rangeKey = (f) => f.spans.map(({ start, end }) => `${start}-${end}`).join(',');
export function sourceRecord({ protein }) {
  const entries = protein.features
    .map(
      (f) =>
        `${f.label}. ${f.description} Canonical residues ${rangeKey(f)}. Example questions: ${f.questions.join(' / ')}`,
    )
    .join('\n\n');
  return `${protein.name} (${protein.id}). ${protein.shortDescription}\nCanonical sequence: ${protein.sequence}\n\n${entries}`;
}

const complete = (answer) => answer && answer.valid !== false && answer.complete !== false;
export async function groundedFeature(env, moment, subject = catalogSubject(moment)) {
  const { protein } = moment;
  const backup = () => ({ feature: subject.match, localizer: 'curated_index', confidence: null });
  if (!env.AI || !subject.candidates.length) return backup();
  const scope = `Newest words: ${JSON.stringify(subject.text)}.${subject.reference ? ' Resolved reference: ' + subject.reference + '.' : ''} Use only the supplied annotations. A nearby site or the protein’s general function does not establish the requested relationship.`;
  try {
    moment.flashAttempted = true;
    const result = await env.AI.run(PINNED_MODEL, {
      state: sourceRecord(moment),
      fields: {
        feature: {
          type: 'enum',
          enum: [...protein.features.map((f) => f.label), 'No matching site'],
          instructions: `${scope} Choose the feature directly requested or being presented. Choose No matching site when no annotation answers the newest words.`,
        },
        supported: {
          type: 'boolean',
          instructions: `${scope} Does a single feature record explicitly support the requested subject AND its relationship, including any named ligand, ordinal or residue identity? Answer false for a general topic, a different ligand, or an unannotated property.`,
        },
      },
    });
    const answer = result?.answers?.feature;
    const supported = result?.answers?.supported;
    if (result?.truncated || !complete(answer) || !complete(supported)) return backup();
    const selected = subject.candidates.find((f) => f.label === answer.value);
    const feature =
      supported.value === true && (supported.p_null ?? 0) < 0.5 && (answer.p_null ?? 0) < 0.5
        ? (selected ?? null)
        : null;
    if (subject.literal && !feature)
      return { feature: subject.literal, localizer: 'curated_verified', confidence: null };
    // Confidence scores the full generated label, including all its tokens. It isn't an entailment score.
    return {
      feature,
      localizer: 'clairic-flash',
      confidence: feature && Number.isFinite(answer.confidence) ? answer.confidence : null,
    };
  } catch {
    return backup();
  }
}

const noRange = (protein) =>
  `The annotations for ${protein.commonName} don’t identify a residue range for that question.`;
export async function localize(env, moment, subject = catalogSubject(moment)) {
  if (moment.model === 'tuned') return tunedPrediction(env, moment);
  const { feature: candidate, localizer, confidence } = await groundedFeature(env, moment, subject);
  const feature = supportsLigand(plain(subject.text), candidate) ? candidate : null;
  return {
    protein_id: moment.protein.id,
    coordinate_system: coordinateSystem,
    spans: feature?.spans ?? [],
    feature: feature?.id ?? null,
    localizer,
    confidence: feature ? confidence : null,
    grounding: 'curated_annotation',
    source_url: feature?.sourceUrl ?? null,
    reply: feature?.description ?? subject.reply ?? noRange(moment.protein),
  };
}

export async function observe(env, moment, decisionOverride) {
  const { protein, latest } = moment;
  const subject = catalogSubject(moment);
  const decision = decisionOverride ?? (await routeMoment(env, moment, subject));
  const out = {
    protein_id: protein.id,
    coordinate_system: coordinateSystem,
    spans: [],
    feature: null,
    localizer: null,
    ...decision,
    reply: null,
  };
  if (subject.reply) return { ...out, reply: latest.role === 'visitor' ? subject.reply : null };
  if (
    !subject.literal &&
    (decision.related < 0.54 || Math.max(decision.question, decision.pointing) < 0.6)
  )
    return out;
  const incomplete =
    !moment.final &&
    /\b(the|a|an|of|between|the first|bind the|to|into|and|or|is|are|where)[ .,]*$/i.test(
      subject.text,
    );
  if (incomplete) return { ...out, needs_final: true };
  if (!subject.literal && decision.ready < 0.54) {
    if (!subject.match) {
      if (latest.role === 'visitor' && decision.question >= 0.6) out.reply = noRange(protein);
      return out;
    }
    // Withhold an uncertain partial. A finished, independently matched subject can go to Flash.
    if (!moment.final) return { ...out, needs_final: true };
  }
  if (moment.model === 'tuned' && !moment.final) return { ...out, needs_final: true };
  let prediction;
  try {
    prediction = await localize(env, moment, subject);
  } catch {
    return {
      ...out,
      localizer: 'tuned-unavailable',
      reply:
        'The experimental sequence model is unavailable. You can still explore the annotated sites.',
    };
  }
  if (prediction.spans.length || moment.model === 'tuned') return { ...out, ...prediction };
  return {
    ...out,
    localizer: prediction.localizer,
    reply: latest.role === 'visitor' && decision.question >= 0.6 ? prediction.reply : null,
  };
}

export function guideInstructions(protein) {
  return `You are the voice guide in Residue, a full-screen molecular viewer. The visitor is exploring ${protein.name} (${protein.commonName}) from ${protein.species}. Speak conversationally and briefly. Explain unfamiliar terms simply. Pause for the visitor. Discuss this catalog molecule and its ordinary biology. A concrete structural detail from either speaker can move the viewer automatically. Let the biology lead the conversation. Do not claim it has moved until told. Explain that amino acids are residues in a protein chain. Use the verified structural records and new evidence from the viewer for specific positions. The visitor can request any valid residue or interval. Distinguish a measured fact, a requested position and a sequence-model estimate. Stay with educational structure and natural function. Do not propose designs or mutation optimizations. ${protein.shortDescription} ${protein.structureNote} Features: ${protein.features.map((f) => `${f.label} (UniProt ${formatRanges(f.spans)}): ${f.description}`).join(' / ')}.`;
}
