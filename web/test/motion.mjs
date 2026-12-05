import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { proteins } from '../src/catalog.js';
import { createMoleculeView } from '../src/molecule.js';
import calmodulinAsset from '../public/structures/1cll.json' with { type: 'json' };

// Record selected paths from the real software painter and run its RAF clock.
let clock = performance.now(), pending, anchor, report, camera, landmark, measurement;
const window = new EventTarget(), document = new EventTarget(), media = new EventTarget();
window.matchMedia = () => media;
window.requestAnimationFrame = fn => { pending = fn; return 1; };
window.cancelAnimationFrame = () => { pending = null; };
Object.assign(globalThis, { window, document });
function advance(count = 1, ms = 50) {
  for (let i = 0; i < count; i++) {
    clock += ms;
    const frame = pending;
    pending = null;
    frame?.(clock);
  }
}
let box = { width: 760, height: 500 };
let rect = { left: 244, top: 43, width: 484, height: 365 };
let bounds, opacity, colors;
function vertex(x, y) {
  if (ctx.globalAlpha === 1) return;
  bounds[0] = Math.min(bounds[0], x); bounds[1] = Math.min(bounds[1], y);
  bounds[2] = Math.max(bounds[2], x); bounds[3] = Math.max(bounds[3], y);
}
const ctx = {
  globalAlpha: 1, moveTo: vertex, lineTo: vertex,
  clearRect() { bounds = [Infinity, Infinity, -Infinity, -Infinity]; opacity = 0; colors = new Set(); },
  fill() { if (this.globalAlpha < 1) { opacity = Math.max(opacity, this.globalAlpha); colors.add(this.fillStyle); } },
  beginPath() {}, closePath() {}, setTransform() {}, stroke() {}
};
const captures = new Set();
const canvas = Object.assign(new EventTarget(), {
  style: {}, getBoundingClientRect: () => box, getContext: kind => kind === '2d' ? ctx : null,
  getAttribute: () => null, hasAttribute: () => true, setAttribute() {}, removeAttribute() {},
  setPointerCapture: id => captures.add(id), hasPointerCapture: id => captures.has(id),
  releasePointerCapture: id => captures.delete(id)
});
const view = createMoleculeView(canvas, { renderer: 'canvas2d', frame: () => rect,
  onAnchor: p => {
    anchor = p;
    if (p?.visible) assert(p.x > rect.left && p.x < rect.left + rect.width && p.y > rect.top && p.y < rect.top + rect.height);
  }, onFocus: r => { report = r; }, onMeasurement: m => { measurement = m; } });
