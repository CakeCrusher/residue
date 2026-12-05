import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { proteins } from '../src/catalog.js';
import { requestedRanges } from '../src/spoken-range.js';
import { normalizeMoment, localize, observe as liveObserve } from '../worker/explore.js';
const jevURL = 'https://api.typesafe.ai/v1/systemone';
const observe = (env, moment) => liveObserve({TYPESAFE_API_KEY:'fixture', ...env}, moment);
function mockModel(t, model = () => { throw Error('Unexpected model request'); }) {
  return t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url) !== jevURL) return model(url, init);
    const {state, questions} = JSON.parse(init.body);
    assert.ok(questions.forward);
    const score = /^(?:Hello|What time is it|Beta strands lie|Would you rather)/i.test(state.latest.text) ? .03 : .9;
    return Response.json({ answers: { forward: { noul: score }, change_view: { noul: score } } });
  });
}
beforeEach(t => { mockModel(t); });
const enzyme = proteins.find((p) => p.id === 'P00918');
const m = (q, extras = {}) =>
  normalizeMoment({
    protein_id: enzyme.id,
    latest: { role: 'visitor', text: q },
    model: 'flash',
    final: true,
    ...extras,
  });
test('spoken coordinates preserve a continuous interval, a disjoint set, and residue identities', () => {
  assert.deepEqual(
    requestedRanges('Show me residues seventy-three through seventy-eight.', enzyme.sequence).spans,
    [{ start: 73, end: 78 }],
  );
  assert.deepEqual(requestedRanges('Show positions 94, 96 and 119.', enzyme.sequence).spans, [
    { start: 94, end: 94 },
    { start: 96, end: 96 },
    { start: 119, end: 119 },
  ]);
  assert.ok(requestedRanges('Show histidine ninety-four.', enzyme.sequence).spans);
  assert.ok(requestedRanges('Show me glycine 94.', enzyme.sequence).error);
  assert.ok(requestedRanges('Residues 251 through 400.', enzyme.sequence).error);
  assert.equal(requestedRanges('Where is the third helix?', enzyme.sequence), null);
});
test('a partial number waits for the end of the spoken range', async () => {
  const out = await observe({}, m('Show me residue 73', { final: false }));
  assert.deepEqual(out.spans, []);
  assert.equal(out.needs_final, true);
});
test('successive visitor requests reach different sites and can go beyond the introductory set', async () => {
  const visited = [];
  let focus;
  for (let i = 0; i < 4; i++) {
    const r = await observe({}, m('Show me something different.', { visited, focus }));
    assert.ok(r.spans?.length);
    assert.ok(!visited.includes(r.feature));
    visited.push(r.feature);
    focus = r.feature;
  }
  const more = await observe({}, m('Show a region outside the usual list.', { visited, focus }));
  assert.ok(more.spans.length);
  assert.ok(!enzyme.features.some((f) => f.id === more.feature));
  const back = await observe(
    {},
    m('Go back to the previous site.', {
      visited: [...visited, more.feature],
      focus: more.feature,
    }),
  );
  assert.equal(back.feature, focus);
});
test('a structural record outside the introductory set provides its mapped positions and citation', async () => {
  const r = await localize({}, m('Show the first helix.'));
  assert.deepEqual(r.spans, [{ start: 13, end: 18 }]);
  assert.match(r.source_url, /rcsb.org/);
});

test('spoken residue identities preserve the requested range or separate positions', () => {
  for (const q of ['H94–H96', 'from histidine ninety-four to histidine ninety-six']) {
    assert.deepEqual(requestedRanges(q, enzyme.sequence), { spans: [{ start: 94, end: 96 }] });
  }
  assert.deepEqual(requestedRanges('His94 and histidine ninety six', enzyme.sequence).spans, [
    { start: 94, end: 94 },
    { start: 96, end: 96 },
  ]);
  assert.ok(requestedRanges('His94 to glycine 96', enzyme.sequence).error);
});

