import test from 'node:test';
import assert from 'node:assert/strict';
import { streamingDictation } from '../src/dictation.js';
import { transcribeAudio } from '../worker/dictation.js';

const settle = () => new Promise(resolve => setImmediate(resolve));
const silence = () => 0;
const tone = (hz, amplitude = 0.2) => t => amplitude * Math.sin(2 * Math.PI * hz * t);

function replace(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  t.after(() => original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]);
}

class GeneratedTrack extends EventTarget {
  enabled = true;
  muted = false;
  readyState = 'live';
  time = 0;
  stops = 0;
  opened = 0;
  closed = 0;
  readable = new ReadableStream({ start: controller => { this.controller = controller; } });
  stream = { getAudioTracks: () => [this], getTracks: () => [this] };

  async feed(seconds, signal = silence, { rate = 16000, sizes = [rate / 50] } = {}) {
    const length = Math.round(seconds * rate);
    const start = this.time;
    const channels = Array.isArray(signal) ? signal : [signal];
    let offset = 0, chunk = 0;
    while (offset < length) {
      const numberOfFrames = Math.min(length - offset, sizes[chunk++ % sizes.length]);
      const planes = channels.map(fn => Float32Array.from({ length: numberOfFrames }, (_, i) => fn(start + (offset + i) / rate)));
      this.opened++;
      this.controller.enqueue({
        timestamp: Math.round(1e6 * (start + offset / rate)), sampleRate: rate, numberOfFrames, numberOfChannels: planes.length,
        copyTo(target, { planeIndex, format }) { assert.equal(format, 'f32-planar'); target.set(planes[planeIndex]); },
        close: () => { this.closed++; },
      });
      offset += numberOfFrames;
    }
    this.time += length / rate;
    await settle();
  }
  stop() { this.stops++; this.readyState = 'ended'; }
  end() { this.controller.close(); this.readyState = 'ended'; this.dispatchEvent(new Event('ended')); }
}

function harness(t, Processor = class {
  constructor({ track }) { this.readable = track.readable; }
}) {
  const calls = [], sessions = [];
  let inflight = 0, peak = 0;
  replace(t, 'MediaStreamTrackProcessor', Processor);
  replace(t, 'fetch', async (url, init) => {
    inflight++;
    peak = Math.max(peak, inflight);
    try {
      return await new Promise((resolve, reject) => {
        calls.push({ url, init, audio: Buffer.from(init.body), reject,
          reply: (text, status = 200) => resolve(Response.json(status === 200 ? { text } : { error: text }, { status })),
          resolve,
        });
      });
    } finally { inflight--; }
  });
  function open({ track = new GeneratedTrack(), protein = { id: 'P00918' }, getStream = () => track.stream } = {}) {
    const lines = [], states = [], errors = [];
    const session = streamingDictation({
      protein, getStream, onState: state => states.push(state), onError: error => errors.push(error),
      onLine: (role, text, { key, final }) => lines.push({ role, text, key, final }),
    });
    sessions.push(session);
    return { track, lines, states, errors, ...session };
  }
  t.after(() => sessions.forEach(s => s.stop()));
  return { calls, open, get peak() { return peak; } };
}

function pcm(wav) {
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  return Float32Array.from({ length: (wav.length - 44) / 2 }, (_, i) => wav.readInt16LE(44 + i * 2) / 32768);
}

function amplitude(samples, hz) {
  let real = 0, imag = 0;
  samples.forEach((sample, i) => {
    const angle = 2 * Math.PI * hz * i / 16000;
    real += sample * Math.cos(angle);
    imag += sample * Math.sin(angle);
  });
  return 2 * Math.hypot(real, imag) / samples.length;
}

