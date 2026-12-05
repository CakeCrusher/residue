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
const quotas = { observe: 4000, live: 18, prepare: 24, transcribe: 2500, localize: 160, research: 200 };

// A single per-day allowance also bounds anonymous use across Cloudflare locations.
export class DailyAllowance {
  constructor(ctx, env) {
    this.sql = ctx.storage.sql;
    this.demoDay = env?.LIVE_DEMO_DAY;
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS usage (kind TEXT PRIMARY KEY, day TEXT, count INTEGER)',
    );
  }
  async fetch(request) {
    const kind = new URL(request.url).pathname.slice(1);
    if (!(kind in quotas)) return new Response(null, { status: 404 });
    const day = new Date().toISOString().slice(0, 10);
    const limit = kind === 'live' && day === this.demoDay ? 30 : quotas[kind];
    const rows = this.sql
      .exec(
        'INSERT INTO usage(kind,day,count) VALUES(?,?,1) ON CONFLICT(kind) DO UPDATE SET day=excluded.day, count=CASE WHEN usage.day=excluded.day THEN usage.count+1 ELSE 1 END WHERE usage.day<>excluded.day OR usage.count<? RETURNING count',
        kind,
        day,
        limit,
      )
      .toArray();
    return new Response(null, { status: rows.length ? 204 : 429 });
  }
}

async function limitReason(request, env, kind) {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'local-preview';
  const limiter = kind === 'live' ? env.LIVE_RATE : kind === 'observe' ? env.TRANSCRIPT_RATE : env.OBSERVER_RATE;
  if (limiter && !(await limiter.limit({ key: `${kind}:${ip}` })).success) return 'per_minute';
  if (!env.ALLOWANCE) return null;
  const stub = env.ALLOWANCE.get(env.ALLOWANCE.idFromName('public-demo'));
  return (await stub.fetch(`https://quota/${kind}`)).ok ? null : 'daily';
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
        if (await limitReason(request, env, kind))
          return json(
            { error: 'Dictation is busy. Please try the microphone again in a moment.' },
            429,
          );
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
      if (await limitReason(request, env, kind)) return json({accepted:false}, 429);
      try {
        await preparePrediction(env, body.protein_id);
        return json({accepted:true}, 202);
      } catch {
        return json({accepted:false}, 503);
      }
    }
    if (kind === 'research') {
      if (await limitReason(request, env, kind)) return json({ error: 'Source lookup is busy.' }, 429);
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
      if (await limitReason(request, env, kind))
        return json({ error: 'The localization allowance is in use.' }, 429);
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
      const limit = await limitReason(request, env, kind);
      if (limit)
        return json(
          {
            limit,
            error:
              kind === 'live'
                ? (limit === 'daily' ? 'Today’s live conversations are used. New sessions open at midnight UTC.' : 'Live connections are busy. Try again in a minute.')
                : 'The transcript service is busy. Try speaking again in a moment.',
          },
          429,
        );
      return kind === 'live' ? await voiceSession(body, env, ctx) : json(await observe(env, moment));
    } catch {
      return json({ error: 'The connection was interrupted. Please try again.' }, 503);
    }
  },
};
