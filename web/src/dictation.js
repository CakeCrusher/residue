const RATE = 16000;
const FRAME = 320; // 20 ms at the upload rate
const PRE = 10, ATTACK = 3, TAIL = 8, QUIET = 30, INTERIM = 80;
const SOFT_LIMIT = 400, HARD_LIMIT = 600 - TAIL; // Leave room for padding within 12 seconds.
const ZERO = new Float32Array(FRAME);
let nextLine = 0;

function microphone() {
  if (!globalThis.navigator?.mediaDevices?.getUserMedia) throw new Error('Microphone capture is unavailable here. Reconnect the microphone or switch voice modes.');
  return navigator.mediaDevices.getUserMedia({
    audio: { channelCount: { ideal: 1 }, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: false,
  });
}

function mono(data) {
  const samples = new Float32Array(data.numberOfFrames);
  data.copyTo(samples, { planeIndex: 0, format: 'f32-planar' });
  if (data.numberOfChannels === 1) return samples;
  const other = new Float32Array(samples.length);
  for (let ch = 1; ch < data.numberOfChannels; ch++) {
    data.copyTo(other, { planeIndex: ch, format: 'f32-planar' });
    for (let i = 0; i < samples.length; i++) samples[i] += other[i];
  }
  for (let i = 0; i < samples.length; i++) samples[i] /= data.numberOfChannels;
  return samples;
}

// A windowed-sinc low-pass filter rejects frequencies above the new Nyquist
// limit. Keep both filter history and fractional sample position across reads.
function resampleFrom(rate) {
  if (rate === RATE) return samples => samples;
  const ratio = Math.max(1, rate / RATE);
  const radius = Math.ceil(12 * ratio), taps = radius * 2, cutoff = 0.92 / ratio;
  const phases = Array.from({ length: 64 }, (_, phase) => {
    const kernel = new Float32Array(taps);
    let total = 0;
    for (let i = 0; i < taps; i++) {
      const x = i - radius + 1 - phase / 64;
      const a = Math.PI * x / radius;
      const window = 0.42 + 0.5 * Math.cos(a) + 0.08 * Math.cos(2 * a);
      kernel[i] = window * (x === 0 ? cutoff : Math.sin(Math.PI * cutoff * x) / (Math.PI * x));
      total += kernel[i];
    }
    for (let i = 0; i < taps; i++) kernel[i] /= total;
    return kernel;
  });
  const history = new Float32Array(taps);
  let position = 0;
  return samples => {
    const input = new Float32Array(taps + samples.length);
    input.set(history);
    input.set(samples, taps);
    const limit = samples.length * RATE;
    const output = new Float32Array(Math.max(0, Math.ceil((limit - position) / rate)));
    for (let i = 0; i < output.length; i++, position += rate) {
      const offset = Math.floor(position / RATE);
      const kernel = phases[Math.floor((position % RATE) * 64 / RATE)];
      let sum = 0;
      for (let j = 0; j < taps; j++) sum += kernel[j] * input[offset + j + 1];
      output[i] = sum;
    }
    position -= limit;
    history.set(input.subarray(samples.length));
    return output;
  };
}

function segmentSpeech(enqueue) {
  let rate, convert, expectedTime;
  let block = new Float32Array(FRAME), used = 0;
  let pre = [], attack = 0, noise = 0.001, turn, continuation = false;
  let timer, lastVoiceAt, discarded = false;

  function seal(continues = false) {
    clearTimeout(timer);
    timer = undefined;
    pre = [];
    attack = 0;
    continuation = continues;
    if (turn) {
      const finished = turn;
      turn = undefined;
      finished.closed = true;
      enqueue(finished);
    }
  }

  // Some tracks stop delivering AudioData during a gap. Bound finalization
  // latency even when there are no more frames to advance the sample clock.
  function checkQuiet() {
    const remaining = 600 - (performance.now() - lastVoiceAt);
    if (remaining > 0) timer = setTimeout(checkQuiet, Math.ceil(remaining));
    else finish();
  }

  function analyze(samples) {
    let sum = 0, squares = 0;
    for (const sample of samples) { sum += sample; squares += sample * sample; }
    const rms = Math.sqrt(Math.max(0, squares / FRAME - (sum / FRAME) ** 2));
    const threshold = turn ? Math.max(0.004, noise * 1.8) : Math.max(0.007, noise * 3);
    const voiced = rms >= threshold;
    if (!voiced && Number.isFinite(rms)) noise += 0.025 * (rms - noise);

    if (!turn) {
      pre.push(samples);
      if (pre.length > PRE + ATTACK) pre.shift();
      if (!voiced && pre.length >= TAIL) continuation = false;
      attack = voiced ? attack + 1 : 0;
      if (attack < (continuation ? 1 : ATTACK)) return;
      const frames = Array(Math.max(0, PRE + attack - pre.length)).fill(ZERO).concat(pre);
      turn = { key: `pcm-${++nextLine}`, frames, lastPosted: frames.length - attack, text: '' };
      pre = [];
      continuation = false;
    } else {
      turn.frames.push(samples);
    }
    if (voiced) {
      turn.voicedEnd = turn.frames.length;
      lastVoiceAt = performance.now();
      if (timer === undefined) timer = setTimeout(checkQuiet, 600);
    }
    const quiet = turn.frames.length - turn.voicedEnd;
    if (quiet >= QUIET || (quiet >= TAIL && turn.frames.length >= SOFT_LIMIT)) seal();
    else if (turn.frames.length >= HARD_LIMIT) seal(voiced);
    else if (voiced && turn.voicedEnd - turn.lastPosted >= INTERIM) enqueue(turn);
  }

  function frame(samples) {
    let offset = 0;
    while (!discarded && offset < samples.length) {
      const count = Math.min(samples.length - offset, FRAME - used);
      block.set(samples.subarray(offset, offset + count), used);
      used += count;
      offset += count;
      if (used === FRAME) {
        const full = block;
        block = new Float32Array(FRAME);
        used = 0;
        analyze(full);
      }
    }
  }

  function push(samples, sampleRate, timestamp) {
    if (expectedTime !== undefined && timestamp - expectedTime > 20000) {
      const gap = Math.min(0.8, (timestamp - expectedTime) / 1e6);
      frame(convert(new Float32Array(Math.round(gap * rate))));
    }
    if (rate !== sampleRate) {
      rate = sampleRate;
      convert = resampleFrom(rate);
    }
    expectedTime = Number.isFinite(timestamp) ? timestamp + samples.length * 1e6 / rate : undefined;
    frame(convert(samples));
  }

  function resetInput() {
    rate = convert = expectedTime = undefined;
    block = new Float32Array(FRAME);
    used = 0;
  }
  function finish() {
    // Drain the resampler delay and preserve the last fractional frame at EOF.
    if (convert && (used || turn || attack)) frame(convert(new Float32Array(Math.ceil(rate / 50))));
    if (used) analyze(block);
    resetInput();
    seal();
  }
  function discard() {
    discarded = true;
    turn = undefined;
    resetInput();
    seal();
  }
  return { push, finish, discard };
}

function wav(turn, voicedEnd) {
  const count = (voicedEnd + TAIL) * FRAME;
  const buffer = new ArrayBuffer(44 + 2 * count);
  const view = new DataView(buffer);
  view.setUint32(0, 0x52494646); // RIFF
  view.setUint32(4, buffer.byteLength - 8, true);
  view.setUint32(8, 0x57415645); // WAVE
  view.setUint32(12, 0x666d7420); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461); // data
  view.setUint32(40, count * 2, true);
  let offset = 44;
  for (const frame of turn.frames.slice(0, voicedEnd + TAIL)) {
    for (const sample of frame) {
      const x = Math.max(-1, Math.min(1, sample));
      view.setInt16(offset, Math.round(x * (x < 0 ? 32768 : 32767)), true);
      offset += 2;
    }
  }
  return buffer;
}

