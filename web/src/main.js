import { briefings } from './briefings.js';
import { startLog, speakLog, siteLog, gateLog } from './session-log.js';
import './studio.css';
import { proteins } from './catalog.js';
import { measurementById } from '../worker/geometry.js';
import { selectedEvidenceReply } from './delegation.js';
import { assignHighlights } from './highlights.js';
import { createMoleculeView } from './molecule.js';
import { TranscriptObserver } from './observer.js';
import { liveVoice, transcription } from './voice.js';
import { showSequence } from './sequence.js';

const $ = (id) => document.getElementById(id);
const studio = document.querySelector('.studio');
const named = (tag, text, cls) => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  el.textContent = text;
  return el;
};
function icon(name, cls) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  if (cls) el.setAttribute('class', cls);
  el.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(el.namespaceURI, 'use');
  use.setAttribute('href', `#${name}`);
  el.append(use);
  return el;
}
const range = ({ start, end }) => (start === end ? String(start) : `${start}–${end}`);
let protein,
  focused,
  currentVoice,
  voiceState = 'off',
  voiceMode = 'live',
  selection = 0,
  statusTimer,
  micEpoch = 0,
  openMenu;
try {
  voiceMode = localStorage.getItem('residue.voice-mode') === 'transcribe' ? 'transcribe' : 'live';
} catch {}
const visits = new Map();
let speakingTimer;
let selectedEvidence = null;
let lastFocusContext = null;
let locating = null;
let lastFocusTurn = null;
let manualViewTimer;
const keepFocus = new URLSearchParams(location.search);
const requestedModel = keepFocus.get('model');
const spanModel = ['flash', 'tuned'].includes(requestedModel) ? requestedModel : 'auto';
const initialProtein = proteins.find((p) => p.id === keepFocus.get('protein')) || proteins[0];
function stageFrame({ width, height }) {
  if (width <= 680)
    return {
      left: width * 0.035,
      top: height * 0.115,
      width: width * 0.93,
      height: height * (focused ? 0.49 : 0.55),
    };
  return { left: width * 0.32, top: height * 0.085, width: width * 0.65, height: height * 0.73 };
}
const view = createMoleculeView($('molecule'), {
  frame: stageFrame,
  palette: { ribbon: '#efe8cb', secondChain: '#a6c8b6', depth: '#213c2e' },
  onStatus(e) {
    $('molecule').dataset.renderer = e.mode;
    if (e.state === 'loading') {
      $('model-loading').hidden = false;
      $('model-loading').textContent = 'Loading structure…';
    }
    if (e.state === 'ready') $('model-loading').hidden = true;
  },
  onFocus(e) {
    clearTimeout(manualViewTimer);
    $('molecule').dataset.focusCount = String(e.observedCount);
  },
  onManualView(action) {
    if (voiceState !== 'listening' || voiceMode !== 'live') return;
    clearTimeout(manualViewTimer);
    manualViewTimer = setTimeout(() => currentVoice?.inform?.(
      'Silent viewer update. The visitor ' + action + '. The view shows ' + (focused?.label || protein.commonName) + '.',
    ), 350);
  },
  onMeasurement(value) {
    const mark = $('distance-mark');
    mark.hidden = !value;
    if (!value) return;
    const [a, b] = value.points;
    const dx = b.x - a.x,
      dy = b.y - a.y;
    const line = mark.firstElementChild,
      label = mark.lastElementChild;
    line.style.width = Math.hypot(dx, dy).toFixed(1) + 'px';
    line.style.transform = `translate(${a.x.toFixed(1)}px,${a.y.toFixed(1)}px) rotate(${Math.atan2(dy, dx)}rad)`;
    label.style.transform = `translate(${((a.x + b.x) / 2).toFixed(1)}px,${((a.y + b.y) / 2 - 9).toFixed(1)}px) translate(-50%,-100%)`;
    const text = value.angstroms.toFixed(1) + ' Å';
    if (label.textContent !== text) label.textContent = text;
  },
  onAnchor(point) {
    const marker = $('site-marker');
    if (!point?.visible || !focused) {
      marker.hidden = true;
      return;
    }
    const text =
      { zinc: 'Zn²⁺', calcium: 'Ca²⁺', chromophore: 'Chromophore' }[point.kind] ??
      `${protein.sequence[focused.spans[0].start - 1]}${focused.spans[0].start}`;
    if (marker.lastElementChild.textContent !== text) marker.lastElementChild.textContent = text;
    marker.hidden = false;
    marker.classList.toggle('reverse', point.x > studio.clientWidth - 125);
    marker.style.transform = `translate3d(${point.x.toFixed(1)}px,${point.y.toFixed(1)}px,0)`;
  },
});