test('quiet, clicks and muted tracks stay local; unchanged audio supplies both interim and final', async t => {
  const { calls, open } = harness(t);
  const s = open();
  await settle();
  assert.deepEqual(s.states, ['listening']);
  await s.track.feed(4);
  await s.track.feed(1, t => 0.015 + tone(300, 0.0015)(t)); // room tone with a DC offset
  await s.track.feed(0.02, tone(600));
  await s.track.feed(0.8);
  s.track.muted = true;
  s.track.dispatchEvent(new Event('mute'));
  await s.track.feed(2, tone(600));
  s.track.muted = false;
  s.track.enabled = false;
  await s.track.feed(2, tone(600));
  s.track.enabled = true;
  assert.equal(calls.length, 0);

  await s.track.feed(1.58, tone(500));
  assert.equal(calls.length, 0);
  await s.track.feed(0.02, tone(500));
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, '/api/transcribe');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.deepEqual(init.headers, { 'Content-Type': 'audio/wav', 'X-Protein-Id': 'P00918' });
  const samples = pcm(calls[0].audio);
  assert.equal(samples.length, 16000 * 1.96);
  assert.ok(samples.subarray(0, 3200).every(x => x === 0));
  assert.ok(samples.subarray(-2560).every(x => x === 0));

  // Pass the actual client body through the Worker with a local binding.
  const reply = await transcribeAudio(new Request(new URL(url, 'https://example.test'), init), {
    AI: { run: async () => ({ text: 'Where is the metal?' }) },
  }, { id: 'P00918' });
  calls[0].resolve(reply);
  await settle();
  assert.deepEqual(s.lines.map(x => [x.role, x.text, x.final]), [['visitor', 'Where is the metal?', false]]);
  await s.track.feed(0.58);
  assert.equal(s.lines.length, 1);
  await s.track.feed(0.02);
  await s.track.feed(5);
  s.show();
  assert.deepEqual(s.lines.map(x => x.final), [false, true]);
  assert.equal(s.lines[0].key, s.lines[1].key);
  assert.equal(calls.length, 1);
  assert.equal(s.track.opened, s.track.closed);
  assert.deepEqual(s.errors, []);
});

test('slow inference coalesces changing prefixes and delivers whole final utterances in order', async t => {
  const h = harness(t), s = h.open();
  await settle();
  await s.track.feed(1.6, tone(400));
  await s.track.feed(3.6, tone(600));
  await s.track.feed(0.4, tone(1000));
  await s.track.feed(0.6);
  await s.track.feed(0.28, tone(1200));
  await s.track.feed(0.7);
  assert.equal(h.calls.length, 1);
  h.calls[0].reply('where');
  await settle();
  assert.equal(h.calls.length, 2);
  const first = pcm(h.calls[1].audio);
  assert.equal(first.length, (0.2 + 5.6 + 0.16) * 16000);
  assert.ok(amplitude(first.subarray(8000, 11200), 400) > 0.19);
  assert.ok(amplitude(first.subarray(-5760, -2560), 1000) > 0.19);
  h.calls[1].reply('where is the binding site');
  await settle();
  assert.equal(h.calls.length, 3);
  assert.ok(amplitude(pcm(h.calls[2].audio).subarray(3840, 6400), 1200) > 0.19);
  h.calls[2].reply('and this one');
  await settle();
  assert.equal(h.peak, 1);
  assert.deepEqual(s.lines.map(x => [x.text, x.final]), [
    ['where', false], ['where is the binding site', true], ['and this one', true],
  ]);
  assert.equal(s.lines[0].key, s.lines[1].key);
  assert.notEqual(s.lines[1].key, s.lines[2].key);
  assert.deepEqual(s.errors, []);
});

