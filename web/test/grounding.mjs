import assert from 'node:assert/strict';
import test from 'node:test';
import { proteins } from '../src/catalog.js';
import worker from '../worker/index.js';
import { PINNED_MODEL, coordinateSystem, normalizeMoment, localize, observe } from '../worker/localize.js';

const [gfp, enzyme, insulin, calmodulin] = proteins;
const endpoints = ['localize', 'observe'];
const site = (protein, id) => protein.features.find(f => f.id === id);

function request(endpoint, protein, text, env, context = {}) {
  const moment = normalizeMoment({ protein_id: protein.id, latest: { role: 'visitor', text }, final: true, ...context });
  return endpoint === 'localize' ? localize(env, moment) : observe(env, moment);
}

async function httpRequest(endpoint, protein, text, env, context = {}) {
  const origin = 'https://residue.test';
  const body = endpoint === 'localize'
    ? { protein_id: protein.id, sequence: protein.sequence, question: text, model: 'flash' }
    : { protein_id: protein.id, latest: { role: 'visitor', text }, final: true, model: 'flash', ...context };
  const res = await worker.fetch(new Request(origin + '/api/' + endpoint, { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), env);
  assert.equal(res.status, 200);
  return res.json();
}

function jev(t, scores = {}) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://api.typesafe.ai/v1/systemone');
    const req = JSON.parse(init.body);
    requests.push(req);
    const values = { forward: .96, question: .96, related: .96, pointing: .96, ready: .96, ...scores };
    return Response.json({ answers: Object.fromEntries(Object.entries(values).map(([k, noul]) => [k, { noul }])) });
  });
  return requests;
}

function flash(value, confidence = .8, supported = true) {
  const requests = [];
  const result = { answers: { feature: { value, confidence, valid: true, complete: true, p_null: .01 },
    supported: { value: supported, valid: true, complete: true, p_null: .01 } } };
  const AI = { run: async (model, input) => { requests.push({ model, input }); return result; } };
  return { AI, requests, result };
}

function checkFeature(out, protein, f, message) {
  assert.equal(out.protein_id, protein.id, message);
  assert.equal(out.coordinate_system, coordinateSystem, message);
  assert.equal(out.feature, f.id, message);
  assert.deepEqual(out.spans, f.spans, message);
  assert.equal(out.source_url, f.sourceUrl, message);
  assert.equal(out.grounding, 'curated_annotation', message);
  assert.equal(out.reply, f.description, message);
}

function checkEmpty(out, message) {
  assert.equal(out.feature, null, message);
  assert.deepEqual(out.spans, [], message);
  assert.equal(out.source_url ?? null, null, message);
}

test('both grounding flows preserve every catalog label, example, span and source', async () => {
  for (const protein of proteins) for (const f of protein.features) for (const text of [f.label, ...f.questions]) {
    for (const endpoint of endpoints) {
      checkFeature(await request(endpoint, protein, text, {}), protein, f, endpoint + ' ' + text);
      const model = flash(f.label);
      const out = await request(endpoint, protein, text, { AI: model.AI });
      checkFeature(out, protein, f, endpoint + ' ' + text);
      assert.equal(out.localizer, 'clairic-flash');
      assert.equal(model.requests.length, 1);
    }
  }
});

