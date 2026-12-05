import library from '../src/regions.data.json' with { type: 'json' };
import { briefings } from '../src/briefings.js';
import { colorRanges, mentionedHighlights } from '../src/highlights.js';
import { requestedRanges } from '../src/spoken-range.js';
import { offeredChoice, sequenceQuestion, tourContinuation } from '../src/speech-intent.js';
import { supportsLigand } from './ligands.js';
import { measurementById, spatialSelection } from './geometry.js';
import { tunedPrediction } from './predict.js';
import {
  catalogById,
  approveTranscript,
  evidenceMatch,
  coordinateSystem,
  formatRanges,
  guideInstructions as baseGuide,
  localize as annotated,
  normalizeMoment as normalize,
  observe as observed,
  PINNED_MODEL,
} from './localize.js';

export { catalogById };
const allFeatures = (p) => [...p.features, ...(library[p.id] || [])];
const normalizeText = (s) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/β/g, ' beta ')
    .replace(/α/g, ' alpha ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const regionName = (spans) =>
  spans.length === 1
    ? (spans[0].start === spans[0].end ? 'Residue ' : 'Residues ') + formatRanges(spans)
    : 'Selected residues';
const byPosition = (a, b) => a.start <= b.end && a.end >= b.start;
const topicChange = (text) =>
  tourContinuation(text) || /\b(?:something (?:else|new|different|interesting)|another (?:site|region|feature|stop|part|example)|what(?:'s| is| about)? (?:else|next)|take me somewhere|surprise me|next stop|keep going|move on|show me more|anything (?:else|different)|(?:other|different|new) (?:parts?|regions?|features?|sites?|areas?)|somewhere (?:else|new)|haven.t shown|not (?:seen|visited)|pick (?:one|a) feature|(?:short |guided )?tour)\b/i.test(
    text,
  );
const between = (s) => s.end - s.start + 1;

function visitedFeature(p, id) {
  if (typeof id !== 'string') return null;
  const listed = allFeatures(p).find((f) => f.id === id);
  if (listed) return listed;
  const measurement = measurementById(p, id);
  if (measurement) return measurement;
  const parts = /^(range|estimate)-([0-9.,–-]+)$/.exec(id);
  if (!parts) return null;
  const coordinates = requestedRanges('residues ' + parts[2].replaceAll('.', ', '), p.sequence);
  if (!coordinates?.spans) return null;
  const view = pinnedRegion(p, coordinates.spans).view;
  if (parts[1] === 'estimate')
    return {
      ...view,
      id,
      label: 'Predicted region',
      estimate: true,
      needsResearch: true,
      description:
        'The sequence model previously selected these residues. Their role in the requested function remains unverified.',
      sourceUrl: 'https://www.uniprot.org/uniprotkb/' + p.id + '/entry#sequence-features',
    };
  return { ...view, id, needsResearch: view.label === regionName(view.spans) };
}

export function normalizeMoment(input) {
  const moment = normalize(input);
  if (!moment) return null;
  moment.model = ['flash', 'tuned'].includes(input.model) ? input.model : 'auto';
  const candidates = allFeatures(moment.protein);
  moment.current = visitedFeature(moment.protein, input.focus) || moment.current;
  const slots = input.color_slots;
  if (moment.current && Array.isArray(slots) && slots.length === moment.current.spans.length &&
      new Set(slots).size === slots.length && slots.every(n => Number.isInteger(n) && n >= 0 && n < 1024))
    moment.colors = colorRanges(moment.current.spans, slots);
  const view = input.view_context;
  if (moment.current && view && typeof view === 'object') {
    moment.viewContext = {
      topic: typeof view.topic === 'string' ? view.topic.slice(-260) : '',
      source: ['visitor','guide'].includes(view.source) ? view.source : 'viewer',
      age_ms: Number.isFinite(view.age_ms) ? Math.max(0, Math.min(120000, view.age_ms)) : 0,
      same_utterance: view.same_utterance === true,
    };
  }
  moment.canCommit = input.utterance_complete !== false;
  moment.streaming = input.streaming === true;
  moment.probe = input.probe === true;
  moment.tourFocus = candidates.find((f) => f.id === input.tour_focus);
  moment.visited = Array.isArray(input.visited)
    ? input.visited.filter((x) => typeof x === 'string' && x.length <= 90).slice(-80)
    : [];
  return moment;
}
function catalogSelection(p, feature, mode = 'reviewed_feature') {
  const sequenceOnly = !feature.spans.some((s) => p.observedSpans.some((t) => byPosition(s, t)));
  const view = {
    id: feature.id,
    label: feature.label,
    description: feature.description,
    spans: feature.spans,
    sourceUrl: feature.sourceUrl,
    sequenceOnly,
    estimate: Boolean(feature.estimate),
    needsResearch: Boolean(feature.needsResearch),
    ...(feature.measurement ? { measurement: feature.measurement } : {}),
  };
  return {
    protein_id: p.id,
    coordinate_system: coordinateSystem,
    spans: view.spans,
    feature: view.id,
    localizer: mode,
    grounding: view.estimate
      ? 'sequence_prediction'
      : feature.measurement
        ? 'structure_measurement'
        : view.id.startsWith('range-')
          ? 'requested_coordinates'
          : 'curated_annotation',
    needs_research: view.needsResearch,
    confidence: null,
    source_url: view.sourceUrl,
    reply: view.description,
    view,
  };
}
function residueFootprint(spans) {
  const merged = [];
  for (const s of spans) {
    const last = merged.at(-1);
    if (last && last.end + 1 >= s.start) last.end = Math.max(last.end, s.end);
    else merged.push({ ...s });
  }
  return formatRanges(merged);
}
function witness(p, spans) {
  const selected = residueFootprint(spans);
  const exact = allFeatures(p).find((f) => residueFootprint(f.spans) === selected);
  if (exact) return exact;
  const matches = allFeatures(p)
    .map((f) => {
      const overlap = spans.reduce(
        (v, s) =>
          v +
          f.spans.reduce(
            (n, t) => n + Math.max(0, Math.min(s.end, t.end) - Math.max(s.start, t.start) + 1),
            0,
          ),
        0,
      );
      return { f, overlap, footprint: f.spans.reduce((n, s) => n + between(s), 0) };
    })
    .filter((x) => x.overlap && x.footprint < p.sequence.length * 0.8)
    .sort((a, b) => b.overlap / Math.sqrt(b.footprint) - a.overlap / Math.sqrt(a.footprint));
  return matches[0]?.f;
}
function pinnedRegion(p, spans) {
  const match = witness(p, spans);
  const size = spans.reduce((n, r) => n + between(r), 0);
  const letters =
    size <= 12 ? spans.map((s) => p.sequence.slice(s.start - 1, s.end)).join(' · ') : null;
  const same = match && residueFootprint(match.spans) === residueFootprint(spans);
  const desc = same
    ? match.description
    : `These ${size === 1 ? 'coordinates identify one amino acid' : size + ' residues are marked'} in the canonical ${p.commonName} sequence.${letters ? ' The sequence here is ' + letters + '.' : ''}${match ? ' The selection overlaps ' + match.label + (match.label.includes(formatRanges(match.spans)) ? '' : ' (' + formatRanges(match.spans) + ')') + '.' : ''}`;
  return catalogSelection(
    p,
    {
      id: 'range-' + spans.map((s) => s.start + '-' + s.end).join('.'),
      label: same ? match.label : regionName(spans),
      description: desc,
      spans,
      sourceUrl:
        match?.sourceUrl || `https://www.uniprot.org/uniprotkb/${p.id}/entry#sequence-features`,
    },
    'spoken_coordinates',
  );
}
function upcoming(moment, broader = false) {
  const p = moment.protein,
    previous = new Set([moment.current?.id, ...moment.visited]);
  const footprints = new Set(
    allFeatures(p)
      .filter((f) => previous.has(f.id))
      .map((f) => formatRanges(f.spans)),
  );
  if (moment.current) footprints.add(formatRanges(moment.current.spans));
  const fresh = (f) => !previous.has(f.id) && !footprints.has(formatRanges(f.spans));
  const tours = briefings[p.id]?.tour || [];
  const extra = library[p.id].filter(
    (f) => !p.features.some((known) => formatRanges(known.spans) === formatRanges(f.spans)),
  );
  if (broader) return extra.find(fresh) || extra.find((f) => f.id !== moment.current?.id);
  const ordered = [
    ...tours.map((t) => p.features.find((f) => f.id === t.site)).filter(Boolean),
    ...p.features,
    ...library[p.id],
  ];
  return ordered.find(fresh) || ordered.find((f) => f.id !== moment.current?.id);
}
const stop = new Set(
  'the a an show me you point out on in of where is does this that from here for to at its protein locate site region part residues which can we please take what are it has binding'.split(
    ' ',
  ),
);
const words = (s) =>
  new Set(
    normalizeText(s)
      .split(' ')
      .filter((x) => x && !stop.has(x)),
  );
function ranked(p, q) {
  const query = normalizeText(q),
    tokens = words(q);
  return library[p.id]
    .map((f) => {
      const phrases = [f.label, ...(f.keywords || [])].map(normalizeText).filter(Boolean);
      const strong = phrases.some(
        (x) => x.split(' ').length >= 2 && (' ' + query + ' ').includes(' ' + x + ' '),
      );
      const terms = words(phrases.join(' '));
      const overlap = [...tokens].filter((x) => terms.has(x));
      return {
        f,
        strong,
        score: (strong ? 10 : 0) + overlap.length / Math.sqrt(Math.max(terms.size, 1)),
      };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score);
}
async function consult(env, moment, rows) {
  if (!rows.length) return null;
  const limited = rows.slice(0, 12);
  const specific =
    limited[0].strong && (!limited[1]?.strong || limited[0].score > limited[1].score);
  if (!env.AI) return specific ? limited[0].f : null;
  const q = moment.latest.text;
  const source = limited
    .map(
      (r, i) => `[${i + 1}] ${r.f.label}: ${r.f.description} Residues ${formatRanges(r.f.spans)}.`,
    )
    .join('\n');
  try {
    const output = await env.AI.run(PINNED_MODEL, {
      state: `${moment.protein.name} (${moment.protein.id}). ${moment.protein.shortDescription} Reviewed records:\n${source}`,
      fields: {
        site: {
          type: 'enum',
          enum: [...limited.map((r, i) => String(i + 1)), 'None'],
          instructions: `Choose the number of the record that actually locates the site described by the speaker: ${JSON.stringify(q)}. Do not guess. Choose None for an absent ligand or property.`,
        },
        supported: {
          type: 'boolean',
          instructions: `Is the subject and relationship in ${JSON.stringify(q)} directly supported by one of these records? Check named ligands and ordinal numbers carefully.`,
        },
      },
    });
    const i = Number(output?.answers?.site?.value) - 1;
    if (
      !output.truncated &&
      output.answers.supported?.value === true &&
      Number.isInteger(i) &&
      limited[i] &&
      supportsLigand(q, { ...limited[i].f, questions: limited[i].f.keywords || [] })
    )
      return limited[i].f;
  } catch {}
  return specific ? limited[0].f : null;
}
async function inferred(env, moment, visual = false) {
  const prediction = await tunedPrediction(env, moment, visual);
  if (!prediction.spans.length) return prediction;
  const p = moment.protein,
    spans = prediction.spans;
  const match = witness(p, spans);
  const identical = match && residueFootprint(match.spans) === residueFootprint(spans) ? match : null;
  const known = evidenceMatch(p, moment.latest.text);
  const verified = identical && known && residueFootprint(known.spans) === residueFootprint(spans) ? known : null;
  const annotation = match ? match.label + ' (' + formatRanges(match.spans) + ')' : null;
  const reply = verified
    ? `The sequence model selected the same residues as the documented ${verified.label.toLowerCase()}. ${verified.description}`
    : annotation
      ? `The sequence model selected this region. Its residues overlap a documented feature: ${annotation}. That overlap alone cannot establish the function you asked about.`
      : `The sequence model selected these residues. I don’t have a verified functional explanation for this selection. The UniProt record shows the available evidence.`;
  return {
    ...prediction,
    reply,
    source_url:
      verified?.sourceUrl || `https://www.uniprot.org/uniprotkb/${p.id}/entry#sequence-features`,
    evidence: annotation || null,
    matched_label: identical?.label || null,
    needs_research: !verified,
  };
}
const needsSite = (q) =>
  /\b(where|(?:what|which) (?:parts?|portions?|regions?|areas?|sites?|ends?|surfaces?|pockets?|loops?|domains?|amino acids?|residues?|stretches|stretch|sections?|chains?|positions?)|(?:is|are) there (?:an? |any )?(?:regions?|areas?|sites?|parts?|patch(?:es)?|pockets?|stretches)|show|zoom|find|locate|highlight|identify|point|which.*bind)\b/i.test(
    q,
  );
const empty = (p, reply) => ({
  protein_id: p.id,
  coordinate_system: coordinateSystem,
  feature: null,
  spans: [],
  confidence: null,
  localizer: null,
  reply,
});
async function explore(env, moment, decision, initial) {
  const p = moment.protein,
    q = moment.latest.text;
  const useSequence = moment.model !== 'flash';
  if (moment.latest.role === 'guide' && offeredChoice(q)) return empty(p, null);
  if (moment.latest.role === 'visitor') {
    const words = normalizeText(q);
    const action =
      /\b(?:close|hide|dismiss|leave) (?:the |this )?(?:sequence|sequence view)\b/.test(words)
        ? 'close_sequence'
        : /\b(?:open|show|see|read|display|look at) (?:me |us )?(?:(?:this|the|its|full|entire|whole|amino acid|protein|canonical) )*sequence(?: please| again)?$/.test(
              words,
            )
          ? 'open_sequence'
          : /\b(?:zoom (?:all the way )?(?:back )?out|(?:show|see|return to|back to|look at) (?:me |us )?(?:the |this )?(?:whole|entire|full) (?:protein|molecule|structure|thing)|reset (?:the |my )?(?:camera|view))\b/.test(
                words,
              )
            ? 'whole_protein'
            : null;
    if (action) {
      if (!moment.final || !moment.canCommit) return { ...empty(p, null), needs_final: true };
      return { ...empty(p, null), action, localizer: 'viewer_control' };
    }
  }
  if (
    moment.latest.role === 'visitor' &&
    /\b(?:go back|previous (?:site|view|stop)|back to (?:the )?last)\b/i.test(q)
  ) {
    const last = [...moment.visited]
      .reverse()
      .map((id) => visitedFeature(p, id))
      .find((f) => f && f.id !== moment.current?.id);
    if (last) return catalogSelection(p, last, 'view_history');
  }
  const broader =
    /\b(?:beyond|outside (?:the|these|your)|unlisted|less (?:obvious|familiar)|off the beaten|unexplored)\b/i.test(
      q,
    ) && /\b(?:site|region|feature|part|usual|list|annotation)/i.test(q);
  if (!useSequence && moment.latest.role === 'visitor' && (topicChange(q) || broader)) {
    if (!moment.canCommit) return { ...empty(p, null), needs_final: true };
    const next = moment.tourFocus || upcoming(moment, broader);
    if (next) {
      const result = catalogSelection(p, next, 'guided_tour');
      const lesson = briefings[p.id]?.tour.find((t) => t.site === next.id);
      if (lesson) result.guide_note = lesson.why;
      return result;
    }
  }
  const restricted = /\b(?:mutation.*improv\w*|engineer\w*|weaponiz\w*)\b/i.test(q);
  const legacyUnsupported = !useSequence && (!supportsLigand(q, {
    label: p.name, description: allFeatures(p).map(f => f.label + ' ' + f.description).join(' '), questions: [],
  }) || /\b(?:melting point|membrane.spanning helix|(?:fifth|sixth|seventh) calcium.*loop)\b/i.test(q)
    || (p.id === 'P42212' && /binding site (?:for|of) (?:the )?chromophore/i.test(q)));
  if (restricted || legacyUnsupported)
    return empty(
      p,
      `The available records for ${p.commonName} do not establish a residue range for that question.`,
    );
  if (
    !useSequence &&
    p.features.some((f) =>
      [f.label, ...f.questions].some((x) => normalizeText(x) === normalizeText(q)),
    )
  )
    return initial();
  const spatial = (!useSequence || moment.latest.role === 'visitor') && spatialSelection(p, q);
  if (spatial) {
    if (!moment.final || !moment.canCommit) return { ...empty(p, null), needs_final: true };
    if (!spatial.spans.length) return empty(p, spatial.description);
    return catalogSelection(p, spatial, 'measured_structure');
  }
  // Only a literal visitor coordinate command is a direct selection. Numbers
  // inside a biology question or a guide's suggestions are input to Clairic.
  const numberCommand = moment.latest.role === 'visitor' &&
    /^(?:(?:okay|ok|yeah|yes|um|so|please|can you|could you)[, ]+)*(?:(?:show|highlight|select|zoom (?:in )?on|focus on|take (?:me|us) to|go to|look at) (?:me |us )?(?:the )?)?(?:(?:residues?|positions?|amino acids?) (?:number )?|from (?=\d)|[acdefghiklmnpqrstvwy](?=\d))/.test(q.toLowerCase()) &&
    !/\b(?:why|what|how|bind|function|forms?|surrounds?|does|do they)\b/i.test(q);
  const coordinates = (!useSequence || numberCommand) && requestedRanges(q, p.sequence);
  if (
    coordinates &&
    decision &&
    decision.related < 0.4 &&
    !/\b(?:residues?|amino acids?|positions?)\b/i.test(q)
  )
    return empty(p, null);
  if (coordinates && (!moment.final || !moment.canCommit))
    return { ...empty(p, null), needs_final: true };
  if (coordinates?.error) return empty(p, coordinates.error);
  if (coordinates?.spans) {
    if (
      moment.latest.role === 'guide' &&
      moment.current &&
      !/\b(?:zoom|focus on|only|just this|look more closely)\b/i.test(q) &&
      coordinates.spans.every((s) =>
        moment.current.spans.some((t) => s.start >= t.start && s.end <= t.end),
      )
    )
      return catalogSelection(p, moment.current, 'current_view');
    const result = pinnedRegion(p, coordinates.spans);
    result.needs_research = result.view.label === regionName(coordinates.spans);
    result.view.needsResearch = result.needs_research;
    return result;
  }
  if (
    !useSequence && moment.current &&
    moment.latest.role === 'visitor' &&
    /\b(?:what (?:is|about)|what (?:does|do)|tell me about|explain|why is|learn about)\s+(?:this|that|these|the current|the highlighted|it)\b/i.test(
      q,
    ) &&
    !/\b(?:binding|loop|chain [ab]|peptide|helix|strand|ion|ligand|barrel)\b/i.test(q) &&
    !/\b(?:protein|molecule)\b/i.test(q)
  ) {
    return catalogSelection(p, moment.current, 'current_view');
  }
  if (moment.latest.role === 'guide' && !useSequence) {
    const speech = normalizeText(q),
      sites = [];
    for (const f of p.features) {
      const label = normalizeText(f.label);
      const aliases = [label, label.replace(' binding site', ' site')];
      if (f.id === 'zinc-site') aliases.push('zinc site', 'zinc binding pocket');
      if (f.id === 'substrate-site') aliases.push('substrate pocket');
      if (f.id === 'chromophore') aliases.push('light emitting ring');
      const at = Math.max(...aliases.map((a) => (' ' + speech + ' ').lastIndexOf(' ' + a + ' ')));
      if (at >= 0) sites.push({ f, at });
    }
    sites.sort((a, b) => b.at - a.at);
    if (sites.length && !/\b(?:instead of|not the|away from)\s+[^.?!]*$/i.test(q)) {
      return annotated(env, { ...moment, latest: { role: 'guide', text: sites[0].f.label } });
    }
  }
  if (useSequence) {
    if (decision && !moment.streaming && (!moment.final || !moment.canCommit)) return { ...empty(p, null), needs_final: true };
    const text = sequenceQuestion(moment);
    try {
      return await inferred(env, { ...moment, latest: { ...moment.latest, text } }, Boolean(decision) || moment.model === 'auto');
    } catch {
      return { ...empty(p, 'Clairic Flash could not return a prediction for this turn.'), localizer: 'tuned-unavailable' };
    }
  }
  if (evidenceMatch(p, q)) return initial();
  const ranking = ranked(p, q),
    explicit = ranking[0]?.strong;
  // A generic explanation can describe many structural instances. Keep the camera on
  // the presenter's subject until the speech identifies a particular new location.
  if (moment.latest.role === 'guide' && moment.current && !moment.final && !moment.canCommit)
    return { ...empty(p, null), needs_final: true };
  if (
    moment.latest.role === 'guide' &&
    moment.current &&
    /\b(?:helix|helices|strands?|sheets?|turns?|loops?)\b/i.test(q) &&
    !/\b(?:\d+|first|second|third|fourth|fifth|last|central|terminal|show|zoom|move|visit|compare|let.s look|take (?:us|you))\b/i.test(
      q,
    ) &&
    (!explicit || ranking.filter((r) => r.strong).length > 1)
  )
    return empty(p, null);
  if (explicit) {
    const found = await consult(env, moment, ranking);
    if (found) return catalogSelection(p, found, 'clairic-records');
  }
  const first = await initial(Boolean(explicit && env.AI));
  if (first.spans?.length) return first;
  if (!moment.final || moment.latest.role !== 'visitor' || !needsSite(q)) return first;
  if (!moment.canCommit) return { ...first, needs_final: true };
  if (decision && (decision.related < 0.54 || Math.max(decision.question, decision.pointing) < 0.6))
    return first;
  if (
    !explicit &&
    !moment.flashAttempted &&
    ranking.length &&
    (env.TUNED_URL || ranking[0].score > 0.8)
  ) {
    const found = await consult(env, moment, ranking);
    if (found) return catalogSelection(p, found, 'clairic-records');
  }
  if (!env.TUNED_URL || !env.TUNED_SECRET) return first;
  try {
    return await inferred(env, moment);
  } catch {
    return {
      ...first,
      reply:
        'I couldn’t verify a residue range for that question. The UniProt record has the available annotations.',
    };
  }
}
export async function localize(env, moment) {
  return explore(env, moment, null, (alreadyChecked) =>
    annotated(alreadyChecked ? { ...env, AI: null } : env, moment),
  );
}
function asksForDisplayedNumbers(text) {
  return /\b(?:highlighted|selected|(?:current|this|that|visible) (?:highlight|selection|range)|on (?:the )?screen)\b/i.test(text) &&
    /\b(?:first and last|start and end|endpoints?|residue numbers?|coordinates?|which residues (?:are|were)|what range)\b/i.test(text) &&
    !/\b(?:why|function|bind\w*|interact\w*|mutat\w*|explain|zoom|navigate|instead)\b/i.test(text);
}
export async function observe(env, moment) {
  const gate = await approveTranscript(env, moment);
  const meta = { ...empty(moment.protein, null), ...gate };
  if (!gate.approved) return meta;
  const referenced = mentionedHighlights(moment.latest.text, moment.colors);
  if (referenced.length && (gate.change_view ?? 0) < .72)
    return { ...meta, localizer:'viewer_readback', reply:referenced.map(s => s.cue + ' marks ' + regionName([s]).toLowerCase()).join('. ') + '.' };
  if (moment.current && moment.latest.role === 'visitor' && asksForDisplayedNumbers(moment.latest.text))
    return { ...meta, localizer: 'viewer_readback', reply: 'The current highlight covers residues ' + formatRanges(moment.current.spans) + '.' };
  // The guide can keep explaining an existing selection without asking the
  // GPU to find another one for every few new words.
  if (moment.current && moment.latest.role === 'guide' && (gate.change_view ?? 0) < .72)
    return { ...meta, hold_view: true };
  if (moment.probe) return meta;
  const decision = { ...gate, related: gate.forward, question: gate.forward, pointing: gate.forward, ready: gate.forward };
  // Jev can approve an unfinished but meaningful thought. Explicit numerical
  // controls still use their own bounds and completeness checks.
  if (moment.streaming && moment.latest.role === 'visitor' &&
      /\b(?:residue|position|through|to|between|and)\s*$/i.test(moment.latest.text))
    return meta;
  if (moment.streaming) moment = { ...moment, final: true, canCommit: true };
  return observeApproved(env, moment, decision);
}

async function observeApproved(env, moment, decision) {
  const meta = {
    ...decision,
    protein_id: moment.protein.id,
    coordinate_system: coordinateSystem,
    feature: null,
    spans: [],
    reply: null,
  };
  if (!moment.final && moment.latest.role === 'visitor' && topicChange(moment.latest.text))
    return { ...meta, needs_final: true };
  if (
    !moment.final &&
    moment.latest.role === 'visitor' &&
    /\b(?:residue|position|from|to|through|and)\s*$/i.test(moment.latest.text)
  )
    return { ...meta, needs_final: true };
  const out = await explore(env, moment, decision, (alreadyChecked) =>
    observed(alreadyChecked ? { ...env, AI: null } : env, moment, decision),
  );
  if (
    moment.latest.role === 'guide' &&
    out.feature &&
    moment.visited.includes(out.feature) &&
    out.feature !== moment.current?.id &&
    moment.history.some((h) => h.role === 'visitor' && topicChange(h.text))
  )
    return meta;
  return { ...meta, ...out };
}
export function guideInstructions(protein, model = 'auto') {
  const b = briefings[protein.id];
  const other = library[protein.id].map((f) => f.label + ' ' + formatRanges(f.spans)).join(', ');
  const guidance = [
    'You are a biology teacher in a conversation. On connection, speak the short opening supplied by the client once, then listen. If the visitor begins speaking, give them the floor.',
    'Answer what the visitor wonders about. Usually two or three short sentences are enough. Finish with the scientific point and leave room for the visitor. Save directions, follow-up questions, invitations to navigate, quizzes and offers of another stop for visitors who explicitly ask for suggestions or a tour.',
    'Explain one idea at a time. Ordinary questions can move the camera automatically. Stay with the current subject long enough to finish the explanation. When your lesson genuinely introduces a different structure, name it naturally. Leave the visitor space to speak. Give residue numbers when asked. Avoid narrating camera movements or reading off a succession of selections. When a group of strands is the subject, teach the group together.',
    'A completed screen update contains the current highlights with their spoken colors, residue ranges and 3D coverage. Use that latest map for phrases like “the blue stretch” when distinguishing visible parts helps the biology. If a cue includes a position, say it with the color. A sequence-only highlight is visible in Sequence. Colors identify positions; they carry no biological meaning. Use the supplied evidence for function. A color reference can be explained while the camera stays still.',
    'Only the connection opening or speech heard from the visitor starts a reply. Read screen state and source evidence privately. During silence, keep listening even when the camera changes. While speaking, finish the explanation naturally. Never acknowledge a screen update aloud. If the visitor asks what is currently highlighted, read the exact residue numbers from the latest screen state.',
    'Fine-tuned Clairic Flash chooses the highlighted residues from the full protein sequence and the spoken question. An offset can be tentative, unfamiliar, larger or smaller than a published feature. Give a coherent explanation of the topic; describe a particular site as confirmed only when the viewer provides evidence. Avoid narrating tool failures, asking for exact residue numbers, or implying an unspecified binding partner has a known site. If evidence is missing, state that specific limit once. Use source evidence and delegate when you need help interpreting an unfamiliar offset.',
    'The viewer can measure C-alpha distances and find nearby residues. Use the actual measurement before quoting a distance.',
  ];
  if (model !== 'flash') guidance.push('The sequence model receives the amino acid letters and the location question. Its candidate residues can fall outside the listed features. An annotation can corroborate part of a candidate without establishing its full function.');
  return [
    baseGuide(protein), ...guidance, 'Biological background: ' + b.context,
    'Additional records: ' + other, 'Further reading: ' + b.readingUrl,
  ].join('\n');
}