test('timestamp gaps preserve a pause inside an utterance and separate disjoint speech; EOF drains the tail', async t => {
  const h = harness(t), s = h.open();
  await settle();
  await s.track.feed(0.24, tone(400));
  s.track.time += 0.34;
  await s.track.feed(0.24, tone(800));
  s.track.time += 3;
  await s.track.feed(0.253, tone(1000));
  s.track.end();
  await settle();
  const previous = pcm(h.calls[0].audio);
  assert.ok(previous.subarray(0.45 * 16000, 0.77 * 16000).every(x => x === 0));
  assert.ok(amplitude(previous.subarray(0.8 * 16000, 0.98 * 16000), 800) > 0.19);
  h.calls[0].reply('first pause included');
  await settle();
  assert.deepEqual(s.errors, []);
  const last = pcm(h.calls[1].audio);
  assert.ok(last.subarray(0.45 * 16000, 0.453 * 16000).some(x => x > 0.1));
  h.calls[1].reply('second');
  await settle();
  assert.deepEqual(s.lines.map(x => [x.text, x.final]), [['first pause included', true], ['second', true]]);
  assert.deepEqual(s.states, ['listening', 'off']);
  assert.deepEqual(s.errors, []);
  assert.equal(s.track.opened, s.track.closed);
});

test('a track that stops emitting frames finalizes at 600 ms without an output audio clock', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  t.mock.method(performance, 'now', () => Date.now());
  const h = harness(t), s = h.open();
  await settle();
  await s.track.feed(0.42, tone(600));
  t.mock.timers.tick(599);
  assert.equal(h.calls.length, 0);
  t.mock.timers.tick(1);
  assert.equal(h.calls.length, 1);
  h.calls[0].reply('finished');
  await settle();
  t.mock.timers.tick(4000);
  assert.deepEqual(s.lines.map(x => x.final), [true]);
  assert.equal(h.calls.length, 1);
});

test('a coalesced upload sets the next interim interval from the latest audio it actually sent', async t => {
  const h = harness(t), s = h.open();
  await settle();
  await s.track.feed(1.6, tone(400));
  await s.track.feed(3.12, tone(600));
  h.calls[0].reply('first prefix');
  await settle();
  assert.equal(h.calls.length, 2);
  h.calls[1].reply('second prefix');
  await settle();
  await s.track.feed(1.58, tone(800));
  assert.equal(h.calls.length, 2);
  await s.track.feed(0.02, tone(800));
  assert.equal(h.calls.length, 3);
  h.calls[2].reply('complete sentence');
  await settle();
  await s.track.feed(0.62);
  assert.equal(h.calls.length, 3);
  assert.deepEqual(s.lines.map(x => x.final), [false, false, false, true]);
  assert.equal(new Set(s.lines.map(x => x.key)).size, 1);
});

for (const rate of [44100, 48000]) {
  test(`stereo ${rate} Hz audio downmixes and rejects aliasing across irregular input chunks`, async t => {
    const h = harness(t), s = h.open();
    await settle();
    const high = tone(12000, 0.3), left = tone(400, 0.3), right = tone(1000, 0.2);
    const options = { rate, sizes: [137, 59, 833, 480] };
    await s.track.feed(1.2, [t => left(t) + high(t), t => right(t) + high(t)], options);
    await s.track.feed(0.7, [silence, silence], options);
    const samples = pcm(h.calls[0].audio);
    assert.ok(Math.abs(samples.length / 16000 - 1.56) <= 0.021);
    const middle = samples.subarray(8000, 16000);
    assert.ok(Math.abs(amplitude(middle, 400) - 0.15) < 0.001);
    assert.ok(Math.abs(amplitude(middle, 1000) - 0.10) < 0.001);
    assert.ok(amplitude(middle, 4000) < 0.001);
    h.calls[0].reply('test');
    await settle();
    assert.equal(s.lines[0].final, true);
    assert.equal(s.track.opened, s.track.closed);
  });
}

