import { visitorThought } from './speech-intent.js';
import { overlapRatio, statementEnded, switchThreshold } from './focus-policy.js';

const POLL = 400;
const CAMERA_INTERVAL = 1200;
const PROPOSAL_LIFETIME = 8500;
const normalize = s => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const signature = s => normalize(s).split(' ').filter(w =>
  !/^(?:uh|um|like|yeah|okay|so|the|a|an|please)$/.test(w)).join(' ');
const changed = (a, b) => signature(a || '') !== signature(b);

const directSelection = out => ['requested_coordinates','measured_structure','view_history'].includes(out.localizer) ||
  out.grounding === 'requested_coordinates' || out.grounding === 'structure_measurement';

// Transcript sampling, Jev approval, GPU inference and camera animation have
// independent clocks. Each speaker's latest words replace their older draft.
export class LiveNavigation {
  constructor({ send, context, history, result, fail, onGate }) {
    Object.assign(this, {send, context, history, result, fail, onGate});
    this.jobs = new Set();
    this.clear();
  }
  clear() {
    clearTimeout(this.timer);
    for (const job of this.jobs) job.controller.abort();
    this.jobs.clear();
    this.turns = new Map();
    this.pending = new Map();
    this.timer = this.full = this.visitor = this.lastView = this.delayed = null;
    this.visitorViewAt = -1;
    this.approvedVisitorId = -1;
  }
  restore(feature, previous = {}) {
    if (feature?.spans?.length) this.lastView = {
      id:null, role:previous.role || 'viewer', topic:previous.topic || feature.label,
      spans:feature.spans, at:previous.at ?? Date.now(), strength:previous.strength ?? .85,
    };
  }
  update(turn) {
    if (turn.captionOnly) return;
    this.turns.set(turn.role, turn);
    if (turn.role === 'visitor' && visitorThought(turn.text)) this.visitor = turn;
    if (this.delayed && statementEnded(turn.text, turn.final)) this.flushView();
    this.schedule();
  }
  schedule() {
    if (!this.timer) this.timer = setTimeout(() => this.tick(), POLL);
  }
  superseded(turn, text, allowNextSentence = false) {
    if (turn.id < this.approvedVisitorId) return true;
    const latestGuide = this.turns.get('guide');
    if (turn.role === 'guide' && latestGuide !== turn &&
        !(allowNextSentence && latestGuide?.id === turn.id + 1 && statementEnded(turn.text, turn.final) &&
          latestGuide.created - turn.updated < 3500)) return true;
    if (turn.role === 'guide' && turn.updated < this.visitorViewAt) return true;
    const now = normalize(turn.text), old = normalize(text);
    if (turn.readbackText && normalize(turn.readbackText).startsWith(old + ' ')) return true;
    if (now === old) return false;
    return !now.startsWith(old + ' ') || /\b(?:instead|actually|no wait|not that|rather than)\b/.test(now.slice(old.length));
  }
  tick() {
    this.timer = null;
    this.flushView();
    const ordered = [...new Set([...this.turns.values(), ...this.pending.values()])]
      .sort((a, b) => Number(b.role === 'visitor') - Number(a.role === 'visitor') || b.id - a.id);
    for (const turn of ordered) {
      const text = turn.text.trim();
      const fresh = text !== turn.polled || (turn.final && !turn.polledFinal && !turn.modeled);
      const queued = turn.approvedText === text && changed(turn.modeled, text);
      const retry = turn.retryAt && Date.now() >= turn.retryAt;
      if (!text || (!fresh && !queued && !retry) || this.jobs.size >= 4) continue;
      const visitorPending = this.visitor && (this.full?.turn === this.visitor ||
        this.visitor.approvedText || this.visitor.text.trim() !== this.visitor.polled);
      const probe = Boolean(this.full || !changed(turn.modeled, text) || this.superseded(turn, text) ||
        (turn.role === 'guide' && visitorPending));
      if (probe && !fresh && !retry) continue;
      if (fresh) turn.retries = 0;
      turn.polled = text;
      turn.polledFinal = turn.final;
      turn.retryAt = null;
      turn.approvedText = null;
      if (!probe && this.pending.get(turn.role) === turn) this.pending.delete(turn.role);
      this.dispatch(turn, text, probe);
    }
    if (this.jobs.size || this.delayed || ordered.some(t => t.text.trim() !== t.polled || t.retryAt ||
      (t.approvedText && !this.superseded(t, t.approvedText)))) this.schedule();
  }
  async dispatch(turn, text, probe) {
    const job = {turn, controller: new AbortController()};
    this.jobs.add(job);
    if (!probe) this.full = job;
    const final = turn.final;
    try {
      const displayed = this.lastView;
      const viewContext = displayed && {source:displayed.role, topic:displayed.turn?.text.trim().slice(-260) || displayed.topic,
        age_ms:Math.max(0,Date.now() - displayed.at), same_utterance:displayed.id === turn.id};
      const out = await this.send({ ...this.context(), ...(viewContext ? {view_context:viewContext} : {}),
        latest: {role: turn.role, text}, history: this.history(turn),
        streaming: true, probe, final, utterance_complete: final }, job.controller.signal);
      if (!this.jobs.has(job)) return;
      this.onGate?.(turn.id, turn.role, out);
      if (out.router === 'jev' && text === turn.text.trim()) turn.lastVote = {text, approved:out.approved};
      if (out.router === 'jev' && out.approved && turn.role === 'visitor' && this.turns.get('visitor') === turn)
        this.approvedVisitorId = Math.max(this.approvedVisitorId, turn.id);
      if (this.superseded(turn, text, !probe && out.spans?.length && out.change_view >= .72)) return;
      if (out.retry && text === turn.text.trim() && (turn.retries || 0) < 2) {
        turn.retries = (turn.retries || 0) + 1;
        turn.retryAt = Date.now() + POLL * 2 ** turn.retries;
        return;
      }
      if (out.router !== 'jev') {
        if (out.retry && !probe && Date.now() >= (this.lastErrorAt || 0) + 8000) {
          this.lastErrorAt = Date.now();
          this.fail(new Error('Jev is temporarily unavailable.'), {id:turn.id, role:turn.role, text, final});
        }
        return;
      }
      if (!out.approved) return;
      if (out.hold_view) {
        if (text === turn.text.trim()) {
          turn.approvedText = null;
          if (this.delayed?.turn === turn) this.delayed = null;
        }
        return;
      }
      if (out.localizer === 'viewer_readback') {
        turn.readbackText = turn.modeled = text;
        turn.approvedText = null;
        if (this.delayed?.turn === turn) this.delayed = null;
        this.result(out, {id:turn.id, role:turn.role, text, final, streaming:true});
        return;
      }
      if (probe) {
        if (text === turn.text.trim() && changed(turn.modeled, text)) {
          turn.approvedText = text;
          this.pending.set(turn.role, turn);
        }
        return;
      }
      turn.finalSent = true;
      if (out.localizer === 'tuned-unavailable') {
        this.fail(new Error('Clairic Flash is temporarily unavailable.'), {id:turn.id, role:turn.role, text, final});
        return;
      }
      if (out.localizer || out.action || out.spans?.length) turn.modeled = text;
      if (turn.approvedText && !changed(turn.modeled, turn.approvedText)) turn.approvedText = null;
      if (out.spans?.length) {
        if (displayed === this.lastView) this.proposeView(out, turn, text, final);
      } else {
        if (out.action === 'whole_protein') this.lastView = this.delayed = null;
        this.result(out, {id:turn.id, role:turn.role, text, final, streaming:true});
      }
    } catch (e) {
      if (this.jobs.has(job) && !probe && !job.controller.signal.aborted) this.fail(e, {id:turn.id, role:turn.role, text, final});
    } finally {
      if (this.jobs.delete(job)) {
        if (this.full === job) this.full = null;
        this.schedule();
      }
    }
  }
  proposeView(out, turn, text, final) {
    const view = this.lastView, now = Date.now();
    if (turn.role === 'guide' && now - turn.updated > PROPOSAL_LIFETIME) return;
    if (!view) return this.applyView(out, turn, text, final, out.forward ?? .8);
    const overlap = overlapRatio(view.spans, out.spans);
    const recenter = overlap === 1 && turn.role === 'visitor' && view.id !== turn.id &&
      /\b(?:recenter|refocus|zoom (?:back )?in|focus (?:on )?(?:that|this|it|again))\b/i.test(text);
    const direct = directSelection(out) || recenter;
    if (!direct && overlap === 1) {
      if (this.delayed?.turn === turn) this.delayed = null;
      return;
    }
    const same = view.id === turn.id;
    if (same && view.refined && !direct) return;
    let strength = direct ? 1 : out.change_view ?? 0;
    if (!direct && out.selection === 'best_available') strength *= .85;
    const previous = this.delayed;
    // Consistent full-set predictions can corroborate a change. A series of
    // different sets cannot accumulate votes or be played back as a tour.
    if (!direct && previous?.turn === turn && previous.text !== text && strength >= .6 &&
        overlapRatio(previous.out.spans, out.spans) >= .8) strength = Math.min(1, strength + .04);
    const floor = switchThreshold(turn.role, same, 120000, view.strength);
    if (strength + .0001 < floor) {
      if (previous?.turn === turn && text === turn.text.trim()) this.delayed = null;
      return;
    }
    if (previous?.turn.role === 'visitor' && turn.role === 'guide') return;
    this.delayed = {out, turn, text, final, strength, direct, overlap, at:now};
    this.flushView();
  }
  flushView() {
    const proposal = this.delayed, view = this.lastView;
    if (!proposal || !view) return;
    const {out, turn, text, final, strength, direct} = proposal;
    const now = Date.now(), age = now - view.at, same = view.id === turn.id;
    const guide = turn.role === 'guide';
    if (now - proposal.at > PROPOSAL_LIFETIME || (guide && now - turn.updated > PROPOSAL_LIFETIME) ||
        this.superseded(turn, text, true)) {
      this.delayed = null;
      return;
    }
    if (guide && this.visitor?.id > turn.id && this.visitor.lastVote?.text !== this.visitor.text.trim()) return;
    if (changed(text, turn.text)) return;
    const speaking = this.turns.get('guide');
    const guideHasFloor = speaking && (!this.visitor || speaking.updated >= this.visitor.updated) &&
      !statementEnded(speaking.text, speaking.final) && now - speaking.updated < 1900;
    if (!direct && guideHasFloor) return;
    // A complete multi-range prediction is displayed in one frame. While a
    // presenter is speaking, the existing selection stays through the clause.
    if (!direct && (guide || same)) {
      const ended = statementEnded(turn.text, turn.final) || now - turn.updated >= 1900;
      if (!ended) return;
    }
    const minimumAge = direct || (!guide && !same) ? CAMERA_INTERVAL : guide ? 4200 : 3000;
    if (age < minimumAge || strength < switchThreshold(turn.role, same, age, view.strength)) return;
    const near = proposal.overlap >= .8;
    this.applyView(near && !direct ? {...out, keep_camera:true} : out, turn, text, final, strength);
  }
  applyView(out, turn, text, final, strength) {
    const previous = this.lastView;
    this.delayed = null;
    this.lastView = {id:turn.id, role:turn.role, turn, topic:text, spans:out.spans,
      at:Date.now(), strength, refined:previous?.id === turn.id};
    if (turn.role === 'visitor') this.visitorViewAt = Date.now();
    this.result(out, {id:turn.id, role:turn.role, text, final, streaming:true});
  }
}