test('both grounding flows reject unsupported subjects even if the router and Flash affirm a real but unrelated site', async t => {
  jev(t);
  const cases = [
    [gfp, 'Where is the ATP-binding pocket in this fluorescent protein?', 'barrel-wall', .346],
    [enzyme, 'Where does carbonic anhydrase bind a glucose molecule?', 'substrate-site', .760],
    [enzyme, 'Show me the maltose pocket next to the zinc site.', 'zinc-site', .99],
    [enzyme, 'Which residues bind lactose beside the substrate?', 'substrate-site', .99],
    [enzyme, 'Which residues bind cobalt in the metal site?', 'zinc-site', .99],
    [insulin, 'Where is the glucose-binding site of the B chain?', 'b-chain', .99],
    [gfp, 'Where is the binding site for the chromophore?', 'chromophore', .99],
    [gfp, 'What is the active site of the chromophore?', 'chromophore', .99],
    [gfp, 'What is the melting point of the chromophore?', 'chromophore', .99],
    [gfp, 'Which part of the barrel is the membrane-spanning helix?', 'barrel-wall', .99],
    [calmodulin, 'Where is the fifth calcium loop?', 'calcium-ligands', .99],
    [calmodulin, 'Which residues coordinate magnesium in the fourth calcium loop?', 'fourth-calcium-loop', .99],
    [enzyme, 'Where is the proton shuttle at His999?', 'proton-shuttle', .99],
    [enzyme, 'Which mutation would improve the zinc site?', 'zinc-site', .99],
    [gfp, 'What time is it in Paris?', 'barrel-seam', .99],
  ];
  for (const [protein, text, id, confidence] of cases) for (const endpoint of endpoints) {
    const model = flash(site(protein, id).label, confidence);
    const out = await request(endpoint, protein, text, { TYPESAFE_API_KEY: true, AI: model.AI });
    checkEmpty(out, endpoint + ' ' + text);
    assert.ok(model.requests.length <= 1);
    checkEmpty(await request(endpoint, protein, text, {}), endpoint + ' fallback ' + text);
  }
});

test('natural descriptions remain eligible with low full-label confidence, including disjoint sites', async t => {
  const router = jev(t);
  const examples = [
    [gfp, 'Which part of GFP makes it shine?', 'chromophore'],
    [gfp, 'Can you show the seam where the barrel closes?', 'barrel-seam'],
    [gfp, 'Show the whole beta barrel wall.', 'barrel-wall'],
    [enzyme, 'Which histidines hold the zinc atom?', 'zinc-site'],
    [enzyme, 'Which residues coordinate Zn2+?', 'zinc-site'],
    [enzyme, 'Can you zoom in on the metal-binding pocket?', 'zinc-site'],
    [enzyme, 'Which residue ferries protons out into solution?', 'proton-shuttle'],
    [enzyme, 'Where are the two substrate-binding threonines?', 'substrate-site'],
    [insulin, 'Which cysteines link these chains together?', 'disulfides'],
    [insulin, 'What holds the mature chains together?', 'disulfides'],
    [insulin, 'Show me the B chain.', 'b-chain'],
    [calmodulin, 'Which residues coordinate Ca2+?', 'calcium-ligands'],
    [calmodulin, 'Show me the 4th calcium loop.', 'fourth-calcium-loop'],
    [calmodulin, 'Show me the long helix between the lobes.', 'central-helix'],
  ];
  for (const [protein, text, id] of examples) for (const endpoint of endpoints) {
    const f = site(protein, id), model = flash(f.label, .34);
    const out = await request(endpoint, protein, text, { AI: model.AI, TYPESAFE_API_KEY: true });
    checkFeature(out, protein, f, text);
    assert.equal(out.localizer, 'clairic-flash');
    assert.equal(out.confidence, .34);
    assert.equal(model.requests.length, 1);
    const [{ model: name, input }] = model.requests;
    assert.equal(name, PINNED_MODEL);
    assert.equal(typeof input.state, 'string');
    assert.ok(input.state.includes(f.description));
    assert.deepEqual(input.fields.feature.enum, [...protein.features.map(x => x.label), 'No matching site']);
    assert.equal(input.fields.feature.type, 'enum');
    assert.equal(input.fields.supported.type, 'boolean');
    checkFeature(await request(endpoint, protein, text, {}), protein, f, 'fallback ' + text);
  }
  assert.equal(router.length, examples.length);
  for (const req of router) {
    assert.equal(req.model, 'jev-latest');
    assert.deepEqual(Object.keys(req.questions).sort(), ['pointing', 'question', 'ready', 'related']);
    assert.ok(Object.values(req.questions).every(q => q.type === 'noul'));
  }
});