test('continuous speech is bounded to 12 s per WAV and each voiced sample reaches a final', async t => {
  const h = harness(t), s = h.open();
  await settle();
  // The last 40 ms crosses a hard boundary and must survive even though a
  // brand-new utterance ordinarily needs 60 ms to reject clicks.
  await s.track.feed(23.32, tone(500), { sizes: [1600, 3200] });
  await s.track.feed(0.7);
  let replied = 0;
  while (replied < h.calls.length) {
    h.calls[replied].reply(String(replied));
    replied++;
    await settle();
  }
  const finals = s.lines.filter(x => x.final);
  assert.equal(new Set(finals.map(x => x.key)).size, 3);
  let voiced = 0;
  for (const line of finals) {
    const samples = pcm(h.calls[Number(line.text)].audio);
    assert.ok(samples.length <= 12 * 16000);
    voiced += samples.reduce((n, x) => n + Number(x !== 0), 0);
  }
  assert.equal(voiced, 23.32 * 16000 * 30 / 32); // the 500 Hz sine has two zeroes per cycle
  assert.equal(h.peak, 1);
});

test('stop aborts immediately, ignores late results and keeps protein switches isolated', async t => {
  const h = harness(t), protein = { id: 'P42212' }, first = h.open({ protein });
  await settle();
  await first.track.feed(3.6, tone(600));
  await first.track.feed(0.7);
  first.stop();
  first.stop();
  assert.equal(h.calls[0].init.signal.aborted, true);
  assert.equal(first.track.stops, 1);
  protein.id = 'P01308';
  const second = h.open({ protein });
  await settle();
  protein.id = 'P0DP23'; // the upload belongs to the selection at start
  await second.track.feed(0.3, tone(400));
  await second.track.feed(0.6);
  assert.deepEqual(h.calls.map(c => c.init.headers['X-Protein-Id']), ['P42212', 'P01308']);
  h.calls[0].reply('discard me');
  h.calls[1].reply('current protein');
  await settle();
  assert.deepEqual(first.lines, []);
  assert.deepEqual(first.errors, []);
  assert.deepEqual(second.lines.map(x => x.text), ['current protein']);
  assert.equal(h.calls.length, 2);
});

test('stopping during microphone acquisition releases late tracks without starting capture', async t => {
  const h = harness(t), track = new GeneratedTrack();
  let grant;
  const s = h.open({ track, getStream: () => new Promise(resolve => { grant = resolve; }) });
  await settle();
  s.stop();
  grant(track.stream);
  await settle();
  assert.equal(track.stops, 1);
  assert.deepEqual(s.states, []);
  assert.deepEqual(s.errors, []);
  assert.deepEqual(h.calls, []);
});

test('a failed interim can recover at the final and a quota error stops without retrying', async t => {
  const h = harness(t), s = h.open();
  await settle();
  await s.track.feed(1.6, tone(500));
  h.calls[0].reply('temporarily busy', 503);
  await settle();
  assert.deepEqual(s.errors, []);
  await s.track.feed(0.6);
  assert.equal(h.calls.length, 2);
  h.calls[1].reply('recovered');
  await settle();
  assert.deepEqual(s.lines.map(x => [x.text, x.final]), [['recovered', true]]);
  await s.track.feed(0.4, tone(600));
  await s.track.feed(0.6);
  h.calls[2].reply('Daily allowance reached.', 429);
  await settle();
  assert.deepEqual(s.errors, ['Daily allowance reached.']);
  assert.equal(s.track.stops, 1);
  assert.equal(h.calls.length, 3);
});

