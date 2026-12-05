import test from 'node:test';
import assert from 'node:assert/strict';
import {clearSessions, protectLegacySessions, readSessions, saveSession} from '../src/session-storage.js';

const legacy = 'residue.voice-sessions.v1';
const day = n => new Date(Date.UTC(2026, 11, n)).toISOString();
const record = (n, words = 'Hello') => ({name:'GFP', time:day(n), lines:[{role:'visitor', text:words}]});
function memory() {
  const values = new Map();
  return {get length() {return values.size;}, key:i => [...values.keys()][i],
    setItem:(k, v) => values.set(k, v), getItem:k => values.get(k) ?? null, removeItem:k => values.delete(k)};
}

test('a stale legacy tab and concurrent session writers cannot evict more recent conversations', () => {
  const store = memory();
  store.setItem(legacy, JSON.stringify([record(1)]));
  saveSession(store, record(2));
  saveSession(store, record(3));
  store.setItem(legacy, JSON.stringify([record(1)]));
  assert.deepEqual(readSessions(store).map(s => s.time), [1,2,3].map(day));
  saveSession(store, {...record(2, 'A second sentence'), updatedAt:day(4)});
  assert.equal(readSessions(store)[1].lines[0].text, 'A second sentence');
  for (let n = 4; n <= 7; n++) saveSession(store, record(n));
  assert.deepEqual(readSessions(store).map(s => s.time), [3,4,5,6,7].map(day));
  assert.equal(store.length, 6);
});

test('clearing history resists dirty and older tabs and leaves other settings intact', () => {
  const store = memory();
  store.setItem('residue.voice-mode','live');
  saveSession(store, record(1));
  clearSessions(store, day(2));
  store.setItem(legacy, JSON.stringify([record(1)]));
  saveSession(store, {...record(1), updatedAt:day(3)});
  assert.deepEqual(readSessions(store), []);
  saveSession(store, record(3));
  assert.deepEqual(readSessions(store).map(s => s.time), [day(3)]);
  assert.equal(store.getItem('residue.voice-mode'),'live');
});

test('a full legacy record replaces a partial backup when an older live tab writes again', () => {
  const store=memory();
  const partial=record(1,'Transcript');
  const full={...partial, lines:[{...partial.lines[0], id:7, at_ms:1500}]};
  saveSession(store,partial);
  store.setItem(legacy,JSON.stringify([full]));
  protectLegacySessions(store);
  store.setItem(legacy,'[]');
  assert.deepEqual(readSessions(store),[full]);
});

test('an idle viewer refresh leaves another tab’s live history byte-for-byte intact', async () => {
  const store = memory();
  const dom = new Map();
  const win = new EventTarget();
  Object.assign(globalThis,{window:win, localStorage:store, document:{getElementById(id) {
    if (!dom.has(id)) dom.set(id, new EventTarget());
    return dom.get(id);
  }}});
  try {
    store.setItem(legacy, JSON.stringify([record(1)]));
    const log = await import('../src/session-log.js');
    log.startLog({commonName:'Insulin'});
    const raw = JSON.stringify([record(5)]);
    store.setItem(legacy, raw);
    win.dispatchEvent(new Event('pagehide'));
    assert.equal(store.getItem(legacy),raw);
    assert.deepEqual(readSessions(store).map(s => s.time),[day(1),day(5)]);
  } finally {
    for (const key of ['window','localStorage','document']) delete globalThis[key];
  }
});
