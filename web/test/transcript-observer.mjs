import assert from 'node:assert/strict';
import test from 'node:test';
import { TranscriptObserver } from '../src/observer.js';

const approved = {router:'jev', approved:true};
const result = (start, end = start) => ({...approved, localizer:'tuned-flash', spans:[{start, end}]});
const deny = {router:'jev', approved:false, spans:[]};
function deferred() {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  return {pending, finish};
}
function setup(t, respond) {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:100000});
  const calls = [], views = [], captions = [], failures = [];
  const observer = new TranscriptObserver({
    context: () => ({protein_id:'P42212', model:'auto', focus:null}),
    send(request, signal) { calls.push({request, signal, at: Date.now() - 100000}); return respond(request, signal); },
    caption: line => captions.push(line), result: (out, turn) => views.push({out,turn,at:Date.now() - 100000}),
    fail: err => failures.push(err.message),
  });
  t.after(() => observer.clear());
  const tick = async ms => {t.mock.timers.tick(ms); await Promise.resolve(); await Promise.resolve();};
  return {observer,calls,views,captions,failures,tick};
}

test('continuous visitor speech reaches Jev every 400 ms while one model call is pending', async t => {
  const first = deferred();
  let runs = 0;
  const {observer,calls,views,tick} = setup(t, r => r.probe ? approved : ++runs === 1 ? first.pending : result(26,33));
  // No gap between these transcript deltas is longer than 100 ms.
  for (const word of ['Why',' do',' these',' strands',' seem',' to',' wrap',' around',' the',' bright',' green',' center']) {
    observer.add('visitor',word,{append:true});
    await tick(100);
  }
  assert.deepEqual(calls.map(c => c.at), [400,800,1200]);
  assert.deepEqual(calls.map(c => c.request.probe), [false,true,true]);
  assert.ok(calls.every(c => !c.request.final && c.request.streaming));
  assert.equal(runs,1);
  first.finish(result(8,14));
  await tick(0);
  assert.deepEqual(views[0].out.spans,[{start:8,end:14}]);
  await tick(400);
  assert.equal(runs,2);
  assert.equal(calls.at(-1).request.latest.text,'Why do these strands seem to wrap around the bright green center');
  await tick(400); await tick(400);
  assert.equal(views.length,2);
  const done = calls.length;
  await tick(10000);
  assert.equal(calls.length,done);
});

test('an unchanged transcript and a filler revision produce one model result', async t => {
  const {observer,calls,views,tick} = setup(t, r => r.probe ? approved : result(11,22));
  observer.add('visitor','Those strands',{key:'v'});
  await tick(400);
  observer.add('visitor','Those strands, um',{key:'v'});
  await tick(400);
  observer.add('visitor','Those strands, um',{key:'v',final:true});
  await tick(400); await tick(400);
  assert.equal(calls.filter(c => !c.request.probe).length,1);
  assert.equal(views.length,1);
  assert.ok(calls.some(c => c.request.probe));
});

test('overlapping speakers are sampled on the same tick and an older guide result cannot replace the visitor', async t => {
  const old = deferred();
  const {observer,calls,views,tick} = setup(t, r => r.probe ? approved : r.latest.role === 'guide' ? old.pending : result(65,67));
  observer.add('guide','Here is the outer wall.',{key:'g'});
  await tick(400);
  observer.add('visitor','Why is it green?',{key:'v'});
  observer.add('guide','Here is the outer wall of the barrel.',{key:'g'});
  await tick(400);
  assert.deepEqual(calls.filter(c => c.at === 800).map(c => c.request.latest.role),['visitor','guide']);
  old.finish(result(11,22)); await tick(0); await tick(400);
  assert.deepEqual(views.map(v => v.out.spans),[[{start:65,end:67}]]);
});

test('a replacement transcript cannot replay a stale region', async t => {
  const old = deferred();
  const {observer,views,tick} = setup(t, r => r.probe ? approved : r.latest.text.includes('zinc') ? old.pending : result(60,63));
  observer.add('visitor','Show the zinc site',{key:'v'});
  await tick(400);
  observer.add('visitor','Where does calcium bind?',{key:'v',final:true});
  await tick(400);
  old.finish(result(94)); await tick(0); await tick(400);
  assert.deepEqual(views.map(v => v.out.spans),[[{start:60,end:63}]]);
});