function say(role, text, ttl = 0) {
  clearTimeout(statusTimer);
  if (!text) {
    $('caption').hidden = true;
    return;
  }
  $('caption-role').textContent = role;
  $('caption-text').textContent = text;
  $('caption').hidden = false;
  if (ttl)
    statusTimer = setTimeout(() => {
      $('caption').hidden = true;
    }, ttl);
}
async function send(body, signal) {
  const modelTurn = spanModel !== 'flash' && !body.probe && (body.streaming || body.final) && body.latest.role === 'visitor';
  if (modelTurn) {
    locating = signal;
    updateAction();
  }
  const timer = spanModel === 'flash' && !body.probe ? setTimeout(() => {
    if (!signal.aborted) say('Viewer', 'Checking the sequence and its records…');
  }, 4500) : null;
  try {
    const res = await fetch('/api/observe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(body.probe ? 6000 : 85000)]),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'The connection was interrupted.');
    return data;
  } finally {
    clearTimeout(timer);
    if (locating === signal) {
      locating = null;
      updateAction();
    }
  }
}
const observer = new TranscriptObserver({
  send,
  onGate: gateLog,
  context: () => ({
    protein_id: protein.id,
    focus: focused?.id ?? null,
    ...(focused ? {color_slots:focused.highlights.map(row => row.slot)} : {}),
    visited: visits.get(protein.id) || [],
    model: spanModel,
  }),
  caption: ({ id, role, text }) => {
    speakLog(role, text, id);
    studio.dataset.speaking = role;
    clearTimeout(speakingTimer);
    if (voiceState === 'listening' && !locating)
      $('voice-label').textContent = role === 'guide' ? 'Guide speaking' : 'Listening to you';
    speakingTimer = setTimeout(() => {
      delete studio.dataset.speaking;
      updateAction();
    }, 900);
    say(role === 'guide' ? 'Guide' : 'You', text, 8000);
  },
  fail: (e) =>
    say(
      '',
      e.name === 'TimeoutError'
        ? 'The response took too long. Please try asking again.'
        : e.message,
      9500,
    ),
  result: (data, turn) => {
    if (data.protein_id !== protein.id) return;
    studio.dataset.router = data.router;
    studio.dataset.localizer = data.localizer ?? '';
    if (data.localizer === 'viewer_readback') {
      if (voiceMode === 'transcribe' && turn.final) say('Viewer', data.reply, 6500);
      return;
    }
    if (data.action === 'whole_protein') {
      if ($('sequence-dialog').open) $('sequence-dialog').close();
      if (focused) resetView();
      return;
    }
    if (data.action === 'open_sequence' || data.action === 'close_sequence') {
      if (data.action === 'open_sequence') showSequence(protein, focused);
      else if ($('sequence-dialog').open) $('sequence-dialog').close();
      currentVoice?.inform?.(
        data.action === 'open_sequence'
          ? 'The reference sequence is visible with the current selection highlighted.'
          : 'The three-dimensional structure is visible again.',
      );
      return;
    }
    let feature = data.view || protein.features.find((f) => f.id === data.feature);
    if (data.grounding === 'sequence_prediction' && data.spans.length) {
      const observed = data.spans.some((s) =>
        protein.observedSpans.some((o) => s.start <= o.end && s.end >= o.start),
      );
      feature = {
        id: 'estimate-' + data.spans.map(range).join(','),
        label: data.matched_label || 'Predicted region',
        description: data.reply,
        spans: data.spans,
        sourceUrl:
          data.source_url ||
          `https://www.uniprot.org/uniprotkb/${protein.id}/entry#sequence-features`,
        estimate: true,
        tentative: data.selection === 'best_available',
        needsResearch: Boolean(data.needs_research),
        sequenceOnly: !observed,
      };
    }
    if (
      turn.role === 'visitor' &&
      turn.final &&
      focused &&
      (!feature || feature.id === focused.id)
    ) {
      const reply = selectedEvidenceReply(turn.text, selectedEvidence, focused.estimate);
      if (reply) {
        if (voiceMode === 'live') currentVoice?.inform?.(reply);
        else say('Viewer', reply, 10000);
        return;
      }
    }
    if (feature) {
      const spoken = turn.final || turn.streaming;
      const refocus = data.localizer === 'tuned-flash' && turn.role === 'visitor' && spoken && lastFocusTurn !== turn.id;
      if (feature.id !== focused?.id || refocus) {
        focusOn(feature, data.keep_camera, turn, data.change_view ?? data.forward);
        siteLog(feature, data, turn);
        currentVoice?.show(focused, turn.role, visits.get(protein.id), data.guide_note, turn.text, {
          keepCamera: Boolean(data.keep_camera), observed: Number($('molecule').dataset.focusCount),
        });
      } else if (turn.role === 'visitor' && turn.final && data.reply)
        currentVoice?.inform?.(data.reply);
      if (turn.role === 'visitor' && spoken) lastFocusTurn = turn.id;
      if (voiceMode === 'transcribe') say('You', turn.text, 3300);
    } else if (
      turn.final &&
      turn.role === 'visitor' &&
      voiceMode === 'live' &&
      voiceState === 'listening' &&
      data.reply
    ) {
      currentVoice?.inform?.(data.reply);
    } else if (
      turn.final &&
      turn.role === 'visitor' &&
      (voiceMode !== 'live' || voiceState === 'off')
    ) {
      say(
        '',
        data.reply ||
          (data.related < 0.54
            ? `I can help you explore ${protein.commonName}.`
            : 'Try asking about a specific site in this protein.'),
        9500,
      );
    }
  },
});

function toggleMenu(name, show) {
  if (openMenu && openMenu !== name) toggleMenu(openMenu, false);
  const isOpen = show ?? $(name).hidden;
  $(name).hidden = !isOpen;
  const owner = { collection: 'collection-button', modes: 'mode-button' }[name];
  $(owner).setAttribute('aria-expanded', String(isOpen));
  openMenu = isOpen ? name : null;
}
for (const [id, menu] of [
  ['collection-button', 'collection'],
  ['mode-button', 'modes'],
])
  $(id).addEventListener('click', () => toggleMenu(menu));
document.addEventListener('pointerdown', (e) => {
  if (openMenu && !$(openMenu).parentElement.contains(e.target)) toggleMenu(openMenu, false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && openMenu) {
    const menu = openMenu;
    toggleMenu(menu, false);
    $({ collection: 'collection-button', modes: 'mode-button' }[menu]).focus();
  }
});

function chooseProtein(p) {
  if (p.id === protein?.id) return;
  ++selection;
  const seq = selection;
  stopVoice();
  observer.clear();
  say('', '');
  if (openMenu) toggleMenu(openMenu, false);
  protein = p;
  focused = null;
  studio.classList.remove('focused');
  $('feature').hidden = true;
  studio.style.setProperty('--accent', p.color);
  studio.dataset.protein = p.id;
  delete studio.dataset.feature;
  delete studio.dataset.router;
  delete studio.dataset.localizer;
  $('species').textContent = p.species;
  $('protein-name').textContent = p.name;
  const intro = briefings[p.id];
  $('description').textContent = intro?.intro || p.shortDescription;
  $('curiosity').textContent = intro?.tour?.[0]?.hook || '';
  $('reading').href = intro?.readingUrl || 'https://www.uniprot.org/uniprotkb/' + p.id + '/entry';
  const theme = document.querySelector('meta[name="theme-color"]');
  theme.content = { P42212: '#182b22', P00918: '#142c3a', P01308: '#36202c', P0DP23: '#25283f' }[
    p.id
  ];
  const link = named('a', p.pdb);
  link.href = `https://www.rcsb.org/structure/${p.pdb}`;
  link.rel = 'noopener';
  link.target = '_blank';
  link.setAttribute('aria-label', `Open experimental structure ${p.pdb} in the Protein Data Bank`);
  link.append(icon('external'));
  const count = named('button', `${p.sequence.length} residues`);
  count.type = 'button';
  count.setAttribute('aria-label', 'View the full amino acid sequence');
  count.addEventListener('click', () => showSequence(protein, focused));
  $('metrics').replaceChildren(
    link,
    named('i', '', 'sep'),
    count,
    named('i', '', 'sep'),
    named('span', `${p.resolution.toFixed(2)} Å`),
  );
  for (const button of $('protein-options').children)
    button.setAttribute('aria-pressed', String(button.dataset.protein === p.id));
  setUrl();
  $('model-loading').hidden = false;
  $('model-loading').textContent = 'Loading structure…';
  view
    .load(p)
    .then(() => {
      if (seq === selection) $('model-loading').hidden = true;
    })
    .catch(() => {
      if (seq === selection) {
        $('model-loading').textContent = 'The structure could not load. Reload to try again.';
        $('model-loading').hidden = false;
      }
    });
}
function focusOn(f, keepCamera = false, turn, strength) {
  selectedEvidence = null;
  delete studio.dataset.research;
  f = {...f, highlights:assignHighlights(f.spans, focused?.highlights)};
  focused = f;
  lastFocusContext = {topic:turn?.text || f.label, role:turn?.role || 'viewer', strength:strength ?? .85, at:Date.now()};
  const visited = visits.get(protein.id) || [];
  visits.set(protein.id, [...visited.filter((id) => id !== f.id), f.id].slice(-80));
  studio.classList.add('focused');
  studio.dataset.feature = f.id;
  $('feature').hidden = false;
  $('feature-state').textContent = f.estimate
    ? (f.tentative ? 'Clairic Flash · Tentative estimate' : 'Clairic Flash · Model estimate')
    : f.measurement
      ? 'Measured in ' + protein.pdb
      : f.sequenceOnly
        ? 'In the sequence'
        : 'In focus';
  $('coverage-note').hidden = !f.sequenceOnly;
  $('coverage-note').textContent = f.sequenceOnly
    ? `These residues have no coordinates in ${protein.pdb}. Open Sequence to see them.`
    : '';
  const measure = f.measurement;
  $('feature-label').textContent =
    measure?.kind === 'distance'
      ? 'Residues ' + measure.positions.join(' and ')
      : measure?.kind === 'neighbors'
        ? 'Neighbors of residue ' + measure.anchor
        : f.label;
  const spans = $('feature-spans');
  spans.replaceChildren();
  for (const s of f.highlights.slice(0, 4)) {
    const chip = named('button', range(s));
    chip.type = 'button';
    chip.className = 'range-color';
    chip.style.setProperty('--range-color', s.hex);
    chip.title = s.color + ' · ' + range(s);
    chip.setAttribute('aria-label', s.color + ', residues ' + range(s) + '. Open in sequence');
    chip.addEventListener('click', () => showSequence(protein, f, s.start));
    if (f.spans.length === 1 && s.end - s.start < 8)
      chip.append(named('b', protein.sequence.slice(s.start - 1, s.end)));
    spans.append(chip);
  }
  if (f.spans.length > 4) {
    const more = named('button', `+${f.spans.length - 4} more`);
    more.type = 'button';
    more.addEventListener('click', () => showSequence(protein, f, f.spans[4].start));
    spans.append(more);
  }
  $('feature-spans').setAttribute(
    'aria-label',
    `UniProt residues ${f.spans.map(range).join(', ')}`,
  );
  $('feature-description').textContent =
    measure?.kind === 'distance'
      ? `Their backbone alpha carbons are ${measure.angstroms.toFixed(1)} Å apart in this structure. One angstrom is a tenth of a nanometer.`
      : f.description;
  $('feature-source').href = f.sourceUrl;
  $('feature-source').firstChild.textContent = f.estimate ? 'Reference sequence ' : 'Source ';
  view.setFrame(stageFrame);
  view.focus(f.spans, f.measurement, keepCamera, f.highlights);
  setUrl();
}
function resetView() {
  observer.clear();
  currentVoice?.clearView?.();
  focused = null;
  selectedEvidence = null;
  delete studio.dataset.research;
  studio.classList.remove('focused');
  delete studio.dataset.feature;
  $('feature').hidden = true;
  view.setFrame(stageFrame);
  view.reset();
  say('', '');
  setUrl();
}
function setUrl() {
  const u = new URL(location.href);
  u.searchParams.set('protein', protein.id);
  u.searchParams.delete('site');
  u.searchParams.delete('range');
  u.searchParams.delete('measure');
  if (focused && !focused.estimate) {
    if (focused.measurement) u.searchParams.set('measure', focused.id);
    else if (protein.features.some((f) => f.id === focused.id))
      u.searchParams.set('site', focused.id);
    else
      u.searchParams.set(
        'range',
        focused.spans.map((s) => (s.start === s.end ? s.start : s.start + '-' + s.end)).join(','),
      );
  }
  history.replaceState(null, '', u);
}
for (const p of proteins) {
  const b = named('button', '');
  b.type = 'button';
  b.dataset.protein = p.id;
  const swatch = named('i', '', 'choice-color');
  swatch.style.setProperty('--c', p.color);
  const label = named('span', p.name);
  label.append(named('small', `${p.species} · ${p.pdb}`));
  b.append(swatch, label, icon('check', 'choice-check'));
  b.addEventListener('click', () => {
    toggleMenu('collection', false);
    chooseProtein(p);
    $('collection-button').focus();
  });
  $('protein-options').append(b);
}
$('reset').addEventListener('click', resetView);
$('molecule').addEventListener('keydown', (e) => {
  if (e.key === 'Home' && focused) resetView();
});
$('view-sequence').addEventListener('click', () => showSequence(protein, focused));
$('feature-source').addEventListener('click', (event) => {
  if (!selectedEvidence || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const evidence = selectedEvidence;
  $('evidence-title').textContent =
    'Evidence for ' +
    (evidence.spans.length > 3
      ? evidence.spans.length + ' regions'
      : evidence.spans.map(range).join(', '));
  $('evidence-summary').textContent = evidence.summary;
  const links = evidence.sources.map((source) => {
    const a = named('a', source.label);
    a.target = '_blank';
    a.rel = 'noopener';
    a.href = source.url;
    a.append(icon('external'));
    return a;
  });
  $('evidence-links').replaceChildren(...links);
  $('evidence-dialog').showModal();
});
$('close-evidence').addEventListener('click', () => $('evidence-dialog').close());
function updateAction() {
  const mic = $('microphone');
  const running = voiceState !== 'off';
  mic.classList.toggle('listening', voiceState === 'listening');
  mic.classList.toggle('connecting', voiceState === 'connecting');
  mic.setAttribute('aria-label', running ? 'Stop microphone' : 'Start microphone');
  mic.title = running ? 'Stop microphone' : 'Start microphone';
  $('mic-icon').setAttribute('href', running ? '#stop' : '#mic');
  $('voice-label').textContent =
    voiceState === 'connecting'
      ? 'Connecting…'
      : voiceState === 'listening'
        ? (locating ? 'Following your question…' : 'Listening')
        : voiceMode === 'live'
          ? 'Start a conversation'
          : 'Start listening';
  studio.dataset.voiceState = voiceState;
}
function stopVoice() {
  ++micEpoch;
  observer.clear();
  clearTimeout(manualViewTimer);
  locating = null;
  clearTimeout(speakingTimer);
  delete studio.dataset.speaking;
  currentVoice?.stop();
  currentVoice = null;
  voiceState = 'off';
  updateAction();
}
function startVoice() {
  observer.clear();
  observer.restoreView(focused, lastFocusContext || undefined);
  startLog(protein);
  const epoch = ++micEpoch;
  const active = () => epoch === micEpoch;
  const opts = {
    protein,
    model: spanModel,
    onEvidence: (feature, research) => {
      if (!active() || feature.id !== focused?.id) return;
      selectedEvidence = research;
      const overlap = research.evidence?.[0];
      $('feature-description').textContent =
        feature.estimate && overlap && research.selected_residues
          ? `${overlap.overlap} of the ${research.selected_residues} predicted residues overlap the annotation “${overlap.label}”. ${research.coverage}`
          : research.display_summary || research.summary;
      studio.dataset.research = research.uniprot;
      if (research.sources?.length) {
        $('feature-source').href = research.sources[0].url;
        $('feature-source').firstChild.textContent = 'Evidence ';
      }
    },
    onLine: (role, text, meta) => {
      if (active()) observer.add(role, text, meta);
    },
    onState: (s) => {
      if (active()) {
        voiceState = s;
        updateAction();
        if (s === 'listening' && voiceMode === 'live' && focused)
          currentVoice?.show(
            focused,
            'context',
            visits.get(protein.id),
            'This was already selected when the visitor connected.',
          );
        else if (s === 'listening' && voiceMode === 'live')
          currentVoice?.inform?.(
            'The whole molecule is on screen. Wait for a viewer update before describing a highlight.',
          );
        if (s === 'listening')
          say(
            '',
            voiceMode === 'live' ? 'GPT Live is listening.' : 'Transcribing your voice.',
            2300,
          );
      }
    },
    onError: (text) => {
      if (active()) {
        stopVoice();
        say('', text, 10000);
      }
    },
    onStop: (text) => {
      if (active()) {
        stopVoice();
        say('', text, 6500);
      }
    },
  };
  try {
    voiceState = 'connecting';
    updateAction();
    currentVoice = voiceMode === 'live' ? liveVoice(opts) : transcription(opts);
  } catch (e) {
    opts.onError(e.message);
  }
}
function updateMode() {
  const live = voiceMode === 'live';
  $('mode-name').textContent = live ? 'Voice guide' : 'Transcribe';
  updateAction();
  $('mode-icon').setAttribute('href', live ? '#spark' : '#wave');
  for (const b of $('modes').querySelectorAll('[data-mode]'))
    b.setAttribute('aria-pressed', String(b.dataset.mode === voiceMode));
  studio.dataset.voiceMode = voiceMode;
}
let lastPreparation = -Infinity;
function prepareForVoice() {
  if (!protein || spanModel === 'flash' || document.hidden || performance.now() - lastPreparation < 240000) return;
  lastPreparation = performance.now();
  fetch('/api/prepare', {
    method: 'POST', headers: {'Content-Type':'application/json'},
    body: JSON.stringify({protein_id:protein.id}), signal: AbortSignal.timeout(16000),
  }).catch(() => {});
}
// A human entering the studio can start the remote model while reading the
// protein introduction. A page load, idle tab or presentation slide spends no GPU.
for (const type of ['pointermove', 'pointerdown', 'keydown']) {
  document.addEventListener(type, prepareForVoice, {once:true, passive:true});
}
$('microphone').addEventListener('pointerenter', prepareForVoice);
$('microphone').addEventListener('focus', prepareForVoice);
$('microphone').addEventListener('click', () => {
  if (voiceState === 'off') startVoice();
  else {
    stopVoice();
    say('', 'Microphone off.', 1800);
  }
});
for (const b of $('modes').querySelectorAll('[data-mode]'))
  b.addEventListener('click', () => {
    if (voiceMode !== b.dataset.mode) {
      stopVoice();
      observer.clear();
      say('', '');
      voiceMode = b.dataset.mode;
      try {
        localStorage.setItem('residue.voice-mode', voiceMode);
      } catch {}
      updateMode();
    }
    toggleMenu('modes', false);
    $('mode-button').focus();
  });
window.addEventListener('pagehide', () => {
  stopVoice();
  observer.clear();
});
chooseProtein(initialProtein);
updateMode();
const initialSite = initialProtein.features.find((f) => f.id === keepFocus.get('site'));
if (initialSite) focusOn(initialSite);
else if (keepFocus.has('measure')) {
  const measured = measurementById(initialProtein, keepFocus.get('measure'));
  if (measured) focusOn(measured);
} else if (keepFocus.has('range')) {
  const parts = keepFocus.get('range').split(',').slice(0, 50);
  const spans = parts
    .map((p) => /^(\d+)(?:-(\d+))?$/.exec(p))
    .filter(Boolean)
    .map((m) => ({ start: Number(m[1]), end: Number(m[2] || m[1]) }));
  if (
    spans.length === parts.length &&
    spans.every(
      (s, i) =>
        s.start >= 1 &&
        s.end >= s.start &&
        s.end <= protein.sequence.length &&
        (!i || s.start > spans[i - 1].end),
    )
  )
    focusOn({
      id: 'range-' + parts.join('.'),
      label: 'Selected residues',
      needsResearch: true,
      description: 'These positions refer to the canonical ' + protein.commonName + ' sequence.',
      spans,
      sourceUrl: 'https://www.uniprot.org/uniprotkb/' + protein.id + '/entry#sequence-features',
      sequenceOnly: !spans.some((s) =>
        protein.observedSpans.some((o) => s.start <= o.end && o.start <= s.end),
      ),
    });
}