export function streamingDictation({ protein, onLine, onState, onError, getStream = microphone }) {
  const proteinId = protein.id;
  const pending = new Set();
  const speech = segmentSpeech(turn => { pending.add(turn); void drain(); });
  let stream, track, reader, context, source, worklet, starting, finishing, request;
  let stopped = false, listening = false, captureEnded = false, muted = false, busy = false, endMessage;

  function releaseCapture() {
    clearTimeout(starting);
    clearTimeout(finishing);
    track?.removeEventListener('mute', onMute);
    track?.removeEventListener('ended', endWorklet);
    reader?.cancel().catch(() => {});
    if (worklet) {
      worklet.port.onmessage = worklet.onprocessorerror = null;
      worklet.port.close();
      worklet.disconnect();
    }
    source?.disconnect();
    if (context && context.state !== 'closed') context.close().catch(() => {});
    stream?.getTracks().forEach(t => t.stop());
    stream = track = source = worklet = context = undefined;
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    request?.abort();
    pending.clear();
    speech.discard();
    releaseCapture();
  }
  function fail(message) {
    if (stopped) return;
    stop();
    onError(message);
  }
  function finishCapture(message = null) {
    if (stopped || captureEnded) return;
    captureEnded = true;
    releaseCapture();
    speech.finish();
    endMessage = message;
    void drain();
  }
  function onEnded() { finishCapture(); }
  function endWorklet() {
    if (!worklet) { onEnded(); return; }
    // Let queued blocks and the last partial render block arrive before EOF.
    // A stopped render thread still relinquishes the microphone promptly.
    finishing = setTimeout(onEnded, 100);
    worklet.port.postMessage('finish');
  }
  function onMute() {
    if (!muted && !stopped && !captureEnded) speech.finish();
    muted = true;
  }
  function accept(samples, rate, timestamp) {
    if (stopped || captureEnded) return;
    if (track.muted || track.enabled === false) { onMute(); return; }
    muted = false;
    speech.push(samples, rate, timestamp);
    if (pending.size >= 12) finishCapture('Transcription fell behind. Start the microphone again to continue.');
  }
  function ready() {
    clearTimeout(starting);
    if (!listening && !stopped && !captureEnded) { listening = true; onState('listening'); }
  }

  async function upload(audio) {
    const controller = request = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      let response;
      try {
        response = await fetch('/api/transcribe', {
          method: 'POST', redirect: 'error', signal: controller.signal,
          headers: { 'Content-Type': 'audio/wav', 'X-Protein-Id': proteinId }, body: audio,
        });
      } catch {
        throw Object.assign(new Error('The speech service could not connect. Please try again.'), { transient: true });
      }
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        throw Object.assign(new Error(body?.error || 'The speech service is unavailable.'), {
          transient: response.status === 408 || response.status >= 500,
        });
      }
      if (typeof body?.text !== 'string') throw new Error('The speech service returned an incomplete transcript.');
      return body.text.trim();
    } finally {
      clearTimeout(timeout);
      request = undefined;
    }
  }

  async function drain() {
    if (busy || stopped) return;
    busy = true;
    try {
      // Insertion order preserves distinct turns. Each pending entry points to
      // the newest audio, so a slow interim can never replace a queued final.
      while (pending.size && !stopped) {
        const turn = pending.values().next().value;
        pending.delete(turn);
        const revision = turn.voicedEnd;
        if (turn.received !== revision) {
          turn.lastPosted = revision;
          const audio = wav(turn, revision);
          let text;
          try {
            text = await upload(audio);
          } catch (error) {
            if (stopped || !error.transient) throw error;
            const alreadyRetried = turn.failed === revision;
            turn.failed = revision;
            if (!turn.closed || turn.voicedEnd !== revision) continue;
            if (alreadyRetried) throw error;
            text = await upload(audio);
          }
          if (stopped) return;
          turn.received = revision;
          if (text) turn.text = text;
        }
        const final = Boolean(turn.closed && turn.voicedEnd === revision);
        if (final) pending.delete(turn);
        if (turn.text && (final || turn.text !== turn.shown)) {
          turn.shown = turn.text;
          onLine('visitor', turn.text, { key: turn.key, final });
        }
      }
      if (!stopped && endMessage !== undefined) {
        if (endMessage) fail(endMessage);
        else { stop(); onState('off'); }
      }
    } catch (error) {
      fail(error.message);
    } finally {
      busy = false;
    }
  }

  async function readTrack(capture) {
    try {
      while (!stopped && !captureEnded) {
        const { value, done } = await capture.read();
        if (done) { onEnded(); return; }
        try {
          if (stopped || captureEnded) return;
          if (track.muted || track.enabled === false) onMute();
          else accept(mono(value), value.sampleRate, value.timestamp);
        } finally { value.close(); }
      }
    } finally {
      capture.cancel().catch(() => {});
      capture.releaseLock();
      reader = undefined;
    }
  }

  async function openWorklet() {
    const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Context) throw new Error('This browser cannot capture audio for dictation. Reconnect the microphone or switch voice modes.');
    const ctx = context = new Context({ latencyHint: 'interactive', sinkId: { type: 'none' } });
    if (!ctx.audioWorklet) throw new Error('This browser needs AudioWorklet support for dictation.');
    track.addEventListener('ended', endWorklet);
    if (track.readyState === 'ended') { onEnded(); return; }
    starting = setTimeout(() => finishCapture('Microphone capture did not start. Please start it again.'), 8000);
    await Promise.all([ctx.resume(), ctx.audioWorklet.addModule(new URL('./pcm-worklet.js?no-inline', import.meta.url))]);
    if (stopped || captureEnded) return;
    const input = stream.getAudioTracks().length === 1 ? stream : new MediaStream([track]);
    source = ctx.createMediaStreamSource(input);
    worklet = new AudioWorkletNode(ctx, 'dictation-pcm', {
      channelCount: 1, channelCountMode: 'explicit', numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
    });
    worklet.port.onmessage = ({ data }) => {
      if (data === 'finished') onEnded();
      else accept(data, ctx.sampleRate);
    };
    worklet.onprocessorerror = () => finishCapture('Microphone capture was interrupted. Start it again to continue.');
    source.connect(worklet);
    worklet.connect(ctx.destination);
    ready();
  }

  async function start() {
    try {
      if (stopped) return;
      const acquired = await getStream();
      if (stopped) { acquired.getTracks().forEach(t => t.stop()); return; }
      stream = acquired;
      track = stream.getAudioTracks()[0];
      if (!track || track.readyState === 'ended') throw new Error('No microphone is available. Reconnect the microphone or switch voice modes.');
      track.addEventListener('mute', onMute);
      if (typeof MediaStreamTrackProcessor === 'function') {
        // Some browsers expose the constructor only for video tracks.
        try { reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 16 }).readable.getReader(); } catch {}
      }
      if (reader) {
        ready();
        try { await readTrack(reader); return; }
        catch {
          if (stopped || captureEnded) return;
          speech.finish();
        }
      }
      await openWorklet();
    } catch (error) {
      finishCapture(error?.name === 'NotAllowedError' ? 'Microphone access is off. Allow microphone access in your browser, then reconnect.'
        : error?.message || 'Microphone capture was interrupted. Reconnect the microphone or switch voice modes.');
    }
  }
  queueMicrotask(start);
  return { stop, show() {} };
}