test('a presenter explaining a strand in the current offset does not select an unrelated strand', async () => {
  const focus = 'range-73-78';
  for (const text of [
    'A beta strand',
    'A beta strand is a stretched segment',
    'You are now looking at a beta strand in this protein.',
  ]) {
    const moment = m(text, { latest: { text, role: 'guide' }, focus });
    const reply = await observe(
      {
        AI: {
          run: async () => {
            throw Error('unnecessary Flash call');
          },
        },
      },
      moment,
    );
    assert.deepEqual(reply.spans, []);
  }
  const text = 'Now let’s look at the first helix.';
  const move = await observe({}, m(text, { latest: { role: 'guide', text }, focus }));
  assert.deepEqual(move.spans, [{ start: 13, end: 18 }]);
});

test('voice history can return to any earlier offset and keeps prediction provenance', async () => {
  const current = 'zinc-site';
  for (const [prior, expectedGrounding] of [
    ['range-73-78', 'requested_coordinates'],
    ['estimate-73–78', 'sequence_prediction'],
  ]) {
    const out = await observe(
      {},
      m('Go back to the previous site.', { focus: current, visited: [prior, current] }),
    );
    assert.equal(out.feature, prior);
    assert.deepEqual(out.spans, [{ start: 73, end: 78 }]);
    assert.equal(out.needs_research, true);
    assert.equal(out.grounding, expectedGrounding);
  }
});

test('voice commands open the sequence and return to the whole molecule without changing residue labels', async () => {
  for (const [words, action] of [
    ['Could we see the whole molecule again?', 'whole_protein'],
    ['Zoom back out', 'whole_protein'],
    ['Can you show me the full amino acid sequence?', 'open_sequence'],
    ['Close the sequence view', 'close_sequence'],
  ]) {
    const out = await observe({}, m(words, { focus: 'range-73-78' }));
    assert.equal(out.action, action);
    assert.deepEqual(out.spans, []);
    const interim = await observe({}, m(words, { final: false }));
    assert.equal(interim.action, undefined);
  }
  const hypothesis = await observe(
    {},
    m('What does this entire protein do?', { focus: 'zinc-site' }),
  );
  assert.equal(hypothesis.action, undefined);
});

test('a plural spoken location question reaches the chosen sequence model and yields its actual estimate', async (t) => {
  const gfp = proteins.find((p) => p.id === 'P42212');
  const spans = [
    { start: 14, end: 18 },
    { start: 41, end: 50 },
  ];
  mockModel(t, async () =>
    Response.json({
      protein_id: gfp.id,
      coordinate_system: 'uniprot_1_based_inclusive',
      model_version: 'test-readout',
      spans,
    }),
  );
  const moment = normalizeMoment({
    protein_id: gfp.id,
    latest: { role: 'visitor', text: 'Which parts build the whole beta barrel' },
    model: 'tuned',
    final: true,
    utterance_complete: true,
  });
  const out = await observe({ TUNED_URL: 'https://test.modal.run/', TUNED_SECRET: 'x' }, moment);
  assert.equal(out.localizer, 'tuned-flash');
  assert.equal(out.needs_research, true);
  assert.deepEqual(out.spans, spans);
});

test('a general explanation from the guide does not start sequence-only inference', async () => {
  const p = proteins.find((p) => p.id === 'P42212');
  const text = 'Beta strands lie side by side and the broad arrows show their direction.';
  const out = await observe(
    { TUNED_URL: 'https://test.modal.run/', TUNED_SECRET: 'x' },
    normalizeMoment({
      protein_id: p.id,
      model: 'tuned',
      latest: { role: 'guide', text },
      final: true,
    }),
  );
  assert.deepEqual(out.spans, []);
  assert.equal(out.localizer, null);
});

test('the default location path sends the whole sequence and question, and can return an unlisted offset', async t => {
  const request = 'What region of this protein helps its fold hold together?';
  const records = [];
  const spans = [{ start: 72, end: 78 }];
  mockModel(t, async (_url, options) => {
    records.push(JSON.parse(options.body));
    return Response.json({ protein_id: enzyme.id, coordinate_system: 'uniprot_1_based_inclusive', model_version: 'test', spans });
  });
  const out = await localize({ TUNED_URL: 'https://test.modal.run/', TUNED_SECRET: 'x' }, m(request, {model: undefined}));
  assert.deepEqual(records, [{ protein_id: enzyme.id, sequence: enzyme.sequence, question: request, visual: true }]);
  assert.equal(out.localizer, 'tuned-flash');
  assert.deepEqual(out.spans, spans);
});