test('uncertain, negative and unrelated model decisions cannot produce a verified site', async () => {
  const f = site(enzyme, 'zinc-site');
  const text = 'Which histidines hold the zinc atom?';
  for (const supported of [false, null, 'true']) {
    const model = flash(f.label, .99, supported);
    for (const endpoint of endpoints) checkEmpty(await request(endpoint, enzyme, text, { AI: model.AI }), endpoint);
  }
  for (const value of ['No matching site', 'unlisted', null, site(enzyme, 'substrate-site').label]) {
    const model = flash(value);
    checkEmpty(await request('localize', enzyme, text, { AI: model.AI }));
  }
  const nullable = flash(f.label);
  nullable.result.answers.supported.p_null = .92;
  checkEmpty(await request('localize', enzyme, text, { AI: nullable.AI }));
  for (const bad of [{ truncated: true }, { answers: { feature: { value: f.label, complete: false }}}, {}]) {
    const env = { AI: { run: async () => bad } };
    checkFeature(await request('localize', enzyme, text, env), enzyme, f);
    checkEmpty(await request('localize', enzyme, 'Where does it bind maltose?', env));
  }
});

test('annotated wording survives an unavailable provider or a conflicting enum', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('offline mock'); });
  const f = gfp.features[0];
  const env = { TYPESAFE_API_KEY: true, AI: { run: async () => { throw Error('offline mock'); } } };
  for (const endpoint of endpoints) {
    const out = await request(endpoint, gfp, f.questions[0], env);
    checkFeature(out, gfp, f);
    assert.equal(out.localizer, 'curated_index');
    checkEmpty(await request(endpoint, gfp, 'Where is the ATP-binding pocket in this fluorescent protein?', env));
    const conflict = flash(gfp.features[1].label);
    const verified = await request(endpoint, gfp, f.questions[0], { AI: conflict.AI });
    checkFeature(verified, gfp, f);
    assert.equal(verified.localizer, 'curated_verified');
    assert.equal(conflict.requests.length, 1);
  }
});

test('a guide presenting a site and a visitor pointing it out take the same routing path', async t => {
  const router = jev(t, { question: .04 });
  const f = site(enzyme, 'zinc-site');
  for (const role of ['guide', 'visitor']) for (const text of ['Here three histidine residues cradle the catalytic zinc ion.',
    'In this view there’s a site where three histidine residues bind a zinc ion, holding it in the right spot to do that chemistry.']) {
    const model = flash(f.label);
    const ctx = { latest: { role, text } };
    const out = await request('observe', enzyme, text, { TYPESAFE_API_KEY: true, AI: model.AI }, ctx);
    checkFeature(out, enzyme, f);
    assert.equal(out.router, 'jev');
    assert.equal(router.at(-1).state.latest.role, role);
    assert.equal(model.requests.length, 1);
    checkFeature(await request('observe', enzyme, text, {}, ctx), enzyme, f);
  }
});

test('new words replace old subjects, while a clear pronoun can refer across speakers or to the displayed site', async t => {
  jev(t);
  const zinc = site(enzyme, 'zinc-site'), proton = site(enzyme, 'proton-shuttle');
  const cases = [
    ['Where is that?', 'proton-shuttle', ['The three histidines hold the zinc ion.'], zinc],
    ['Tell me more about it.', 'proton-shuttle', ['The three histidines hold the zinc ion.', 'Where is that?'], zinc],
    ['Which residues coordinate it?', 'proton-shuttle', ['The three histidines hold the zinc ion.'], zinc],
    ['Where is this highlighted site?', 'proton-shuttle', ['Show me the zinc site.'], proton],
    ['Show me those residues again.', 'zinc-site', [], zinc],
    ['What does it do?', 'proton-shuttle', [], proton],
    ['How about the proton shuttle?', 'zinc-site', ['Look at the zinc.'], proton],
    ['Show me the zinc site. Actually, where does it bind glucose?', 'zinc-site', [], null],
    ['Show me zinc, but where does maltose bind?', 'zinc-site', [], null],
    ['Where is that?', 'zinc-site', ['Show me zinc.', 'Where does glucose bind?'], null],
    ['What time is it in Paris?', 'zinc-site', ['Look at the zinc.'], null],
    ['What is the pKa of that site?', 'zinc-site', ['Look at the zinc.'], null],
    ['Sure, got it.', 'zinc-site', ['Look at the zinc.'], null],
  ];
  for (const [text, focus, history, expected] of cases) {
    const ctx = { focus, history: history.map(text => ({ role: 'guide', text })) };
    const model = flash((expected ?? zinc).label);
    for (const env of [{}, { AI: model.AI, TYPESAFE_API_KEY: true }]) {
      const out = await request('observe', enzyme, text, env, ctx);
      if (expected) checkFeature(out, enzyme, expected, text);
      else checkEmpty(out, text);
    }
  }
});

