import test from 'node:test';
import assert from 'node:assert/strict';
import {assignHighlights, highlightContext, mentionedHighlights} from '../src/highlights.js';
import {viewerUpdate} from '../src/voice.js';
import {normalizeMoment, observe} from '../worker/explore.js';
import {proteins} from '../src/catalog.js';

const spot = (start, end = start) => ({start, end});
const gfp = proteins.find(p => p.commonName === 'GFP');

test('an insertion and a small boundary refinement preserve the colors of retained stretches', () => {
  const first = assignHighlights([spot(23),spot(26,28),spot(65)]);
  assert.deepEqual(first.map(s => s.color), ['blue','orange','purple']);
  const next = assignHighlights([spot(12),spot(23),spot(25,28),spot(65)], first);
  assert.deepEqual(next.map(s => s.color), ['lime','blue','orange','purple']);
  assert.equal(new Set(next.map(s => s.hex)).size, 4);
  assert.equal(assignHighlights([spot(64,65)], next)[0].color, 'purple');
  const many = assignHighlights(Array.from({length:25}, (_, i) => spot(i*2+1)));
  assert.equal(new Set(many.map(row => row.cue)).size, many.length);
});

test('Live receives the rendered color assignment, including partial and sequence-only coverage', () => {
  const spans = [spot(1),spot(22,24),spot(229,232)];
  const highlights = assignHighlights(spans, assignHighlights([spans[1],spans[2]]));
  const message = viewerUpdate(gfp,{label:'Selected residues',spans,highlights}, 'visitor');
  const screen = JSON.parse(message.split('\n')[1]);
  assert.deepEqual(screen.highlights, [
    {start:1,end:1,color:'purple',visible:'sequence only'},
    {start:22,end:24,color:'blue',visible:'3D and sequence'},
    {start:229,end:232,color:'orange',visible:'partly in 3D'},
  ]);
  assert.deepEqual(highlightContext(gfp, []), []);
});

test('a spoken on-screen color and an intrinsic color question are distinguished', () => {
  const highlights = assignHighlights([spot(23), spot(26,28)]);
  assert.deepEqual(mentionedHighlights('Compare the blue and orange stretches.', highlights), highlights);
  assert.deepEqual(mentionedHighlights('What does the orange part do?', highlights), [highlights[1]]);
  assert.deepEqual(mentionedHighlights('What gives off blue light?', highlights), []);
  assert.deepEqual(mentionedHighlights('What is the green one?', highlights), []);
});

test('Jev sees actual visible colors and approves a readback without selecting another site', async t => {
  const posted = [];
  t.mock.method(globalThis,'fetch',async (url, init) => {
    assert.equal(String(url),'https://api.typesafe.ai/v1/systemone');
    posted.push(JSON.parse(init.body));
    return Response.json({answers:{forward:{noul:.92},change_view:{noul:.03}}});
  });
  const moment = normalizeMoment({protein_id:gfp.id, focus:'estimate-23,26–28,65',color_slots:[1,0,2],
    latest:{role:'visitor',text:'Why does the blue stretch look like that?'}, streaming:true});
  const out = await observe({TYPESAFE_API_KEY:'fixture'}, moment);
  assert.equal(posted.length,1);
  assert.match(posted[0].state.highlight_colors,/blue 26–28/);
  assert.equal(out.localizer,'viewer_readback');
  assert.deepEqual(out.spans,[]);
  assert.match(out.reply,/blue marks residues 26–28/i);
});