test('even for a named feature only the fine-tuned model can supply a predicted offset', async t => {
  const zinc = enzyme.features.find(f => f.id === 'zinc-site');
  const responses = [[{ start: 7, end: 9 }], [], null];
  mockModel(t, async () => {
    const spans = responses.shift();
    if (spans === null) throw Error('unavailable');
    return Response.json({ protein_id: enzyme.id, coordinate_system: 'uniprot_1_based_inclusive', model_version: 'test', spans });
  });
  for (const [expected, origin] of [[[{start: 7, end: 9}], 'tuned-flash'], [[], 'tuned-flash'], [[], 'tuned-unavailable']]) {
    const out = await localize({ TUNED_URL: 'https://test.modal.run/', TUNED_SECRET: 'x' }, m(zinc.questions[0], {model: undefined}));
    assert.deepEqual(out.spans, expected);
    assert.equal(out.localizer, origin);
    assert.equal(out.feature, null);
  }
});

test('separately spoken neighboring residues use a known feature briefing for the same selected amino acids', async () => {
  const out = await localize({}, normalizeMoment({
    protein_id: 'P42212', latest: {role: 'guide', text: 'Ser65, Tyr66 and Gly67.'}, final: true, model: 'flash',
  }));
  assert.equal(out.view.label, 'Chromophore');
  assert.equal(out.needs_research, false);
  assert.deepEqual(out.spans, [{start: 65, end: 65}, {start: 66, end: 66}, {start: 67, end: 67}]);
});

test('approved casual questions and follow-ups reach the tuned model with no list of sites', async t => {
  const calls = [];
  const spans = [{start: 16, end: 18}, {start: 39, end: 43}];
  mockModel(t, async (url, options) => {
    assert.equal(String(url), 'https://fixture.modal.run/');
    const input = JSON.parse(options.body);
    calls.push(input);
    return Response.json({ protein_id: input.protein_id, coordinate_system: 'uniprot_1_based_inclusive',
      spans, selection: 'best_available', model_version: 'fixture' });
  });
  const env = { TUNED_URL: 'https://fixture.modal.run/', TUNED_SECRET: 'test', TYPESAFE_API_KEY: 'test' };
  for (const [protein_id, text, prior] of [
    ['P42212', 'What are the 11 strands that surround when you look from the top of the funnel?'],
    ['P42212', 'Yeah, show me those like strands that surround the surround the center'],
    ['P42212', 'Can you show me like where they narrow down', 'The eleven strands pack side by side.'],
    ['P42212', 'Can you focus that', 'One of them runs from residue 11 to residue 22.'],
    ['P42212', 'Yes, continue', 'The barrel surrounds the light-making group.'],
    ['P42212', 'What gives it that green color?'],
    ['P42212', 'Those twisty bits'],
    ['P42212', 'Where would this protein bind to like some other protein?'],
    ['P00918', 'Why does water matter here?'],
    ['P01308', 'How do those pieces stick together?', 'Insulin has two chains.'],
    ['P0DP23', 'Why does the shape change?'],
  ]) {
    const before = calls.length;
    const history = prior ? [{role: 'guide', text: prior}] : [];
    const out = await observe(env, normalizeMoment({protein_id, latest: {role: 'visitor', text}, final: true, history}));
    assert.equal(calls.length, before + 1, text);
    assert.equal(calls.at(-1).sequence, proteins.find(p => p.id === protein_id).sequence);
    assert.equal(calls.at(-1).visual, true);
    if (prior) assert.ok(calls.at(-1).question.includes(prior), text);
    assert.equal(out.router, 'jev');
    assert.equal(out.approved, true);
    assert.equal(out.selection, 'best_available');
    assert.deepEqual(out.spans, spans, text);
    assert.equal(out.localizer, 'tuned-flash');
    assert.equal(out.feature, null);
  }
});

