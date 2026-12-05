// Exercise the public viewer through its real software drawing path in Node.
// An optional SVG contact sheet records the exact paths emitted by that path.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { proteins } from '../web/src/catalog.js';
import { createMoleculeView } from '../web/src/molecule.js';

const document = new EventTarget();
document.hidden = false;
const window = new EventTarget();
const frames = new Map();
let serial = 0, now = performance.now();
window.devicePixelRatio = 1;
window.matchMedia = () => Object.assign(new EventTarget(), { matches: true });
window.requestAnimationFrame = fn => { frames.set(++serial, fn); return serial; };
window.cancelAnimationFrame = id => frames.delete(id);
Object.assign(globalThis, { document, window });
const readAsset = async url => {
  assert.match(url, /^\/structures\/[a-z0-9]+\.json$/);
  return JSON.parse(await readFile(new URL('../web/public' + url, import.meta.url)));
};
globalThis.fetch = async () => assert.fail('A bundled structure requested the network.');

function advance(n = 1, ms = 1000 / 60) {
  for (let i = 0; i < n; i++) {
    const batch = [...frames.values()];
    frames.clear();
    now += ms;
    for (const draw of batch) draw(now);
  }
}

class RecordingCanvas extends EventTarget {
  constructor(width, height) {
    super();
    this.box = { width, height };
    this.attrs = new Map();
    this.style = {};
    this.polygons = [];
    this.draw = {
      globalAlpha: 1, beginPath: () => { this.path = []; },
      moveTo: (x, y) => this.path.push([x, y]), lineTo: (x, y) => this.path.push([x, y]),
      closePath() {}, setTransform() {}, fillRect() {}, stroke() {},
      fill: () => this.polygons.push({ path: this.path, color: this.draw.fillStyle, alpha: this.draw.globalAlpha }),
      clearRect: () => { this.polygons = []; }
    };
  }
  getContext(kind) { return kind === '2d' ? this.draw : null; }
  getBoundingClientRect() { return this.box; }
  hasAttribute(k) { return this.attrs.has(k); }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  setAttribute(k, v) { this.attrs.set(k, v); }
  removeAttribute(k) { this.attrs.delete(k); }
}

function extrema(polygons) {
  const bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const p of polygons) {
    for (const [x, y] of p.path) {
      assert(Number.isFinite(x) && Number.isFinite(y));
      bounds[0] = Math.min(bounds[0], x); bounds[1] = Math.min(bounds[1], y);
      bounds[2] = Math.max(bounds[2], x); bounds[3] = Math.max(bounds[3], y);
    }
  }
  return bounds;
}
function input(target, type, fields) {
  const event = Object.assign(new Event(type, { cancelable: true }), fields);
  target.dispatchEvent(event);
  return event;
}
function contained(bounds, rect) {
  assert(bounds[0] >= rect.left && bounds[1] >= rect.top &&
    bounds[2] <= rect.left + rect.width && bounds[3] <= rect.top + rect.height,
    JSON.stringify({ bounds, rect }));
}
function snapshot(polygons) {
  return polygons.map(({ path, color, alpha }) => {
    const points = path.map(([x, y]) => x.toFixed(1) + ',' + y.toFixed(1)).join(' ');
    return '<polygon points="' + points + '" fill="' + color + '" opacity="' + alpha.toFixed(2) +
      '" stroke="' + (alpha === 1 ? color : 'none') + '" stroke-width=".46" stroke-linejoin="round"/>';
  }).join('\n');
}

