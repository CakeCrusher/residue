import { clearSessions, isHistoryKey, protectLegacySessions, readSessions, saveSession } from './session-storage.js';

const box = document.getElementById('session-dialog');
const access = document.getElementById('session-log');
let current, persistTimer, dirty = false;
function history() {
  try { return readSessions(localStorage, current); } catch { return current?.lines.length ? [current] : []; }
}
const persist = () => {
  if (!dirty || !current) return;
  try {
    saveSession(localStorage, current);
    dirty = false;
  } catch {}
};
window.addEventListener('pagehide', persist);
const save = () => {
  dirty = true;
  current.updatedAt = new Date().toISOString();
  access.hidden = false;
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persist, 350);
};
export function startLog(protein) {
  clearTimeout(persistTimer);
  persist();
  dirty = false;
  current = { name: protein.commonName, time: new Date().toISOString(), lines: [] };
}
export function speakLog(role, text, id) {
  if (!current || !text) return;
  let line = current.lines.findLast((r) => r.id === id && r.role === role);
  if (!line) {
    line = { role, id, text: '' };
    current.lines.push(line);
  }
  line.text = text.trim().slice(-1200);
  current.lines = current.lines.slice(-65);
  save();
}
export function siteLog(feature, result = {}, turn) {
  if (!current) return;
  const range = feature.spans
    .map((s) => (s.start === s.end ? s.start : s.start + '–' + s.end))
    .join(', ');
  current.lines.push({ role: 'Viewer', text: feature.label, site: range,
    at_ms:Math.max(0,Date.now() - Date.parse(current.time)), trigger:turn?.id, speaker:turn?.role,
    framing:result.keep_camera ? 'preserved' : 'focused',
    ...(Number.isFinite(result.change_view) ? {change_view:result.change_view} : {}),
    ...(result.localizer === 'tuned-flash' ? { model: 'Clairic Flash', version: result.model_version, selection: result.selection } : {}) });
  save();
}
export function gateLog(id, role, result) {
  const line = current?.lines.findLast(r => r.id === id && r.role === role);
  if (!line || result.router !== 'jev') return;
  const gate = line.gate ||= {checks:0, approvals:0, predictions:0};
  gate.checks++;
  if (result.approved) gate.approvals++;
  if (result.hold_view) gate.held = (gate.held || 0) + 1;
  if (result.localizer === 'tuned-flash') gate.predictions++;
  save();
}
access.addEventListener('click', () => {
  const wrap = document.getElementById('session-lines');
  wrap.replaceChildren();
  for (const s of history().reverse()) {
    const title = document.createElement('h3');
    title.textContent =
      s.name +
      ' · ' +
      new Date(s.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    wrap.append(title);
    for (const line of s.lines) {
      const card = document.createElement('div');
      card.className = 'session-entry';
      const name = document.createElement('strong');
      name.textContent = { visitor: 'You', guide: 'Guide', Viewer: 'Viewer' }[line.role] || 'Guide';
      const body = document.createElement('p');
      body.textContent = line.text;
      card.append(name, body);
      if (line.gate) {
        const stats = document.createElement('small');
        const {approvals, checks, predictions} = line.gate;
        stats.textContent = 'Jev approved ' + approvals + '/' + checks + ' checks · Clairic Flash returned ' + predictions + (predictions === 1 ? ' prediction' : ' predictions');
        card.append(stats);
      }
      if (line.site) {
        const s = document.createElement('small');
        const origin = line.model ? ' · ' + line.model + (line.selection === 'best_available' ? ' · tentative' : '') : '';
        s.textContent = 'Residues ' + line.site + origin;
        card.append(s);
      }
      wrap.append(card);
    }
  }
  box.showModal();
});
document.getElementById('close-session').addEventListener('click', () => box.close());
document.getElementById('clear-sessions').addEventListener('click', () => {
  clearTimeout(persistTimer);
  dirty = false;
  current = null;
  try { clearSessions(localStorage); } catch {}
  access.hidden = true;
  box.close();
});
window.addEventListener('storage', event => {
  if (event.key !== null && !isHistoryKey(event.key)) return;
  if (event.key === 'residue.voice-sessions.v1') {
    try { protectLegacySessions(localStorage); } catch {}
  }
  if (current && (!event.key || (event.key === 'residue.voice-history-cleared' && current.time <= event.newValue))) {
    clearTimeout(persistTimer);
    dirty = false;
    current = null;
  }
  access.hidden = !history().length;
});
// Seed independent records while the legacy aggregate still contains the latest
// conversations. A refresh can then coexist with tabs running an older build.
try { protectLegacySessions(localStorage); } catch {}
access.hidden = !history().length;