test('AudioWorklet fallback batches render quanta, captures through the default microphone and cleans up', async t => {
  const h = harness(t, class { constructor() { throw new TypeError('Video tracks only'); } });
  const track = new GeneratedTrack();
  const rate = 48000;
  let node, ctx, Processor, constraints, modulePath;
  const blockSizes = [];
  replace(t, 'navigator', { mediaDevices: { getUserMedia: async options => { constraints = options; return track.stream; } } });
  replace(t, 'sampleRate', rate);
  replace(t, 'registerProcessor', (name, impl) => { assert.equal(name, 'dictation-pcm'); Processor = impl; });
  replace(t, 'AudioWorkletProcessor', class {
    port = { postMessage(data, transfer) {
      if (typeof data === 'string') node.port.onmessage({ data });
      else {
        blockSizes.push(data.length);
        node.port.onmessage({ data: structuredClone(data, { transfer }) });
      }
    } };
  });
  replace(t, 'AudioContext', class {
    constructor() { ctx = this; }
    state = 'suspended';
    sampleRate = rate;
    destination = {};
    audioWorklet = { addModule: async url => { modulePath = url.pathname; await import(url.href); } };
    async resume() { this.state = 'running'; }
    async close() { this.state = 'closed'; }
    createMediaStreamSource(stream) {
      assert.equal(stream, track.stream);
      return { connect() {}, disconnect() {} };
    }
  });
  replace(t, 'AudioWorkletNode', class {
    constructor(context, name, options) {
      assert.equal(name, 'dictation-pcm');
      assert.equal(options.channelCountMode, 'explicit');
      assert.equal(options.channelCount, 1);
      node = this;
      this.processor = new Processor();
    }
    port = { close() {}, onmessage: null, postMessage: data => this.processor.port.onmessage({ data }) };
    connect(destination) { assert.equal(destination, ctx.destination); }
    disconnect() {}
  });
  let ready, rejectReady;
  const listening = new Promise((resolve, reject) => { ready = resolve; rejectReady = reject; });
  const lines = [], errors = [], states = [];
  const s = streamingDictation({
    protein: { id: 'P0DP23' }, onLine: (role, text, meta) => lines.push({ role, text, ...meta }),
    onState: state => { states.push(state); ready(state); },
    onError: message => { errors.push(message); rejectReady(new Error(message)); },
  });
  t.after(() => s.stop());
  assert.equal(await listening, 'listening');
  assert.equal(constraints.video, false);
  assert.equal(constraints.audio.channelCount.ideal, 1);
  assert.match(modulePath, /\/pcm-worklet\.js$/);
  for (let start = 0; start < rate * 1.2; start += 128) {
    const input = Float32Array.from({ length: 128 }, (_, i) => start + i < 0.4 * rate ? tone(500)((start + i) / rate) : 0);
    const output = new Float32Array(128);
    assert.ok(node.processor.process([[input]], [[output]]));
    assert.ok(output.every(x => x === 0));
  }
  assert.deepEqual(blockSizes, Array(60).fill(rate / 50));
  assert.equal(h.calls.length, 1);
  assert.ok(amplitude(pcm(h.calls[0].audio).subarray(4000, 7200), 500) > 0.19);
  h.calls[0].reply('worklet recording');
  await settle();
  assert.deepEqual(lines.map(x => [x.text, x.final]), [['worklet recording', true]]);
  for (let start = 0; start < 11776; start += 128) {
    node.processor.process([[Float32Array.from({ length: 128 }, (_, i) => tone(500)((start + i) / rate))]]);
  }
  track.end();
  assert.equal(blockSizes.at(-1), 256);
  const tail = pcm(h.calls[1].audio).subarray(0.444 * 16000, 0.445 * 16000);
  assert.ok(tail.some(x => Math.abs(x) > 0.1));
  h.calls[1].reply('last partial block');
  await settle();
  assert.deepEqual(lines.map(x => x.final), [true, true]);
  assert.deepEqual(states, ['listening', 'off']);
  s.stop();
  assert.equal(ctx.state, 'closed');
  assert.equal(track.stops, 1);
  assert.equal(node.port.onmessage, null);
  assert.deepEqual(errors, []);
});

test('a final transport failure has only one retry, with immediate cancellation during the retry', async t => {
  const h = harness(t), s = h.open();
  await settle();
  await s.track.feed(0.38, tone(400));
  await s.track.feed(0.6);
  h.calls[0].reject(new TypeError('connection reset'));
  await settle();
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.calls[1].audio, h.calls[0].audio);
  s.stop();
  assert.equal(h.calls[1].init.signal.aborted, true);
  h.calls[1].reply('late failure', 503);
  await settle();
  assert.deepEqual(s.lines, []);
  assert.deepEqual(s.errors, []);
  assert.equal(h.calls.length, 2);
});
