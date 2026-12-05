const RATE = 16000;
const HEADER_BYTES = 44;
const MAX_BYTES = HEADER_BYTES + 12 * RATE * 2;
const MODEL = '@cf/openai/whisper-large-v3-turbo';

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

async function readClip(request) {
  const length = request.headers.get('Content-Length');
  const declared = length === null ? null : Number(length);
  if (length !== null && !/^\d+$/.test(length)) return json({ error: 'Invalid audio length.' }, 400);
  if (declared > MAX_BYTES) return json({ error: 'The recording is too long.' }, 413);
  if (!request.body || (declared !== null && declared <= HEADER_BYTES)) return json({ error: 'Empty recording.' }, 400);
  if (request.bodyUsed || request.body.locked) return json({ error: 'The recording cannot be read.' }, 400);

  const reader = request.body.getReader();
  const abort = () => reader.cancel().catch(() => {});
  request.signal?.addEventListener('abort', abort, { once: true });
  const bytes = new Uint8Array(declared ?? MAX_BYTES);
  let used = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      used += value.byteLength;
      if (used > bytes.length) {
        reader.cancel().catch(() => {});
        return used > MAX_BYTES ? json({ error: 'The recording is too long.' }, 413) : json({ error: 'Incorrect audio length.' }, 400);
      }
      bytes.set(value, used - value.byteLength);
    }
  } catch {
    return json({ error: 'The audio upload was interrupted.' }, 400);
  } finally {
    request.signal?.removeEventListener('abort', abort);
    reader.releaseLock();
  }
  if (declared !== null && used !== declared) return json({ error: 'Incomplete recording.' }, 400);
  return bytes.subarray(0, used);
}

// The client writes one PCM fmt chunk and one data chunk. Check every size and
// layout field before passing any bytes through to the audio decoder.
function isMonoWav(bytes) {
  if (bytes.length <= HEADER_BYTES || bytes.length % 2 !== 0) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  return view.getUint32(0) === 0x52494646 && view.getUint32(4, true) === bytes.length - 8 // RIFF
    && view.getUint32(8) === 0x57415645 && view.getUint32(12) === 0x666d7420 // WAVE, fmt
    && view.getUint32(16, true) === 16 && view.getUint16(20, true) === 1
    && view.getUint16(22, true) === 1 && view.getUint32(24, true) === RATE
    && view.getUint32(28, true) === RATE * 2 && view.getUint16(32, true) === 2
    && view.getUint16(34, true) === 16 && view.getUint32(36) === 0x64617461 // data
    && view.getUint32(40, true) === bytes.length - HEADER_BYTES;
}

function base64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  const parts = [];
  for (let i = 0; i < bytes.length; i += 8192) parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  return btoa(parts.join(''));
}

function hasSignal(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const first = view.getInt16(HEADER_BYTES, true);
  for (let i = HEADER_BYTES + 2; i < bytes.length; i += 2) {
    if (view.getInt16(i, true) !== first) return true;
  }
  return false;
}

export async function transcribeAudio(request, env, protein) {
  if (request.method !== 'POST') return json({ error: 'Use a POST request.' }, 405);
  if (!protein?.id) return json({ error: 'Select a protein and try again.' }, 400);
  if (request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== 'audio/wav') {
    return json({ error: 'Send a PCM WAV recording.' }, 415);
  }
  const signal = request.signal;
  const cancelled = () => json({ error: 'Recording cancelled.' }, 499);
  if (signal?.aborted) return cancelled();
  const bytes = await readClip(request);
  if (signal?.aborted) return cancelled();
  if (bytes instanceof Response) return bytes;
  if (!isMonoWav(bytes)) return json({ error: 'Expected a mono 16 kHz PCM16 WAV recording.' }, 400);
  if (!hasSignal(bytes)) return json({ text: '' });
  if (!env.AI?.run) return json({ error: 'Transcription is unavailable. Switch to the voice guide or reconnect.' }, 503);

  try {
    const result = await env.AI.run(MODEL, {
      audio: base64(bytes), language: 'en', task: 'transcribe', vad_filter: true, condition_on_previous_text: false,
    }, { signal });
    if (signal?.aborted) return cancelled();
    if (typeof result?.text === 'string') return json({ text: result.text.trim() });
  } catch {
    if (signal?.aborted) return cancelled();
    // Binding exceptions can contain provider details. Keep them out of the response.
  }
  return json({ error: 'The speech service could not transcribe this recording.' }, 502);
}