test('guide alternatives, social chatter and incomplete turns leave the tuned model idle', async t => {
  let calls = 0;
  mockModel(t, async () => { calls++; throw Error('unexpected inference'); });
  const env = {TUNED_URL: 'https://fixture.modal.run/', TUNED_SECRET: 'test'};
  for (const [role, text, final] of [
    ['guide', 'Would you rather look at one of the barrel strands, say V11 to V22, or a turn at 61 to 63?', true],
    ['visitor', 'Hello', true], ['visitor', 'What time is it in Paris?', true], ['visitor', 'Where is the', false],
  ]) {
    const out = await observe(env, normalizeMoment({protein_id:'P42212', latest:{role, text}, final}));
    assert.deepEqual(out.spans, []);
  }
  assert.equal(calls, 0);
});

test('every live prediction requires affirmative Jev approval, including an obvious site and a guide presentation', async t => {
  const events = [];
  let vote = .29;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url) === jevURL) {
      events.push('jev');
      if (vote === null) return new Response(null, {status:503});
      return Response.json({answers:{forward:{noul:vote}}});
    }
    events.push('clairic');
    const request = JSON.parse(options.body);
    return Response.json({protein_id:request.protein_id, coordinate_system:'uniprot_1_based_inclusive',spans:[{start:28,end:31}]});
  });
  const env = {TYPESAFE_API_KEY:'fixture', TUNED_URL:'https://fixture.modal.run/',TUNED_SECRET:'fixture'};
  for (const role of ['visitor','guide']) {
    const turn = normalizeMoment({protein_id:'P42212',latest:{role,text:'Here are the eleven strands'},streaming:true,final:false});
    for (const value of [.29, null, .31]) {
      vote = value;
      events.length = 0;
      const result = await liveObserve(env, turn);
      assert.deepEqual(events, value === .31 ? ['jev','clairic'] : ['jev']);
      assert.equal(result.approved, value === .31);
      assert.equal(result.spans.length, Number(value === .31));
    }
    events.length = 0;
    const result = await liveObserve(env, {...turn,probe:true});
    assert.deepEqual(events,['jev']);
    assert.deepEqual(result.spans,[]);
    assert.equal(result.approved,true);
  }
});

test('Jev receives the displayed topic and elapsed time, and can approve an explanation while holding its current location', async t => {
  const seen = [];
  let change = .04;
  t.mock.method(globalThis,'fetch',async (url,init) => {
    const body = JSON.parse(init.body); seen.push({url:String(url),body});
    if (String(url) === jevURL) return Response.json({answers:{forward:{noul:.99},change_view:{noul:change}}});
    return Response.json({protein_id:'P42212',coordinate_system:'uniprot_1_based_inclusive',spans:[{start:65,end:67}]});
  });
  const env={TYPESAFE_API_KEY:'test',TUNED_URL:'https://fixture.modal.run/',TUNED_SECRET:'test'};
  const base={protein_id:'P42212',focus:'estimate-24–35',streaming:true,
    view_context:{topic:'Where does the strand go?',source:'visitor',age_ms:1900,same_utterance:false}};
  const hold=await liveObserve(env,normalizeMoment({...base,latest:{role:'guide',text:'This stretch makes part of the barrel wall.'}}));
  assert.equal(hold.approved,true); assert.equal(hold.hold_view,true);
  assert.equal(hold.change_view,.04); assert.deepEqual(hold.spans,[]); assert.equal(seen.length,1);
  assert.equal(seen[0].body.state.last_camera_move.age_ms,1900);
  assert.equal(seen[0].body.state.last_camera_move.topic,base.view_context.topic);
  assert.match(seen[0].body.state.showing,/24–35/);
  assert.ok(seen[0].body.questions.change_view);
  change=.98;
  const move=await liveObserve(env,normalizeMoment({...base,latest:{role:'guide',text:'Now let’s look at the light emitter.'}}));
  assert.equal(move.localizer,'tuned-flash'); assert.equal(seen.length,3);
});
