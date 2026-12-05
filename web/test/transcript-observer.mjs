import assert from 'node:assert/strict';
import test from 'node:test';
import { TranscriptObserver } from '../src/observer.js';

const approved = {router:'jev', approved:true};
const result = (start, end = start, change = .98) => ({...approved, forward:.92, change_view:change, localizer:'tuned-flash', spans:[{start, end}]});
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
  assert.equal(views.length,1);
  for (let i=0;i<6;i++) await tick(400);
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

test('a confident completed refinement updates nearby residues once in the existing camera framing', async t => {
  const {observer,views,tick} = setup(t, r => result(10, r.latest.text.includes('center') ? 22 : 20));
  observer.add('visitor','Show the strands',{key:'v'});
  await tick(400);
  observer.add('visitor','Show the strands near the center.',{key:'v',final:true});
  await tick(400);
  assert.equal(views.length,1);
  for (let i=0;i<8;i++) await tick(400);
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

test('describing the current highlight repeatedly holds all its spans together, even after the view ages', async t => {
  const group = [{start:23,end:23},{start:26,end:28},{start:65,end:65}];
  let repeated = 0;
  const {observer,views,calls,tick} = setup(t, r => {
    if (r.latest.role === 'visitor') return {...result(23),spans:group};
    return result(++repeated % 2 ? 28 : 196, undefined, .12);
  });
  observer.add('visitor','Which parts are active?',{key:'v',final:true}); await tick(400);
  for (const [i, text] of ['The site touches a strand.','This helps make the wall.',
      'Those numbers mark the same stretch.','An amino acid is one link in the chain.'].entries()) {
    observer.add('guide',text,{key:'g-'+i,final:true}); await tick(400); await tick(3500);
  }
  await tick(20000);
  assert.equal(repeated,4);
  assert.deepEqual(views.map(v=>v.out.spans),[group]);
  const state = calls.at(-1).request.view_context;
  assert.equal(state.topic,'Which parts are active?');
  assert.equal(state.source,'visitor');
  assert.ok(state.age_ms > 8000);
});

test('a presenter can introduce a new target while Jev keeps polling, with one move at the completed sentence', async t => {
  const {observer,views,calls,tick} = setup(t, r => r.latest.role === 'visitor' ? result(24,35) : result(65,67,.96));
  observer.add('visitor','Where does this strand run?',{key:'v',final:true}); await tick(400);
  await tick(6000);
  for (const text of ['Now let’s see the chromophore','Now let’s see the chromophore at the middle','Now let’s see the chromophore at the middle of the barrel']) {
    observer.add('guide',text,{key:'g'}); await tick(400);
    assert.equal(views.length,1);
  }
  observer.add('guide','Now let’s see the chromophore at the middle of the barrel.',{key:'g',final:true});
  await tick(400);
  assert.deepEqual(views.map(v=>v.out.spans),[[{start:24,end:35}],[{start:65,end:67}]]);
  assert.ok(calls.filter(c=>c.request.latest.role === 'guide').length >= 3);
});

test('a moderate new question must wait longer immediately after a move than on an old view', async t => {
  const {observer,views,tick} = setup(t, r => r.latest.text.includes('first') ? result(10,20) : result(75,88,.78));
  observer.add('visitor','What is the first strand?',{key:'a',final:true}); await tick(400);
  observer.add('visitor','What binds the metal?',{key:'b',final:true}); await tick(400);
  for (let n=0;n<4;n++) await tick(400);
  assert.equal(views.length,1);
  for (let n=0;n<8;n++) await tick(400);
  assert.equal(views.length,2);
  await tick(14000);
  observer.add('visitor','Where is the first strand?',{key:'c',final:true}); await tick(400);
  await tick(14000);
  observer.add('visitor','What binds the metal?',{key:'d',final:true}); await tick(400);
  assert.equal(views.length,4);
  assert.equal(views.at(-1).at - views.at(-2).at,14400);
});

test('a tentative prediction and an unfinished guide clause cannot dislodge a recent strong selection', async t => {
  const {observer,views,tick} = setup(t, r => r.latest.role === 'visitor' ? result(94,96) :
    {...result(34,89,.88),selection:'best_available'});
  observer.add('visitor','Where does the zinc sit?',{key:'v',final:true}); await tick(400);
  observer.add('guide','This pocket sits near another stretch',{key:'g'}); await tick(400);
  for (let n=0;n<32;n++) await tick(400);
  assert.equal(views.length,1);
});

test('a visitor prediction arriving during the guide’s answer waits for the end of the sentence', async t => {
  const waiting=deferred();
  const {observer,views,tick}=setup(t,r => r.latest.role==='guide' ? {...approved,hold_view:true} :
    r.latest.text.includes('glow') ? waiting.pending : result(11,22));
  observer.add('visitor','What is this strand?',{key:'old',final:true}); await tick(400); await tick(7000);
  observer.add('visitor','What makes it glow?',{key:'new',final:true}); await tick(400);
  observer.add('guide','The light comes from a chemical group',{key:'g'}); await tick(400);
  waiting.finish(result(65,67)); await tick(0); await tick(400);
  assert.equal(views.length,1);
  observer.add('guide','The light comes from a chemical group in the middle.',{key:'g',final:true});
  assert.equal(views.length,2);
  assert.deepEqual(views.at(-1).out.spans,[{start:65,end:67}]);
});

test('late guide inference is discarded and restarting voice preserves the actual age of a retained view', async t => {
  const late=deferred(); const {observer,views,calls,tick}=setup(t,()=>late.pending);
  observer.restoreView({label:'One strand',spans:[{start:11,end:22}]},{at:87000,topic:'The barrel wall',role:'visitor',strength:.9});
  observer.add('guide','Next, let’s inspect the central light emitter.',{key:'g',final:true}); await tick(400);
  assert.equal(calls[0].request.view_context.age_ms,13400);
  await tick(11000); late.finish(result(65,67)); await tick(0);
  assert.equal(views.length,0);
});