test('a second close prediction updates the highlight after the animation interval without reframing', async t => {
  const {observer,views,tick} = setup(t, r => result(10, r.latest.text.includes('center') ? 22 : 20));
  observer.add('visitor','Show the strands',{key:'v'});
  await tick(400);
  observer.add('visitor','Show the strands near the center',{key:'v'});
  await tick(400);
  assert.equal(views.length,1);
  await tick(400); await tick(400);
  assert.equal(views.length,2);
  assert.equal(views[1].out.keep_camera,true);
  assert.deepEqual(views[1].out.spans,[{start:10,end:22}]);
});

test('a final can recheck a denied partial and short follow-ups carry the guide transcript', async t => {
  const {observer,calls,views,tick} = setup(t, r => r.latest.role === 'guide' || !r.final ? deny : result(15));
  observer.add('guide','The 11 strands surround the center.',{key:'g',final:true});
  await tick(400);
  observer.add('visitor','Yes, continue',{key:'v'});
  await tick(400);
  observer.add('visitor','Yes, continue',{key:'v',final:true});
  await tick(400);
  assert.deepEqual(calls.at(-1).request.history,[{role:'guide',text:'The 11 strands surround the center.'}]);
  assert.equal(views.length,1);
});

test('the opening stays caption-only, duplicate deltas are dropped, and clearing cancels in-flight results', async t => {
  const job = deferred();
  const {observer,calls,captions,views,tick} = setup(t, () => job.pending);
  observer.add('guide','This is GFP. I’m listening.',{captionOnly:true,eventId:'a'});
  await tick(1200);
  assert.equal(calls.length,0);
  observer.add('visitor','A strand?',{append:true,eventId:'b'});
  observer.add('visitor','A strand?',{append:true,eventId:'b'});
  await tick(400);
  assert.equal(captions.length,2);
  assert.equal(calls.length,1);
  observer.clear();
  assert.ok(calls[0].signal.aborted);
  job.finish(result(80)); await tick(2000);
  assert.equal(views.length,0);
});

test('an unavailable approval is retried twice and never generates a camera result', async t => {
  const {observer,calls,views,failures,tick} = setup(t, () => ({router:'jev-unavailable', approved:false, retry:true}));
  observer.add('visitor','Can you focus that?',{final:true});
  for (let i=0;i<12;i++) await tick(400);
  assert.equal(calls.length,3);
  assert.equal(views.length,0);
  assert.equal(failures.length,1);
});

test('a denied greeting does not cancel the approved biology question that is still being located', async t => {
  const request = deferred();
  const {observer,views,tick} = setup(t, r => r.latest.text === 'Hello' ? deny : request.pending);
  observer.add('visitor','What do the strands surround?',{key:'question',final:true});
  await tick(400);
  observer.add('visitor','Hello',{key:'greeting',final:true});
  await tick(400);
  request.finish(result(41,48)); await tick(0);
  assert.deepEqual(views.map(v => v.turn.text),['What do the strands surround?']);
});

test('approvals from alternating speakers also share the camera clock', async t => {
  const {observer,views,tick} = setup(t, r => r.latest.role === 'guide' ? result(11,22) : result(65,67));
  observer.add('guide','Here is one strand.',{key:'g',final:true});
  await tick(400);
  observer.add('visitor','What makes it green?',{key:'v',final:true});
  await tick(400);
  assert.equal(views.length,1);
  await tick(400); await tick(400);
  assert.deepEqual(views.map(v=>v.turn.role),['guide','visitor']);
  assert.ok(views[1].at - views[0].at >= 1200);
});

test('a Jev-approved readback keeps the current view when an earlier partial returns late', async t => {
  const job = deferred();
  const out = {router:'jev', approved:true, localizer:'viewer_readback', spans:[], reply:'24–35'};
  const {observer,views,tick} = setup(t, r => r.probe ? out : job.pending);
  observer.add('visitor','What are the first and last residues',{key:'v'});
  await tick(400);
  observer.add('visitor','What are the first and last residues in the current highlight?',{key:'v',final:true});
  await tick(400);
  job.finish(result(80)); await tick(800);
  assert.deepEqual(views.map(v=>v.out.localizer),['viewer_readback']);
});