function input(type, fields) {
  const e = Object.assign(new Event(type, { cancelable: true }), fields);
  canvas.dispatchEvent(e);
  return e;
}
function centerError() {
  assert(anchor?.visible);
  return Math.hypot(anchor.x - rect.left - rect.width / 2, anchor.y - rect.top - rect.height / 2);
}
function checkBounds() {
  assert(bounds[0] < bounds[2] && bounds[1] < bounds[3]);
  assert(bounds[0] >= rect.left && bounds[2] <= rect.left + rect.width &&
    bounds[1] >= rect.top && bounds[3] <= rect.top + rect.height, JSON.stringify(bounds));
}
const project = Vector3.prototype.project;
// Observe the exact point and camera supplied to the public landmark callback.
// Reproject those four points in the group view, which has no single callout.
Vector3.prototype.project = function (c) {
  camera = c;
  landmark = this.clone();
  return project.call(this, c);
};
const calmodulin = proteins.find(p => p.pdb === '1CLL');
const spans = id => calmodulin.features.find(f => f.id === id).spans;
const loops = ['first', 'second', 'third', 'fourth'].map(n => spans(n + '-calcium-loop'));
const ions = [];
let smallestGap = Infinity, largestDrift = 0;
try {
  media.matches = true;
  await view.load(calmodulin);
  for (const loop of loops) {
    view.focus(loop); advance();
    assert.equal(anchor.kind, 'calcium');
    assert(centerError() < 1e-6);
    ions.push(landmark);
  }
  const measured = calmodulinAsset.details.filter(d => d.kind === 'calcium').map(d => new Vector3(...d.atoms[0].slice(1)));
  for (const [i, ion] of ions.entries()) {
    for (let j = 0; j < i; j++) assert(Math.abs(ion.distanceTo(ions[j]) - measured[i].distanceTo(measured[j])) < 1e-6);
  }
  for (const portrait of [false, true]) {
    if (portrait) {
      box = { width: 360, height: 780 };
      rect = { left: 12, top: 90, width: 336, height: 370 };
      window.dispatchEvent(new Event('resize'));
    }
    for (const loop of loops) {
      view.focus(loop); advance();
      view.focus(spans('calcium-ligands')); advance();
      assert.equal(report.observedCount, 20); assert.equal(anchor, null);
      checkBounds();
      const points = ions.map(ion => project.call(ion.clone(), camera))
        .map(p => [(p.x + 1) * box.width / 2, (1 - p.y) * box.height / 2]);
      for (const [i, [x, y]] of points.entries()) {
        assert(x > rect.left && x < rect.left + rect.width && y > rect.top && y < rect.top + rect.height);
        for (const [u, v] of points.slice(0, i)) {
          const gap = Math.hypot(x - u, y - v) / Math.min(rect.width, rect.height);
          smallestGap = Math.min(smallestGap, gap);
          assert(gap > .09, 'Calcium pockets overlap in projection: ' + gap);
        }
      }
    }
  }

  view.focus(loops[0]); advance();
  view.setReducedMotion(false);
  view.focus(loops[3]); advance(7);
  const before = camera.position.clone(); advance();
  const velocity = camera.position.clone().sub(before), atSwitch = camera.position.clone();
  view.focus(loops[0]); view.focus(loops[2]); advance();
  const next = camera.position.clone().sub(atSwitch);
  const speedRatio = next.length() / velocity.length();
  assert(speedRatio > .5 && speedRatio < 1.5 && next.angleTo(velocity) < .35, 'Camera stalled or jumped on retarget');
  advance(35);
  assert(report.observedSpans[0].start === loops[2][0].start);
  const angle = camera.quaternion.clone();
  for (let i = 0; i < 35; i++) { advance(); largestDrift = Math.max(largestDrift, centerError()); }
  assert(largestDrift < .01 && angle.angleTo(camera.quaternion) > .001);

  // A new site or keyboard command ends the previous touch gesture. Orbiting
  // mid-flight still lets the measured site finish arriving at its pivot.
  const down = id => input('pointerdown', { pointerId: id, button: 0, clientX: 40 * id, clientY: 100 });
  down(1); down(2); view.focus(loops[0]); assert.equal(captures.size, 0);
  advance(5); down(3);
  input('pointermove', { pointerId: 3, clientX: 155, clientY: 110 });
  assert(input('keydown', { key: 'ArrowRight' }).defaultPrevented);
  assert.equal(captures.size, 0);
  input('pointermove', { pointerId: 3, clientX: 320, clientY: 200 });
  advance(35); assert(centerError() < .01);

  view.focus(loops[3]); advance(4);
  view.setReducedMotion(null); advance();
  assert(centerError() < 1e-6 && !pending, 'System reduced motion must settle in one frame');
  const still = camera.matrixWorld.clone(); advance(10); assert(still.equals(camera.matrixWorld));
  const beforePinch = camera.position.distanceTo(landmark);
  down(1); down(2); input('pointermove', { pointerId: 2, clientX: 100, clientY: 100 });
  assert(input('wheel', { deltaY: -120, deltaMode: 0 }).defaultPrevented); advance();
  assert(Math.abs(camera.position.distanceTo(landmark) * 1.5 - beforePinch) < 1e-6);
  assert(input('keydown', { key: 'Home' }).defaultPrevented); advance();
  assert(captures.size === 0 && report.observedCount === 0 && !pending);
  const enzyme = proteins.find(p => p.pdb === '2CBA');
  await view.load(enzyme); advance();
  const overviewDistance = camera.position.length();
  view.focus(enzyme.features.find(f => f.id === 'proton-shuttle').spans); advance();
  assert.equal(anchor.kind, 'residue'); assert(centerError() < 1e-6); checkBounds();
  const distance = camera.position.distanceTo(landmark);
  assert(distance > overviewDistance * .25 && distance < overviewDistance * .45);
  assert(bounds[2] - bounds[0] < rect.width * .4);
  const sparseOpacity = opacity;
  const gfp = proteins.find(p => p.pdb === '1GFL');
  await view.load(gfp); view.focus(gfp.features.find(f => f.id === 'barrel-wall').spans); advance();
  checkBounds();
  assert(Math.max((bounds[2] - bounds[0]) / rect.width, (bounds[3] - bounds[1]) / rect.height) > .62);
  assert(opacity < sparseOpacity * .5 && colors.size > 12, 'Broad focus must retain shaded ribbon surfaces');

  const insulin = proteins.find(p => p.pdb === '1MSO');
  await view.load(insulin); view.focus(insulin.features.find(f => f.id === 'disulfides').spans); advance();
  assert(opacity > 0);
  view.setReducedMotion(false);
  view.focus(insulin.features.find(f => f.id === 'c-peptide').spans); advance(1, 16);
  assert(report.requestedCount > 0 && report.observedCount === 0 && anchor === null && opacity === 0);
  view.setReducedMotion(true); view.focus([{ start: 20, end: 25 }]); advance();
  assert(report.observedCount === 1 && report.observedSpans[0].start === 25 && opacity > 0 && anchor === null);
  await view.load(enzyme);
  view.focus([{ start: 94, end: 94 }, { start: 119, end: 119 }],
    { kind: 'distance', positions: [94, 119], angstroms: 5.5 });
  advance();
  const painted = [...colors].map(css => css.slice(4,-1).split(',').map(Number));
  assert.ok(painted.some(([r,g,b]) => b > g && b - r > 35), 'First endpoint must be blue');
  assert.ok(painted.some(([r,g,b]) => r > g && r - b > 35), 'Second endpoint must be orange in the same frame');
  assert.equal(measurement.angstroms, 5.5);
  const endpoints = measurement.points.map(p => [p.x, p.y]);
  assert(Math.hypot(endpoints[0][0] - endpoints[1][0], endpoints[0][1] - endpoints[1][1]) > 5);
  input('keydown', { key: 'ArrowRight' }); advance();
  assert.equal(measurement.angstroms, 5.5);
  assert.notDeepEqual(measurement.points.map(p => [p.x, p.y]), endpoints);
  view.reset(); advance();
  assert.equal(measurement, null);
  console.log(`Motion QA passed. Minimum calcium spacing ${(100 * smallestGap).toFixed(1)}% of the short frame dimension, retarget speed ratio ${speedRatio.toFixed(2)}, maximum settled landmark drift ${largestDrift.toFixed(4)} CSS px.`);
} finally {
  Vector3.prototype.project = project;
  view.dispose();
  assert.equal(pending, null);
}
