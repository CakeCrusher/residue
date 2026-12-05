import { LiveNavigation } from './live-navigation.js';

const HISTORY_AGE = 35000;
const startsThought = /^\s*(?:Show|Where|Which|What|Why|Take|Can|Could|How|Zoom|Go back|Focus|Continue|Yes|Yeah|Okay|Tell me)\b/;

export class TranscriptObserver {
  constructor({send, context, caption, result, fail, onGate}) {
    this.caption = caption;
    this.nextId = 0;
    this.live = new LiveNavigation({send, context, result, fail, onGate, history:t => this.history(t)});
    this.clear();
  }
  clear() {
    this.live.clear();
    this.turns = [];
    this.events = new Set();
  }
  restoreView(feature, previous) {
    this.live.restore(feature, previous);
  }
  history(turn) {
    const now = Date.now();
    return this.turns.filter(t => t.id < turn.id && now - t.updated < HISTORY_AGE).slice(-6)
      .map(({role, text}) => ({role, text:text.trim().slice(-420)}));
  }
  add(role, text, {append = false, final = false, captionOnly = false, key, eventId, start, end} = {}) {
    if (!text || (eventId && this.events.has(eventId))) return;
    if (eventId) {
      this.events.add(eventId);
      if (this.events.size > 512) this.events.delete(this.events.values().next().value);
    }
    const now = Date.now();
    let turn = key ? this.turns.find(t => t.key === key && t.role === role) : this.turns.findLast(t => t.role === role);
    // Gaps group words into caption lines. The independent 400 ms polling
    // clock keeps running while either speaker is in the middle of a sentence.
    if (turn && !key) {
      const gap = Number.isFinite(start) && Number.isFinite(turn.end) ? start - turn.end : now - turn.updated;
      if (turn.final || turn.captionOnly !== captionOnly || gap > (role === 'visitor' ? 1850 : 1500) ||
          now - turn.updated > 4200 ||
          (startsThought.test(text) && (turn.finalSent || (this.turns.at(-1)?.role !== role && gap > 400))) ||
          (append && /[.!?][”’"']?\s*$/.test(turn.text) && /^\s*[A-Z]/.test(text))) turn = null;
    }
    if (!turn) {
      turn = {id:++this.nextId, role, key, text:'', created:now};
      this.turns.push(turn);
      this.turns = this.turns.filter(t => now - (t.updated ?? now) < HISTORY_AGE).slice(-16);
    }
    const nextText = (append ? turn.text + text : text).slice(-720);
    Object.assign(turn, {text:nextText, updated:now, final, end, captionOnly});
    this.caption({id:turn.id, role, text:nextText.trim(), final});
    this.live.update(turn);
  }
}
