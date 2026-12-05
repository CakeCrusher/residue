import { visitorThought } from './speech-intent.js';

const POLL = 400;
const CAMERA_INTERVAL = 1200;
const normalize = s => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const signature = s => normalize(s).split(' ').filter(w =>
  !/^(?:uh|um|like|yeah|okay|so|the|a|an|please)$/.test(w)).join(' ');
const changed = (a, b) => signature(a || '') !== signature(b);

function similarSpans(left, right) {
  if (!left?.length || !right?.length) return false;
  const sites = new Set(left.flatMap(s => Array.from({length: s.end - s.start + 1}, (_, i) => s.start + i)));
  let overlap = 0, total = sites.size;
  for (const {start, end} of right) for (let i = start; i <= end; i++) {
    if (sites.has(i)) overlap++;
    else total++;
  }
  return overlap / total >= .8;
}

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
  update(turn) {
    if (turn.captionOnly) return;
    this.turns.set(turn.role, turn);
    if (turn.role === 'visitor' && visitorThought(turn.text)) this.visitor = turn;
    this.schedule();
  }
  schedule() {
    if (!this.timer) this.timer = setTimeout(() => this.tick(), POLL);
  }
  superseded(turn, text) {
    if (turn.id < this.approvedVisitorId ||
        (turn.role === 'guide' && this.turns.get('guide') !== turn)) return true;
    if (turn.role === 'guide' && turn.updated < this.visitorViewAt) return true;
    const now = normalize(turn.text), old = normalize(text);
    if (turn.readbackText && normalize(turn.readbackText).startsWith(old + ' ')) return true;
    if (now === old) return false;
    return !now.startsWith(old + ' ') || /\b(?:instead|actually|no wait|not that|rather than)\b/.test(now.slice(old.length));
  }
  tick() {
    this.timer = null;
    if (this.delayed && Date.now() - this.lastView.at >= CAMERA_INTERVAL) {
      const {out, turn, text, final} = this.delayed;
      this.delayed = null;
      if (!this.superseded(turn, text)) this.show(out, turn, text, final);
    }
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
      const out = await this.send({ ...this.context(), latest: {role: turn.role, text}, history: this.history(turn),
        streaming: true, probe, final, utterance_complete: final }, job.controller.signal);
      if (!this.jobs.has(job)) return;
      this.onGate?.(turn.id, turn.role, out);
      if (out.router === 'jev' && out.approved && turn.role === 'visitor' && this.turns.get('visitor') === turn)
        this.approvedVisitorId = Math.max(this.approvedVisitorId, turn.id);
      if (this.superseded(turn, text)) return;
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
      if (out.spans?.length && this.lastView && Date.now() - this.lastView.at < CAMERA_INTERVAL) {
        if (this.delayed?.turn.role !== 'visitor' || turn.role === 'visitor')
          this.delayed = {out, turn, text, final};
      } else this.show(out, turn, text, final);
    } catch (e) {
      if (this.jobs.has(job) && !probe && !job.controller.signal.aborted) this.fail(e, {id:turn.id, role:turn.role, text, final});
    } finally {
      if (this.jobs.delete(job)) {
        if (this.full === job) this.full = null;
        this.schedule();
      }
    }
  }
  show(out, turn, text, final) {
    if (out.spans?.length || out.action) {
      const sameTurn = this.lastView?.id === turn.id;
      if (sameTurn && similarSpans(this.lastView.spans, out.spans)) out = {...out, keep_camera:true};
      this.lastView = {id:turn.id, at:Date.now(), spans:out.spans};
      this.delayed = null;
      if (turn.role === 'visitor') this.visitorViewAt = Date.now();
    }
    this.result(out, {id:turn.id, role:turn.role, text, final, streaming:true});
  }
}