test('basic definitions, sequence length and a requested overview answer without a localization call', async t => {
  jev(t, { related: .12, ready: .04 });
  for (const protein of proteins) {
    const cases = [
      ['What is a protein?', /chains? of amino acids/i],
      ['What is an amino acid?', /side chain/i],
      ['Can you explain what an amino acid is?', /side chain/i],
    ['Can you tell me what a protein is in simple terms?', /chains? of amino acids/i],
      ['What does residue mean?', /amino acid/i],
      ['What are proteins made of?', /amino acids/i],
      ['How many residues does this protein have?', new RegExp(String(protein.sequence.length))],
    ];
    for (const [text, expected] of cases) for (const endpoint of endpoints) {
      const model = flash(protein.features[0].label);
      const out = await request(endpoint, protein, text, { AI: model.AI, TYPESAFE_API_KEY: true });
      checkEmpty(out, text);
      if (typeof expected === 'string') assert.equal(out.reply, expected, text);
      else assert.match(out.reply, expected, text);
      assert.equal(model.requests.length, 0);
    }
  }
});

test('off-topic and incomplete turns do not spend a localization call or change the view', async () => {
  const model = flash(enzyme.features[0].label);
  for (const [text, final] of [['What time is it in Paris?', true], ['Show me the', false], ['The zinc is', false], ['When folding brings', false],
    ['Its main job is to shuttle carbon dioxide and water into bicarbonate and a proton.', true]]) {
    const out = await request('observe', enzyme, text, { AI: model.AI }, { final });
    checkEmpty(out, text);
  }
  assert.equal(model.requests.length, 0);
});

test('Flash can verify a verb outside the fallback vocabulary in the same localization call', async () => {
  const text = 'Which residues embrace the zinc ion?';
  const f = site(enzyme, 'zinc-site');
  const model = flash(f.label, .32);
  for (const endpoint of endpoints) {
    checkEmpty(await request(endpoint, enzyme, text, {}));
    checkFeature(await request(endpoint, enzyme, text, { AI: model.AI }), enzyme, f);
  }
  assert.equal(model.requests.length, 2);
});

test('public POST routes reject the two reported false positives and preserve disjoint zinc coordinates', async t => {
  const router = jev(t);
  for (const endpoint of endpoints) {
    for (const [protein, text, wrong, confidence] of [
      [gfp, 'Where is the ATP-binding pocket in this fluorescent protein?', 'barrel-wall', .346],
      [enzyme, 'Where does carbonic anhydrase bind a glucose molecule?', 'substrate-site', .760],
    ]) {
      const model = flash(site(protein, wrong).label, confidence);
      const out = await httpRequest(endpoint, protein, text, { AI: model.AI, TYPESAFE_API_KEY: true });
      checkEmpty(out, text);
      assert.ok(model.requests.length <= 1, text);
      checkEmpty(await httpRequest(endpoint, protein, text, {}), text);
    }
    const zinc = site(enzyme, 'zinc-site'), model = flash(zinc.label, .36);
    const from = router.length;
    const out = await httpRequest(endpoint, enzyme, 'Which histidines hold the zinc atom?', { AI: model.AI, TYPESAFE_API_KEY: true });
    assert.deepEqual(out.spans, zinc.spans);
    assert.ok(out.source_url);
    assert.equal(model.requests.length, 1);
    assert.equal(router.length - from, Number(endpoint === 'observe'));
  }
});

