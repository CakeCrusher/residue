import test from 'node:test';
import assert from 'node:assert/strict';
import { offsetResearch } from '../src/delegation.js';
import { researchSite } from '../worker/research.js';
import { proteins } from '../src/catalog.js';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const protein = proteins.find((p) => p.id === 'P00918');
const feature = (i, unknown) => ({
  id: 'range-' + i,
  label: 'Residue ' + i,
  spans: [{ start: i, end: i }],
  needsResearch: unknown,
});
test('known facts skip external lookup, unknown offsets coalesce, and a revisit uses the cached result', async () => {
  const calls = [],
    out = [],
    ui = [];
  const answer = {
    summary: 'Measured source evidence.',
    sources: [{ label: 'UniProt', url: 'https://www.uniprot.org/' }],
  };
  const s = offsetResearch({
    protein,
    delay: 1,
    lookup: async (p, spans) => {
      calls.push(spans);
      await pause(5);
      return answer;
    },
    publish: (type, event) => out.push({ type, ...event }),
    onEvidence: (f, r) => ui.push(f.id),
  });
  s.show(feature(94, false));
  assert.equal(s.delegated('known'), false);
  s.show(feature(74, true));
  s.delegated('d-123');
  s.delegated('d-123');
  await pause(14);
  assert.equal(calls.length, 1);
  assert.equal(ui.length, 1);
  assert.ok(out.some((e) => e.delegation_id === 'd-123' && e.type === 'session.thinking.append'));
  assert.ok(out.every(e => e.type !== 'session.commentary.append'));
  s.show(feature(74, true));
  await pause(3);
  assert.equal(calls.length, 1);
  s.show(feature(94, false));
  s.delegated('explicit', true);
  await pause(9);
  assert.equal(calls.length, 2);
  s.stop();
});
test('a late research answer cannot speak over a newly selected feature', async () => {
  let done;
  const spoken = [];
  const s = offsetResearch({
    protein,
    lookup: () =>
      new Promise((r) => {
        done = r;
      }),
    publish: (t, e) => spoken.push(e),
    delay: 1,
  });
  s.show(feature(34, true), 'pending');
  s.show(feature(94, false));
  done({ summary: 'stale', sources: [] });
  await pause(2);
  assert.equal(spoken.length, 0);
  s.stop();
});
test('research uses the exact accession, validates coordinates, and can explain the local evidence when sources are offline', async (t) => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(String(url));
    return new Response(null, { status: 503 });
  });
  const r = await researchSite(protein, [{ start: 73, end: 78 }]);
  assert.equal(r.uniprot, 'local_snapshot');
  assert.match(r.summary, /6 of 6/);
  assert.match(urls[0], /P00918\.json$/);
  assert.match(urls[1], /2CBA$/);
  await assert.rejects(researchSite(protein, [{ start: 0, end: 999 }]));
  assert.equal(urls.length, 2);
});

test('sequence estimates use local knowledge only when both the question and full predicted span set match', async (t) => {
  const { localize, normalizeMoment } = await import('../worker/explore.js');
  let spans = [
    { start: 94, end: 94 },
    { start: 96, end: 96 },
    { start: 119, end: 119 },
  ];
  const authenticated = { TUNED_URL: 'https://test.modal.run/', TUNED_SECRET: 'example' };
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      protein_id: protein.id,
      coordinate_system: 'uniprot_1_based_inclusive',
      model_version: 'test-readout',
      spans,
    }),
  );
  const locate = (text) =>
    localize(
      authenticated,
      normalizeMoment({
        protein_id: protein.id,
        latest: { role: 'visitor', text },
        final: true,
        model: 'tuned',
      }),
    );
  const known = await locate('Which residues bind the zinc ion?');
  assert.equal(known.grounding, 'sequence_prediction');
  assert.equal(known.needs_research, false);
  assert.equal(known.model_version, 'test-readout');
  assert.match(known.reply, /documented zinc-binding site/);
  const differentQuestion = await locate('Which part helps hold the fold together?');
  assert.equal(differentQuestion.needs_research, true);
  spans = [{ start: 73, end: 78 }];
  const unfamiliar = await locate('Which residues bind the zinc ion?');
  assert.equal(unfamiliar.needs_research, true);
});

test('restoring an initial view waits for the visitor before opening an external lookup', async () => {
  const calls = [];
  const s = offsetResearch({
    protein,
    delay: 1,
    lookup: async (...args) => {
      calls.push(args);
      return { summary: 'ok', sources: [] };
    },
    publish() {},
  });
  s.show(feature(75, true), null, false);
  await pause(3);
  assert.equal(calls.length, 0);
  s.delegated('requested');
  await pause(3);
  assert.equal(calls.length, 1);
  s.clearView();
  assert.equal(s.delegated('stale'), false);
  s.stop();
});

