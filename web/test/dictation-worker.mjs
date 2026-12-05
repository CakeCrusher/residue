import test from 'node:test';
import assert from 'node:assert/strict';
import { transcribeAudio } from '../worker/dictation.js';

const protein = { id: 'P00918' };
const limit = 44 + 12 * 16000 * 2;

function recording(samples = 4800) {
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(8000 * Math.sin(i / 6)), 44 + 2 * i);
  return wav;
}

function request(body, headers = {}, signal) {
  return new Request('https://example.test/api/transcribe', {
    method: 'POST', duplex: 'half', body, signal,
    headers: { 'Content-Type': 'audio/wav', 'X-Protein-Id': protein.id, ...headers },
  });
}

test('the binding receives only fixed transcription options and the exact base64 WAV', async () => {
  const wav = recording(16000 * 12);
  let calls = 0;
  const env = { AI: { run: async (model, input) => {
    calls++;
    assert.equal(model, '@cf/openai/whisper-large-v3-turbo');
    assert.deepEqual(input, {
      audio: wav.toString('base64'), language: 'en', task: 'transcribe', vad_filter: true, condition_on_previous_text: false,
    });
    return { text: '  Where does it bind?  ', segments: [{ text: 'unexposed metadata' }] };
  } } };
  const response = await transcribeAudio(request(wav, { 'Content-Length': String(wav.length) }), env, protein);
  assert.equal(calls, 1);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { text: 'Where does it bind?' });
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
});

test('chunked uploads work, and digital silence costs no inference', async () => {
  const wav = recording();
  const parts = [wav.subarray(0, 11), wav.subarray(11, 41), wav.subarray(41)];
  const stream = new ReadableStream({ pull(c) { if (parts.length) c.enqueue(parts.shift()); else c.close(); } });
  let received;
  const env = { AI: { run: async (_, input) => { received = input.audio; return { text: '' }; } } };
  const result = await transcribeAudio(request(stream), env, protein);
  assert.equal(result.status, 200);
  assert.equal(received, wav.toString('base64'));
  wav.fill(0, 44);
  const silence = await transcribeAudio(request(wav), {}, protein);
  assert.deepEqual(await silence.json(), { text: '' });
  for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(100, i);
  assert.deepEqual(await (await transcribeAudio(request(wav), {}, protein)).json(), { text: '' });
});

test('rejects malformed PCM headers, inconsistent sizes, empty data and trailing bytes before inference', async () => {
  let calls = 0;
  const env = { AI: { run: () => { calls++; } } };
  for (const field of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const wav = recording();
    wav[field] ^= 1;
    assert.equal((await transcribeAudio(request(wav), env, protein)).status, 400, 'header offset ' + field);
  }
  const wav = recording();
  for (const bad of [new Uint8Array(), recording(0), wav.subarray(0, -1), Buffer.concat([wav, Buffer.alloc(2)])]) {
    assert.equal((await transcribeAudio(request(bad), env, protein)).status, 400);
  }
  for (const length of ['-1', '1e4', String(wav.length + 2), String(wav.length - 2)]) {
    assert.equal((await transcribeAudio(request(wav, { 'Content-Length': length }), env, protein)).status, 400);
  }
  assert.equal(calls, 0);
});

test('bounds declared and streamed bodies and cancels an overflowing stream', async () => {
  const declared = await transcribeAudio(request(recording(), { 'Content-Length': String(limit + 1) }), {}, protein);
  assert.equal(declared.status, 413);
  let cancelled = false, chunks = 0;
  const oversized = new ReadableStream({
    pull(c) { chunks++; c.enqueue(new Uint8Array(16000)); },
    cancel() { cancelled = true; },
  });
  assert.equal((await transcribeAudio(request(oversized), {}, protein)).status, 413);
  assert.ok(cancelled);
  assert.ok(chunks <= Math.ceil(limit / 16000) + 1);

  const interrupted = new ReadableStream({ start(c) { c.error(new Error('upload lost')); } });
  assert.equal((await transcribeAudio(request(interrupted), {}, protein)).status, 400);
});

test('returns bounded JSON errors for unsupported requests and binding failures', async () => {
  const wav = recording();
  const wrongMethod = new Request('https://example.test/api/transcribe');
  assert.equal((await transcribeAudio(wrongMethod, {}, protein)).status, 405);
  assert.equal((await transcribeAudio(request(wav, { 'Content-Type': 'application/json' }), {}, protein)).status, 415);
  assert.equal((await transcribeAudio(request(wav), {}, null)).status, 400);
  assert.equal((await transcribeAudio(request(wav), {}, protein)).status, 503);
  for (const run of [async () => ({ text: 7 }), async () => { throw new Error('internal provider detail'); }]) {
    const response = await transcribeAudio(request(wav), { AI: { run } }, protein);
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.deepEqual(Object.keys(body), ['error']);
    assert.doesNotMatch(body.error, /internal provider detail/);
  }
});

test('cancellation skips an abandoned upload and reaches an active binding call', async () => {
  const abort = new AbortController();
  const req = request(recording(), {}, abort.signal);
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  const env = { AI: { run: (_model, _input, { signal }) => {
    assert.equal(signal, req.signal);
    started();
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } } };
  const pending = transcribeAudio(req, env, protein);
  await entered;
  abort.abort();
  assert.equal((await pending).status, 499);
  const abandoned = request(recording(), {}, abort.signal);
  assert.equal((await transcribeAudio(abandoned, {}, protein)).status, 499);
  assert.equal(abandoned.bodyUsed, false);

  const duringUpload = new AbortController();
  let released = false;
  const partial = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(20)); }, cancel() { released = true; } });
  const incomplete = request(partial, {}, duringUpload.signal);
  const reading = transcribeAudio(incomplete, {}, protein);
  duringUpload.abort();
  assert.equal((await reading).status, 499);
  assert.ok(released);
});
