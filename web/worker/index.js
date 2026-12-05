import { researchSite } from './research.js';
import { transcribeAudio } from './dictation.js';
import { preparePrediction } from './predict.js';
import { catalogById, guideInstructions, normalizeMoment, localize, observe } from './explore.js';

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
// Retained for the previously deployed Durable Object migration.
export class DailyAllowance {
  fetch() { return new Response(null, { status: 204 }); }
}

async function readBody(request, limit) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(await new Blob(chunks).text());
  } catch {
    return null;
  }
}

async function voiceSession(body, env, ctx) {
  const protein = catalogById.get(body.protein_id);
  if (!env.OPENAI_API_KEY)
    return json({ error: 'Live voice is unavailable. Transcribe is available.' }, 503);
  const response = await fetch('https://api.openai.com/v1/live/sessions', {
    method: 'POST',
    signal: AbortSignal.timeout(20000),
    headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      session: {
        model: 'gpt-live-1',
        instructions: guideInstructions(protein, body.model),
        store: false,
        delegation: { type: 'client', acknowledgement_delay_ms: 750 },
      },
      transport: { type: 'webrtc', sdp: body.sdp },
    }),
  });
  if (!response.ok) {
    const detail = await response.json().then(
      (x) => x.error ?? {},
      () => ({}),
    );
    console.warn(
      'Live session unavailable',
      response.status,
      detail.code,
      detail.param,
      String(detail.message ?? '')
        .replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]')
        .slice(0, 190),
    );
    return json(
      { error: 'Live voice could not connect. Switch to Transcribe to continue by voice.' },
      502,
    );
  }
  const result = await response.json();
  if (!result?.transport?.sdp)
    return json({ error: 'The voice service returned an incomplete connection.' }, 502);
  if (ctx && body.model !== 'flash' && env.TUNED_URL && env.TUNED_SECRET)
    ctx.waitUntil(preparePrediction(env, protein.id).catch(() => {}));
  return json({ sdp: result.transport.sdp });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    const kind = {
      '/api/observe': 'observe',
      '/api/live': 'live',
      '/api/prepare': 'prepare',
      '/api/transcribe': 'transcribe',
      '/api/localize': 'localize',
      '/api/research': 'research',
    }[url.pathname];
    if (!kind) return json({ error: 'Unknown endpoint.' }, 404);
    if (request.method !== 'POST') return json({ error: 'Use a POST request.' }, 405);
    if (request.headers.get('Origin') !== url.origin)
      return json({ error: 'Open the explorer to use this feature.' }, 403);
    if (kind === 'transcribe') {
      const protein = catalogById.get(request.headers.get('X-Protein-Id'));
      if (!protein || request.headers.get('Content-Type')?.split(';')[0] !== 'audio/wav')
        return json({ error: 'Select a protein and use microphone audio.' }, 400);
      try {
        return await transcribeAudio(request, env, protein);
      } catch {
        return json({ error: 'The transcription service could not connect.' }, 503);
      }
    }
    if (!request.headers.get('Content-Type')?.startsWith('application/json'))
      return json({ error: 'Open the explorer to use this feature.' }, 403);
    const body = await readBody(request, kind === 'live' ? 30000 : 11000);
    if (!body || typeof body !== 'object' || !catalogById.has(body.protein_id))
      return json({ error: 'Select a protein and try again.' }, 400);
    if (kind === 'prepare') {
      try {
        await preparePrediction(env, body.protein_id);
        return json({accepted:true}, 202);
      } catch {
        return json({accepted:false}, 503);
      }
    }
    if (kind === 'research') {
      try {
        return json(await researchSite(catalogById.get(body.protein_id), body.spans));
      } catch {
        return json({ error: 'Use valid ordered positions in the selected protein.' }, 400);
      }
    }
    if (kind === 'localize') {
      const protein = catalogById.get(body.protein_id);
      if (
        typeof body.question !== 'string' ||
        !body.question.trim() ||
        body.question.length > 600 ||
        (body.sequence !== undefined && body.sequence !== protein.sequence) ||
        (body.model !== undefined && !['auto', 'flash', 'tuned'].includes(body.model))
      )
        return json(
          { error: 'Use a catalog protein with its canonical sequence and a question.' },
          400,
        );
      try {
        return json(
          await localize(
            env,
            normalizeMoment({
              protein_id: body.protein_id,
              latest: { role: 'visitor', text: body.question },
              final: true,
              model: body.model,
            }),
          ),
        );
      } catch {
        return json({ error: 'The requested model is unavailable.' }, 503);
      }
    }
    if (kind === 'live' && (typeof body.sdp !== 'string' || !/^v=0\r?\n/.test(body.sdp) || !/\nm=audio /.test(body.sdp)))
      return json({ error: 'The browser sent an incomplete audio offer.' }, 400);
    const moment = kind === 'observe' && normalizeMoment(body);
    if (kind === 'observe' && !moment)
      return json({ error: 'Add a question or a transcript.' }, 400);
    try {
      return kind === 'live' ? await voiceSession(body, env, ctx) : json(await observe(env, moment));
    } catch {
      return json({ error: 'The connection was interrupted. Please try again.' }, 503);
    }
  },
};