test('public POST routes keep an unsupported ligand out of known structural regions and make at most one Flash call', async t => {
  jev(t);
  for (const endpoint of endpoints) for (const [protein, text] of [
    [gfp, 'Where does the first beta strand bind a glucose molecule?'],
    [gfp, 'Where does the first beta strand bind riboflavin?'],
    [gfp, 'Where is the riboflavin-binding pocket on the first beta strand?'],
    [gfp, 'Which residues of the first beta strand coordinate riboflavin?'],
    [enzyme, 'Show me the maltose pocket next to the zinc site.'],
    [enzyme, 'Look at the proton shuttle. Where does it bind glucose?'],
    [gfp, 'What is the melting point of the chromophore?'],
  ]) {
    checkEmpty(await httpRequest(endpoint, protein, text, {}), endpoint + ' fallback ' + text);
    const model = flash(protein.features[0].label, .99);
    model.result.answers.site = { value: '1', valid: true, complete: true, confidence: .99 };
    const out = await httpRequest(endpoint, protein, text, { AI: model.AI, TYPESAFE_API_KEY: true });
    checkEmpty(out, endpoint + ' ' + text);
    assert.ok(model.requests.length <= 1, endpoint + ' ' + text);
  }
});

test('borderline readiness waits for final speech, then verifies an independently matched paraphrase once', async t => {
  const router = jev(t, { ready: .51, question: .05 });
  const f = site(enzyme, 'zinc-site');
  const model = flash(f.label, .38);
  const env = { AI: model.AI, TYPESAFE_API_KEY: true };
  const text = 'Three histidines cradle the zinc ion.';
  const latest = { role: 'guide', text };
  const interim = await request('observe', enzyme, text, env, { latest, final: false });
  assert.equal(interim.needs_final, true);
  assert.equal(model.requests.length, 0);
  checkFeature(await request('observe', enzyme, text, env, { latest, final: true }), enzyme, f);
  assert.equal(router.length, 2);
  assert.equal(model.requests.length, 1);
});

test('a new ordinal in a follow-up changes the calcium loop and requires a calcium antecedent', async () => {
  const ctx = { focus: 'third-calcium-loop' };
  const text = 'And the first one?';
  const first = site(calmodulin, 'first-calcium-loop');
  for (const env of [{}, { AI: flash(first.label).AI }]) {
    checkFeature(await request('observe', calmodulin, text, env, ctx), calmodulin, first);
    checkEmpty(await request('observe', calmodulin, text, env, { ...ctx, history: [{ role: 'guide', text: 'Show the central helix.' }] }));
  }
});

test('an abstention or provider failure on an ambiguous catalog question spends one Flash call', async t => {
  jev(t);
  for (const endpoint of endpoints) for (const outcome of ['abstained', 'incomplete', 'unavailable']) {
    const model = flash('No matching site', .9, false);
    model.result.answers.site = { value: 'None', complete: true, valid: true };
    if (outcome === 'incomplete') model.result.truncated = true;
    if (outcome === 'unavailable') model.AI.run = async () => { model.requests.push(outcome); throw Error('mock outage'); };
    const text = 'Where is a strand in the barrel wall?';
    const out = await httpRequest(endpoint, gfp, text, { AI: model.AI, TYPESAFE_API_KEY: true });
    checkEmpty(out, endpoint);
    assert.equal(model.requests.length, 1, endpoint + ' ' + outcome);
  }
});

test('invalid voice offers spend no session and a rejected offer reports the applicable limit', async () => {
  const origin='https://residue.test';
  const request = sdp => new Request(origin+'/api/live',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({protein_id:'P42212',sdp})});
  let attempts = 0;
  const limiter={limit:async () => {attempts++; return {success:false};}};
  const invalid=await worker.fetch(request('bad offer'),{LIVE_RATE:limiter});
  assert.equal(invalid.status,400);
  assert.equal(attempts,0);
  const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
  const rapid=await worker.fetch(request(offer),{LIVE_RATE:limiter});
  assert.equal((await rapid.json()).limit,'per_minute');
  const daily=await worker.fetch(request(offer),{ALLOWANCE:{idFromName:x=>x,get:()=>({fetch:async()=>new Response(null,{status:429})})}});
  assert.equal((await daily.json()).limit,'daily');
});
