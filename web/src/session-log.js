const box = document.getElementById('session-dialog');
const access = document.getElementById('session-log');
const key = 'residue.voice-sessions.v1';
let sessions = [];
try {
  const saved = JSON.parse(localStorage.getItem(key) || '[]');
  if (Array.isArray(saved))
    sessions = saved.filter((s) => typeof s.name === 'string' && Array.isArray(s.lines)).slice(-5);
} catch {}
let current, persistTimer;
const persist = () => {
  try {
    localStorage.setItem(key, JSON.stringify(sessions));
  } catch {}
};
window.addEventListener('pagehide', persist);
const save = () => {
  access.hidden = !sessions.some((s) => s.lines.length);
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persist, 350);
};
export function startLog(protein) {
  current = { name: protein.commonName, time: new Date().toISOString(), lines: [] };
  sessions = [...sessions.filter((s) => s.lines.length).slice(-4), current];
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
  for (const s of [...sessions].reverse()) {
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
  sessions = [];
  current = null;
  save();
  box.close();
});
access.hidden = !sessions.some((s) => s.lines.length);
