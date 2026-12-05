const legacy = 'residue.voice-sessions.v1';
const prefix = 'residue.voice-session.v2.';
const cleared = 'residue.voice-history-cleared';
const limit = 5;

export const isHistoryKey = key => key === legacy || key === cleared || key?.startsWith(prefix);

function parse(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function keys(storage) {
  return Array.from({length:storage.length}, (_, i) => storage.key(i))
    .filter(key => key?.startsWith(prefix));
}

function detailCount(s) {
  return s.lines.reduce((count, line) => count + Number(line.id != null) +
    Number(line.at_ms != null) + Number(line.model != null), 0);
}
function freshness(s, old) {
  return (s.updatedAt || '').localeCompare(old.updatedAt || '') ||
    s.lines.length - old.lines.length || detailCount(s) - detailCount(old);
}

export function readSessions(storage, draft) {
  const after = storage.getItem(cleared) || '';
  const records = new Map();
  function include(s) {
    if (!Array.isArray(s?.lines) || !s.lines.length || typeof s.name !== 'string' || typeof s.time !== 'string' || s.time <= after) return;
    const old = records.get(s.time);
    if (!old || freshness(s, old) >= 0) records.set(s.time, s);
  }
  const saved = parse(storage.getItem(legacy));
  if (Array.isArray(saved)) saved.forEach(include);
  for (const key of keys(storage)) include(parse(storage.getItem(key)));
  include(draft);
  return [...records.values()].sort((a, b) => a.time.localeCompare(b.time)).slice(-limit);
}

export function protectLegacySessions(storage, latest = readSessions(storage)) {
  for (const row of latest) {
    const key = prefix + row.time;
    const existing = parse(storage.getItem(key));
    if (!Array.isArray(existing?.lines) || freshness(row, existing) > 0) storage.setItem(key, JSON.stringify(row));
  }
  const oldest = latest[0]?.time;
  for (const key of keys(storage)) if (key.slice(prefix.length) < oldest) storage.removeItem(key);
}

export function saveSession(storage, session) {
  if (!session?.lines.length || session.time <= (storage.getItem(cleared) || '')) return;
  // One key per session keeps two simultaneous writers independent.
  storage.setItem(prefix + session.time, JSON.stringify(session));
  const latest = readSessions(storage);
  protectLegacySessions(storage, latest);
  storage.setItem(legacy, JSON.stringify(latest));
}

export function clearSessions(storage, time = new Date().toISOString()) {
  storage.setItem(cleared, time);
  for (const key of keys(storage)) storage.removeItem(key);
  storage.setItem(legacy, '[]');
}