const preview = process.argv[2];
const panels = [];
const width = 420, height = 344;
const canvas = new RecordingCanvas(width, height);
let report, state;
const view = createMoleculeView(canvas, {
  onFocus: r => { report = r; }, onStatus: r => { state = r; }, reducedMotion: true
});
assert.equal(view.mode, 'canvas2d');
for (const protein of proteins) {
  await view.load(protein);
  advance();
  assert.equal(state.state, 'ready');
  assert.equal(state.observedCount, protein.observedSpans.reduce((n, s) => n+s.end-s.start+1, 0));
  assert(canvas.polygons.length > 200);
  contained(extrema(canvas.polygons), { left: 0, top: 0, width, height });
  if (preview) panels.push({ name: protein.name, label: protein.pdb, svg: snapshot(canvas.polygons) });
  for (const feature of protein.features) {
    view.focus(feature.spans);
    advance();
    if (feature.sequenceOnly) {
      assert.equal(report.observedCount, 0, feature.id);
      assert.deepEqual(report.observedSpans, []);
      continue;
    }
    assert.equal(report.requestedCount, report.observedCount, feature.id);
    assert.deepEqual(report.observedSpans, feature.spans);
    const colored = canvas.polygons.filter(p => p.alpha < 1);
    assert(colored.length > 0, feature.id);
    contained(extrema(colored), { left: 0, top: 0, width, height });
    if (preview && feature === protein.features[0]) {
      panels.push({ name: feature.label, label: protein.id, svg: snapshot(canvas.polygons) });
    }
  }
  view.reset(); advance(); assert.equal(report.observedCount, 0);
  const offCenter = { left: 142, top: 38, width: 225, height: 213 };
  view.setFrame(offCenter);
  view.focus(protein.features[protein.features.length - 1].spans); advance();
  contained(extrema(canvas.polygons.filter(p => p.alpha < 1)), offCenter);
  view.zoom(1.2); advance(); extrema(canvas.polygons);
  view.reset(); view.setFrame(null); advance();
}
const overview = extrema(canvas.polygons);
input(canvas, 'pointerdown', { pointerId: 7, button: 0, clientX: 80, clientY: 90 });
input(canvas, 'pointermove', { pointerId: 7, clientX: 133, clientY: 114 });
input(canvas, 'pointerup', { pointerId: 7 }); advance();
assert.notDeepEqual(extrema(canvas.polygons), overview);
assert(input(canvas, 'wheel', { deltaY: -90, deltaMode: 0 }).defaultPrevented);
advance();
input(canvas, 'keydown', { key: 'Home' }); advance();
assert.deepEqual(extrema(canvas.polygons), overview);
canvas.box = { width: 263, height: 491 };
window.dispatchEvent(new Event('resize')); advance();
contained(extrema(canvas.polygons), { left: 0, top: 0, ...canvas.box });
const insulin = proteins.find(p => p.id === 'P01308');
await view.load(insulin);
view.focus([{ start: 1, end: 24 }]); advance();
assert.equal(report.requestedCount, 24); assert.equal(report.observedCount, 0);
assert(!canvas.polygons.some(p => p.alpha < 1));
view.focus([{ start: 50, end: 91 }]); advance();
assert.deepEqual(report.observedSpans, [{ start: 50, end: 54 }, { start: 90, end: 91 }]);
view.setReducedMotion(false);
view.focus(insulin.features[1].spans); advance(12);
view.focus(insulin.features[0].spans); advance(72);
assert(canvas.polygons.some(p => p.alpha < 1));
assert(frames.size > 0);
view.setReducedMotion(true); advance();
assert.equal(frames.size, 0);
view.dispose(); assert.equal(frames.size, 0);

// Complete an obsolete fetch after another structure has already taken over.
let resolveFirst;
const gate = new Promise(resolve => { resolveFirst = resolve; });
const custom = { ...proteins[0], structureUrl: '/custom-gfp.json' };
globalThis.fetch = async url => {
  assert.equal(url, custom.structureUrl);
  await gate;
  return { ok: true, json: () => readAsset(proteins[0].structureUrl) };
};
const race = createMoleculeView(canvas, {
  reducedMotion: true, onStatus: r => { state = r; }, onFocus: r => { report = r; }
});
const stale = race.load(custom);
const latest = race.load(insulin);
race.focus([{ start: 90, end: 110 }]);
await latest; resolveFirst(); await stale; advance();
assert.equal(state.protein, insulin.id); assert.equal(report.observedCount, 21);
globalThis.fetch = async () => ({ ok: false, status: 404 });
await assert.rejects(race.load({ ...proteins[1], structureUrl: '/missing.json' }), /404/);
assert.equal(state.state, 'error');
race.dispose(); assert.equal(frames.size, 0);

if (preview) {
  const caption = 34, h = height + caption;
  const defs = '<defs><clipPath id="frame"><rect width="' + width + '" height="' + height + '"/></clipPath></defs>';
  const tiles = panels.map(({ name, label, svg }, i) => '<g transform="translate(' +
    (i % 2) * width + ' ' + Math.floor(i / 2) * h + ')"><g clip-path="url(#frame)">' + svg +
    '</g><text x="20" y="' + (height + 16) +
    '" font-family="sans-serif" font-size="13" fill="#dacfc0">' + name + ' · ' + label + '</text></g>');
  await writeFile(preview, '<svg xmlns="http://www.w3.org/2000/svg" width="' + width*2 +
    '" height="' + h*4 + '">' + defs + '<rect width="100%" height="100%" fill="#191816"/>' + tiles.join('') + '</svg>');
}
console.log(`Verified ${proteins.length} structures and ${proteins.reduce((n, p) => n + p.features.length, 0)} features, including partial and absent coverage, motion, input, resize, competing loads and disposal.`);