test('a cold model result can correlate with the question that opened its delegation', async () => {
  const { belongsToDelegation } = await import('../src/delegation.js');
  assert.equal(
    belongsToDelegation(
      'Where does the fluorescent green light',
      'Where does the fluorescent green light originate?',
    ),
    true,
  );
  assert.equal(
    belongsToDelegation('Where is the zinc site?', 'Could we look at the enzyme’s proton shuttle?'),
    false,
  );
  assert.equal(belongsToDelegation('show me', 'Show me something different'), false);
});

test('a follow-up about a predicted highlight uses the actual selected and annotated residue counts', async () => {
  const { selectedEvidenceReply } = await import('../src/delegation.js');
  const evidence = {
    selected_residues: 127,
    coverage: 'All measured.',
    evidence: [{ label: 'Entire barrel wall', overlap: 71, annotated_residues: 119 }],
  };
  assert.match(
    selectedEvidenceReply('Does the highlight cover the entire wall?', evidence, true),
    /71 of the 127 predicted.*119 residues.*overlap partially/,
  );
  assert.equal(selectedEvidenceReply('Where is the proton shuttle?', evidence, true), null);
});

test('actual viewer updates give Live the origin, exact spans and evidence without echoing an old spoken request', async t => {
  const {liveVoice} = await import('../src/voice.js');
  const sent = [];
  const channel = {readyState:'open', send:x => sent.push(JSON.parse(x)), close(){}};
  let connected;
  const connection = new Promise(resolve => {connected = resolve;});
  class Peer {
    iceGatheringState = 'complete';
    addTrack() {}
    createDataChannel() {return channel;}
    async createOffer() {return {sdp:'v=0 fixture'};}
    async setLocalDescription(x) {this.localDescription = x;}
    async setRemoteDescription() {connected();}
    close() {}
  }
  const values = {window:{RTCPeerConnection:Peer},RTCPeerConnection:Peer,Audio:class {pause(){}},navigator:{mediaDevices:{}}};
  for (const [key,value] of Object.entries(values)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{value,configurable:true});
    t.after(() => prior ? Object.defineProperty(globalThis,key,prior) : Reflect.deleteProperty(globalThis,key));
  }
  t.mock.method(globalThis,'fetch',async () => Response.json({sdp:'v=0 answer'}));
  const voice = liveVoice({protein,onState(){},onLine(){},onStop(){},onError:assert.fail,getStream:async () => ({getAudioTracks:()=>[],getTracks:()=>[]})});
  t.after(() => voice.stop());
  await connection;
  const event = data => channel.onmessage({data:JSON.stringify(data)});
  event({type:'session.started'});
  const count = sent.length;
  voice.show({id:'estimate-73–78',label:'Predicted region',spans:[{start:73,end:78}],estimate:true,tentative:true,
    description:'The selected residues overlap a strand.',sourceUrl:'https://www.uniprot.org/',needsResearch:false},
    'visitor',[], '', 'What about those flat pieces?', {keepCamera:true, observed:6});
  voice.clearView();
  assert.ok(sent.slice(count).every(e => e.type === 'session.thinking.append'));
  const context = JSON.parse(sent[count].content.split('\n')[1]);
  assert.deepEqual(context.residues,[{start:73,end:78}]);
  assert.equal(context.origin,'Earlier visitor speech');
  assert.ok(!sent[count].content.includes('What about those flat pieces?'));
  assert.equal(context.residuesWithCoordinates,6);
  assert.equal(context.tentative,true);
  assert.match(context.view,/current framing/);
  assert.match(context.explanation,/strand/);
  assert.match(sent.at(-1).content,/whole protein/);
  event({type:'session.closed'});
});

test('reading the visible numbers goes through Jev and preserves an unlisted model selection', async t => {
  const {observe,normalizeMoment} = await import('../worker/explore.js');
  const urls = [];
  t.mock.method(globalThis,'fetch',async url => {
    urls.push(String(url));
    return Response.json({answers:{forward:{valid:true, complete:true, noul:.91}}});
  });
  const moment = normalizeMoment({protein_id:protein.id, focus:'estimate-24–35',
    latest:{role:'visitor', text:'What are the first and last residue numbers in the current highlight?'}, streaming:true, probe:true});
  const out = await observe({TYPESAFE_API_KEY:'fixture'},moment);
  assert.equal(out.router,'jev');
  assert.equal(out.approved,true);
  assert.equal(out.localizer,'viewer_readback');
  assert.match(out.reply,/24–35/);
  assert.deepEqual(out.spans,[]);
  assert.equal(urls.length,1);
  assert.match(urls[0],/typesafe\.ai/);
});
