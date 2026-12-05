import * as THREE from 'three';
import { assignHighlights } from './highlights.js';
import gfp from '../public/structures/1gfl.json' with { type: 'json' };
import carbonicAnhydrase from '../public/structures/2cba.json' with { type: 'json' };
import insulin from '../public/structures/1mso.json' with { type: 'json' };
import calmodulin from '../public/structures/1cll.json' with { type: 'json' };

const base = import.meta.env?.BASE_URL ?? '/';
const BUNDLED = [gfp, carbonicAnhydrase, insulin, calmodulin].map(asset =>
  [base + 'structures/' + asset.pdb.toLowerCase() + '.json', asset]);

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const Y = V(0, 1, 0);
const Z = V(0, 0, 1);
const { clamp, lerp, smoothstep } = THREE.MathUtils;
const TAU = Math.PI * 2;
const FOV = 29;
const DEFAULT_PALETTE = { ribbon: '#f2e8d6', secondChain: '#cfbeaa', depth: '#534945' };

// Each eye and up vector is expressed in the unmodified PDB coordinate system.
const VIEWS = {
  '1GFL': { eye: [.27, -.53, .80], up: [.83, .49, .06] },
  '2CBA': { eye: [.79, -.27, -.56], up: [.16, .93, -.20] },
  '1MSO': { eye: [-.69, .66, .31], up: [-.14, -.20, .97] },
  '1CLL': { eye: [.60, -.06, .80], up: [.37, .90, -.19] }
};

function orthogonal(vector, tangent) {
  return vector.addScaledVector(tangent, -vector.dot(tangent));
}

function validWidth(vector, tangent) {
  orthogonal(vector, tangent);
  if (vector.lengthSq() < 0.00001) {
    orthogonal(vector.copy(Math.abs(tangent.y) < .9 ? Y : Z), tangent);
  }
  return vector.normalize();
}

function orderedSpans(spans, length) {
  const sorted = (Array.isArray(spans) ? spans : []).filter(s =>
    s && Number.isInteger(s.start) && Number.isInteger(s.end) &&
    s.start <= s.end && s.end >= 1 && s.start <= length
  ).map(s => ({ start: Math.max(1, s.start), end: Math.min(length, s.end) }))
    .sort((a, b) => a.start - b.start);
  const merged = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span.start <= last.end + 1) last.end = Math.max(last.end, span.end);
    else merged.push(span);
  }
  return merged;
}

function shapeStructure(asset) {
  const view = VIEWS[asset.pdb] ?? { eye: [0, 0, 1], up: [0, 1, 0] };
  const orient = new THREE.Matrix4().lookAt(V(...view.eye), V(), V(...view.up)).transpose();
  const world = (x, y, z) => V(x, y, z).applyMatrix4(orient);
  const rows = [];
  const segments = [];
  for (const [chainIndex, chain] of asset.chains.entries()) {
    for (const segment of chain.segments) {
      const residues = segment.map(([site, author, type, x, y, z, ox, oy, oz]) => ({
        site, author, type, chainIndex, point: world(x, y, z), oxygen: world(ox, oy, oz)
      }));
      rows.push(...residues);
      segments.push(residues);
    }
  }
  if (!rows.length) throw new Error('The structure has no measured backbone.');
  const points = rows.map(r => r.point);
  const center = new THREE.Box3().setFromPoints(points).getCenter(V());
  for (const p of points) p.sub(center);
  const radius = Math.max(...points.map(p => p.length())) + 2.7;
  // Nearby non-neighbour residues make a surface less exposed to ambient light.
  for (const r of rows) {
    let packing = 0;
    for (const q of rows) {
      if (r.chainIndex === q.chainIndex && Math.abs(q.site - r.site) < 4) continue;
      const d = r.point.distanceToSquared(q.point);
      if (d < 100) packing += (1 - Math.sqrt(d) / 10) ** 2;
    }
    r.shade = 1 - .31 * smoothstep(packing, .2, 3.9);
  }
  const details = asset.details.map(d => ({
    ...d, points: d.atoms.map(([, x, y, z]) => world(x, y, z).sub(center))
  }));
  return { rows, segments, details, points, radius, bySite: new Map(rows.map(r => [r.site, r])) };
}

function secondaryRuns(rows) {
  const runs = [];
  for (let i = 0; i < rows.length;) {
    let end = i;
    while (end + 1 < rows.length && rows[end + 1].type === rows[i].type) end++;
    const run = { type: rows[i].type, start: i, end };
    for (let j = i; j <= end; j++) runs[j] = run;
    i = end + 1;
  }
  return runs;
}

function cartoonSection(t, run) {
  const tube = .39;
  if (run.type === 'C') return [tube, tube, 0];
  const enter = smoothstep(t, run.start - .5, run.start + .28);
  const exit = 1 - smoothstep(t, run.end + .06, run.end + .5);
  const band = enter * exit;
  let width = run.type === 'H' ? (run.end - run.start < 4 ? 1.36 : 1.72) : 1.54;
  if (run.type === 'E' && run.end - run.start >= 2) {
    const shoulder = run.end - 1.25;
    width += 1.09 * smoothstep(t, shoulder - .17, shoulder + .10);
    width = lerp(width, .19, smoothstep(t, shoulder + .10, run.end + .48));
  }
  return [lerp(tube, width, band), lerp(tube, run.type === 'H' ? .29 : .255, band), band];
}

// Shared topology for both drawing paths. The software fallback uses the original
// quads for painter sorting. The GPU uses indexed triangles and smooth normals.
class Surface {
  constructor(palette, accent, coarse) {
    this.palette = [new THREE.Color(palette.ribbon), new THREE.Color(palette.secondChain)];
    this.accent = new THREE.Color(accent);
    this.coarse = coarse;
    this.positions = [];
    this.colors = [];
    this.labels = [];
    this.groups = new Map();
    this.indices = [];
    this.faces = [];
  }

  group(sites) {
    const key = sites.join(',');
    if (!this.groups.has(key)) this.groups.set(key, { id: this.groups.size, sites });
    return this.groups.get(key).id;
  }

  vertex(p, color, shade, group) {
    this.positions.push(p.x, p.y, p.z);
    this.colors.push(color.r * shade, color.g * shade, color.b * shade);
    this.labels.push(group);
  }

  face(a, b, c, d) {
    this.indices.push(a, b, c);
    if (d !== undefined) this.indices.push(a, c, d);
    if (this.coarse) this.faces.push([a, b, c, d ?? c]);
  }

  join(a, b, sides) {
    for (let j = 0; j < sides; j++) {
      const k = (j + 1) % sides;
      this.face(a + j, a + k, b + k, b + j);
    }
  }

  cap(base, sides, reverse) {
    for (let j = 1; j < sides - 1; j++) {
      if (reverse) this.face(base, base + j + 1, base + j);
      else this.face(base, base + j, base + j + 1);
    }
  }

  ribbon(rows) {
    if (rows.length === 1) {
      this.sphere(rows[0].point, .46, this.palette[rows[0].chainIndex % 2], this.group([rows[0].site]));
      return;
    }
    const n = rows.length;
    const runs = secondaryRuns(rows);
    const centers = rows.map((r, i) => {
      const p = r.point.clone();
      if (i === 0 || i === n - 1) return p;
      // Straighten the pleating of beta strands. Preserve the turns of helices.
      const s = r.type === 'E' ? .255 : r.type === 'H' ? .052 : .082;
      return p.multiplyScalar(1 - 2 * s).addScaledVector(rows[i - 1].point, s)
        .addScaledVector(rows[i + 1].point, s);
    });
    const curve = new THREE.CatmullRomCurve3(centers, false, 'centripetal');
    const widths = [];
    for (let i = 0; i < n; i++) {
      const r = rows[i];
      const run = runs[i];
      const tangent = curve.getTangent(i / (n - 1));
      const last = widths[i - 1];
      let side = r.oxygen.clone();
      if (r.type === 'H' && run.end - run.start >= 3) {
        // Successive discrete curvature vectors lie in the plane of a helical
        // turn. Their cross product estimates its local screw axis from Cαs.
        side = V();
        const lo = clamp(i - 2, run.start + 1, run.end - 2);
        const hi = clamp(i + 1, run.start + 1, run.end - 2);
        for (let k = lo; k <= hi; k++) {
          const a = rows[k - 1].point.clone().add(rows[k + 1].point).addScaledVector(rows[k].point, -2);
          const b = rows[k].point.clone().add(rows[k + 2].point).addScaledVector(rows[k + 1].point, -2);
          const axis = a.cross(b).normalize();
          if (axis.dot(V().subVectors(rows[k + 2].point, rows[k - 1].point)) < 0) axis.negate();
          side.add(axis);
        }
      } else if ((r.type === 'C' || side.lengthSq() === 0) && last) {
        side.copy(last);
      }
      validWidth(side, tangent);
      if (last && side.dot(last) < 0) side.negate();
      widths.push(side);
    }
    const sides = this.coarse ? 10 : 16;
    const steps = this.coarse ? 5 : 8;
    const count = (n - 1) * steps;
    const start = this.labels.length;
    const groupIds = rows.map(r => this.group([r.site]));
    const color = this.palette[rows[0].chainIndex % 2];
    const p = V(), tangent = V(), side = V(), normal = V(), vertex = V();
    for (let i = 0; i <= count; i++) {
      const t = i / steps;
      const lo = Math.floor(t), hi = Math.min(lo + 1, n - 1), f = t - lo;
      const nearest = Math.min(Math.floor(t + .5), n - 1);
      curve.getPoint(i / count, p);
      curve.getTangent(i / count, tangent);
      validWidth(side.lerpVectors(widths[lo], widths[hi], smoothstep(f, 0, 1)), tangent);
      normal.crossVectors(tangent, side).normalize();
      const [w, h, band] = cartoonSection(t, runs[nearest]);
      const shade = lerp(rows[lo].shade, rows[hi].shade, f) * lerp(.86, 1, band);
      for (let j = 0; j < sides; j++) {
        const angle = TAU * j / sides;
        const co = Math.cos(angle), si = Math.sin(angle);
        const x = Math.sign(co) * Math.pow(Math.abs(co), lerp(1, .60, band));
        const y = Math.sign(si) * Math.pow(Math.abs(si), lerp(1, .48, band));
        vertex.copy(p).addScaledVector(side, w * x).addScaledVector(normal, h * y);
        const bevel = 1 - .13 * band * Math.pow(Math.abs(co), 10);
        this.vertex(vertex, color, shade * bevel, groupIds[nearest]);
      }
      if (i) this.join(start + (i - 1) * sides, start + i * sides, sides);
    }
    this.cap(start, sides, true);
    this.cap(start + count * sides, sides, false);
  }

  sphere(center, radius, color, group) {
    const sides = this.coarse ? 8 : 12;
    const rings = this.coarse ? 5 : 8;
    const base = this.labels.length;
    const p = V();
    for (let j = 0; j <= rings; j++) {
      const phi = Math.PI * j / rings;
      for (let i = 0; i < sides; i++) {
        const theta = TAU * i / sides;
        p.set(Math.cos(theta) * Math.sin(phi), Math.cos(phi), Math.sin(theta) * Math.sin(phi))
          .multiplyScalar(radius).add(center);
        this.vertex(p, color, 1, group);
      }
      if (j) this.join(base + (j - 1) * sides, base + j * sides, sides);
    }
  }

  bond(a, b, radius, color, group) {
    const t = V().subVectors(b, a).normalize();
    const u = validWidth(V(0, 1, 0), t);
    const v = V().crossVectors(t, u);
    const sides = this.coarse ? 6 : 10;
    const base = this.labels.length;
    const p = V();
    for (const c of [a, b]) {
      for (let i = 0; i < sides; i++) {
        p.copy(c).addScaledVector(u, radius * Math.cos(TAU * i / sides))
          .addScaledVector(v, radius * Math.sin(TAU * i / sides));
        this.vertex(p, color, 1, group);
      }
    }
    this.join(base, base + sides, sides);
  }

  detail(d) {
    const metal = d.kind === 'zinc' || d.kind === 'calcium';
    const color = this.palette[0].clone().lerp(this.accent, metal ? .86 : .70);
    if (d.kind === 'disulfide') color.set('#deb771');
    const group = this.group(d.residues);
    const rod = d.kind === 'chromophore' ? .195 : d.kind === 'disulfide' ? .16 : .145;
    // Per-atom ownership keeps an individual insulin cysteine or GFP residue
    // selectable even though its covalent partner belongs to another site.
    const ids = d.atoms.map(([name], i) => {
      if (d.kind === 'chromophore') return this.group([Number(name.split('.')[0])]);
      if (d.kind === 'disulfide') {
        // SSBOND endpoints may be in the opposite order to canonical numbering.
        return this.group([d.atomSites[i]]);
      }
      return group;
    });
    d.points.forEach((p, i) => {
      this.sphere(p, metal ? .76 : rod * 1.20, color, ids[i]);
    });
    for (const [a, b] of d.bonds) {
      if (ids[a] === ids[b]) this.bond(d.points[a], d.points[b], rod, color, ids[a]);
      else {
        const middle = d.points[a].clone().lerp(d.points[b], .5);
        this.bond(d.points[a], middle, rod, color, ids[a]);
        this.bond(middle, d.points[b], rod, color, ids[b]);
      }
    }
  }

  finish() {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3));
    for (const name of ['focusFrom', 'focusTo']) {
      geometry.setAttribute(name, new THREE.BufferAttribute(new Uint8Array(this.labels.length * 4), 4, true)
        .setUsage(THREE.DynamicDrawUsage));
    }
    geometry.setIndex(this.indices);
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    return { geometry, faces: this.faces, labels: Uint16Array.from(this.labels), groups: [...this.groups.values()] };
  }
}

function buildSurface(model, palette, accent, coarse) {
  const surface = new Surface(palette, accent, coarse);
  for (const segment of model.segments) surface.ribbon(segment);
  for (const d of model.details) surface.detail(d);
  return surface.finish();
}

function webglScene(canvas, options, palette) {
  let context;
  try { context = canvas.getContext('webgl2', { alpha: true, antialias: true, premultipliedAlpha: true, powerPreference: 'low-power' }); }
  catch { return null; }
  if (!context) return null;
  let renderer;
  try { renderer = new THREE.WebGLRenderer({ canvas, context, alpha: true, antialias: true }); }
  catch { return null; }
  renderer.setClearColor(options.background ?? 0x000000, options.background == null ? 0 : 1);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.02;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  const scene = new THREE.Scene();
  const rig = new THREE.Group();
  const sky = new THREE.HemisphereLight(0xfff3e3, 0x81716a, 1.00);
  const key = new THREE.DirectionalLight(0xfff2df, 2.22);
  const fill = new THREE.DirectionalLight(0xc9dbe4, .66);
  const rim = new THREE.DirectionalLight(0xffe8c4, 1.40);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.bias = -.0003;
  key.shadow.normalBias = .075;
  rig.add(sky, key, fill, rim);
  scene.add(rig);
  const uniforms = {
    uAtmosphere: { value: new THREE.Color(palette.depth) },
    uFocusTime: { value: 1 }, uSelected: { value: 0 }, uBuried: { value: 1 },
    uDepthCenter: { value: 100 }, uRadius: { value: 30 }
  };

  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .38, metalness: .10 });
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = [
      'attribute vec4 focusFrom, focusTo;', 'uniform float uFocusTime;', 'varying vec4 vFocus;',
      shader.vertexShader.replace('#include <begin_vertex>',
        '#include <begin_vertex>\n vFocus = mix(focusFrom, focusTo, uFocusTime);')
    ].join('\n');
    shader.fragmentShader = [
      'varying vec4 vFocus;', 'uniform vec3 uAtmosphere;',
      'uniform float uDepthCenter, uRadius, uSelected;',
      shader.fragmentShader
        .replace('#include <color_fragment>', [
          '#include <color_fragment>',
          'diffuseColor.rgb = diffuseColor.rgb * (1.0 - .21 * uSelected) * (1.0 - vFocus.a) + vFocus.rgb;'
        ].join('\n'))
        .replace('#include <opaque_fragment>', [
          'float depthFade = smoothstep(-.62, .89, (vViewPosition.z - uDepthCenter) / uRadius);',
          'float rim = pow(1.0 - abs(dot(normal, normalize(vViewPosition))), 3.2);',
          'outgoingLight += vFocus.rgb * (.17 + .14 * rim);',
          'outgoingLight = mix(outgoingLight, uAtmosphere, depthFade * (.36 - .21 * vFocus.a));',
          '#include <opaque_fragment>'
        ].join('\n'))
    ].join('\n');
  };

  // A subdued, depth-tested second pass locates a buried selection through its
  // actual occluders. The rest of the fold stays solid, including crossing loops.
  const buried = new THREE.ShaderMaterial({
    uniforms, transparent: true, depthWrite: false, depthFunc: THREE.GreaterDepth,
    vertexShader: [
      'attribute vec4 focusFrom, focusTo;', 'uniform float uFocusTime;',
      'varying vec4 vFocus;', 'varying vec3 vNormal, vEye;',
      'void main() {',
      '  vFocus = mix(focusFrom, focusTo, uFocusTime);',
      '  vec4 mv = modelViewMatrix * vec4(position, 1.);',
      '  vNormal = normalMatrix * normal; vEye = -mv.xyz;',
      '  gl_Position = projectionMatrix * mv;', '}'
    ].join('\n'),
    fragmentShader: [
      'uniform float uBuried;', 'varying vec4 vFocus;', 'varying vec3 vNormal, vEye;',
      'void main() {', '  if (vFocus.a < .015) discard;',
      '  float edge = 1. - abs(dot(normalize(vNormal), normalize(vEye)));',
      '  gl_FragColor = vec4(vFocus.rgb / vFocus.a * (.82 + .35 * edge), (.54 + .19 * edge) * vFocus.a * uBuried);',
      '  #include <tonemapping_fragment>', '  #include <colorspace_fragment>', '}'
    ].join('\n')
  });
  let solid, overlay;

  return {
    resize(width, height, dpr) {
      renderer.setPixelRatio(dpr);
      renderer.setSize(width, height, false);
    },
    clear() {
      if (solid) scene.remove(solid, overlay);
      solid = overlay = null;
      renderer.clear();
    },
    attach(surface, model) {
      solid = new THREE.Mesh(surface.geometry, material);
      solid.castShadow = solid.receiveShadow = true;
      overlay = new THREE.Mesh(surface.geometry, buried);
      overlay.renderOrder = 2;
      scene.add(solid, overlay);
      const r = model.radius;
      key.position.set(-.60, .85, .84).normalize().multiplyScalar(r * 3.5);
      fill.position.set(.93, .04, .49).multiplyScalar(r * 3);
      rim.position.set(.52, .79, -.85).multiplyScalar(r * 3);
      const shadow = key.shadow.camera;
      Object.assign(shadow, { left: -r, right: r, top: r, bottom: -r, near: r, far: r * 5.5 });
      shadow.updateProjectionMatrix();
      uniforms.uRadius.value = r;
    },
    draw(camera, focusTime, selected, buriedStrength) {
      rig.quaternion.copy(camera.quaternion);
      uniforms.uFocusTime.value = focusTime;
      uniforms.uSelected.value = selected;
      uniforms.uBuried.value = buriedStrength;
      uniforms.uDepthCenter.value = -camera.matrixWorldInverse.elements[14];
      if (overlay) overlay.visible = selected > .001;
      renderer.render(scene, camera);
    },
    dispose() {
      material.dispose();
      buried.dispose();
      key.shadow.dispose();
      renderer.dispose();
    }
  };
}

const srgb = Float32Array.from({ length: 1025 }, (_, i) => {
  const v = i / 1024;
  return 255 * (v <= .0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - .055);
});

function channel(v) {
  return Math.round(srgb[clamp(Math.round(v * 1024), 0, 1024)]);
}

function softwareScene(canvas, options, palette) {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This canvas cannot provide a drawing context.');
  const vp = new THREE.Matrix4();
  const depth = new THREE.Color(palette.depth);
  const depthRGB = depth.toArray();
  const key = V(-.58, .78, .84).normalize();
  const rim = V(.80, .58, -.82).normalize();
  let surface, screen, polygons, radius, width, height;
  let pixelRatio = 1;
  function clear() {
    ctx.clearRect(0, 0, width, height);
    if (options.background != null) {
      ctx.fillStyle = options.background;
      ctx.fillRect(0, 0, width, height);
    }
  }
  return {
    resize(w, h, dpr) {
      width = w; height = h; pixelRatio = Math.min(1.5, dpr);
      canvas.width = Math.round(w * pixelRatio);
      canvas.height = Math.round(h * pixelRatio);
      ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    },
    clear,
    attach(data, model) {
      surface = data;
      radius = model.radius;
      screen = new Float32Array(data.labels.length * 3);
      const normals = data.geometry.attributes.normal;
      const colors = data.geometry.attributes.color;
      polygons = data.faces.map(face => {
        const [a, b, c, d] = face;
        const n = V().fromBufferAttribute(normals, a).add(V().fromBufferAttribute(normals, b))
          .add(V().fromBufferAttribute(normals, c)).add(V().fromBufferAttribute(normals, d)).normalize();
        const rgb = [0, 1, 2].map(k => (colors.array[a * 3 + k] + colors.array[c * 3 + k]) * .5);
        return { face, xyz: [a * 3, b * 3, c * 3, d * 3], n, rgb, z: 0, mask: 0, color: '', visible: false };
      });
    },
    draw(camera, focusTime, selected, buriedStrength) {
      clear();
      if (!surface) return;
      const view = camera.matrixWorldInverse.elements;
      const m = vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
      const vertices = surface.geometry.attributes.position.array;
      const before = surface.geometry.attributes.focusFrom.array;
      const after = surface.geometry.attributes.focusTo.array;
      for (let i = 0; i < vertices.length; i += 3) {
        const x = vertices[i], y = vertices[i + 1], z = vertices[i + 2];
        const w = m[3] * x + m[7] * y + m[11] * z + m[15];
        screen[i] = ((m[0] * x + m[4] * y + m[8] * z + m[12]) / w + 1) * width / 2;
        screen[i + 1] = (1 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w) * height / 2;
        screen[i + 2] = w;
      }
      for (const p of polygons) {
        const [a, b, c, d] = p.xyz;
        const area = (screen[b] - screen[a]) * (screen[c + 1] - screen[a + 1])
          - (screen[b + 1] - screen[a + 1]) * (screen[c] - screen[a]);
        p.visible = area < -.00001 && Math.min(screen[a + 2], screen[c + 2]) > camera.near;
        p.z = (screen[a + 2] + screen[b + 2] + screen[c + 2] + screen[d + 2]) * .25;
      }
      polygons.sort((a, b) => b.z - a.z);
      const keyWorld = key.clone().applyQuaternion(camera.quaternion);
      const rimWorld = rim.clone().applyQuaternion(camera.quaternion);
      function path(p) {
        const [a, b, c, d] = p.xyz;
        ctx.beginPath(); ctx.moveTo(screen[a], screen[a + 1]);
        ctx.lineTo(screen[b], screen[b + 1]); ctx.lineTo(screen[c], screen[c + 1]);
        ctx.lineTo(screen[d], screen[d + 1]); ctx.closePath();
      }
      ctx.lineJoin = 'round';
      ctx.lineWidth = .46;
      for (const p of polygons) {
        if (!p.visible) continue;
        const a = p.face[0] * 4, c = p.face[2] * 4;
        const weight = lerp(before[a+3] + before[c+3], after[a+3] + after[c+3], focusTime) / 510;
        p.mask = weight;
        const diffuse = Math.max(0, p.n.dot(keyWorld));
        const edge = Math.max(0, p.n.dot(rimWorld));
        const light = .33 + .65 * diffuse + .14 * edge + .19 * diffuse ** 8;
        const fade = smoothstep((p.z + view[14]) / radius, -.62, .89) * (.37 - .22 * weight);
        const context = 1 - .21 * selected;
        const rgb = p.rgb.map((base, i) => {
          const tint = weight ? lerp(before[a+i] + before[c+i], after[a+i] + after[c+i], focusTime) / 510 : 0;
          return channel(lerp((base * context * (1 - weight) + tint) * light + .16 * tint, depthRGB[i], fade));
        });
        p.color = 'rgb(' + rgb.join(',') + ')';
        ctx.fillStyle = ctx.strokeStyle = p.color;
        path(p); ctx.fill(); ctx.stroke();
      }
      if (selected > .001) {
        // An exposed face receives its own lit color again. Only an intervening
        // surface changes color where a selected face shows through it.
        for (const p of polygons) {
          if (!p.visible || p.mask < .01) continue;
          ctx.fillStyle = p.color;
          ctx.globalAlpha = .56 * p.mask * buriedStrength;
          path(p); ctx.fill();
        }
        ctx.globalAlpha = 1;
      }
    },
    dispose() { surface = screen = polygons = null; }
  };
}

function eyeDirection(pose) {
  const c = Math.cos(pose.pitch);
  return V(Math.sin(pose.yaw) * c, Math.sin(pose.pitch), Math.cos(pose.yaw) * c);
}

function angles(direction) {
  return { yaw: Math.atan2(direction.x, direction.z), pitch: clamp(Math.asin(direction.y), -1.48, 1.48) };
}

function framing(points, direction, viewport, fill, padding, pivot = null) {
  const right = V().crossVectors(Y, direction).normalize();
  const up = V().crossVectors(direction, right);
  const toView = p => V(p.dot(right), p.dot(up), p.dot(direction));
  const local = points.map(toView);
  const mid = pivot ? toView(pivot) : new THREE.Box3().setFromPoints(local).getCenter(V());
  const target = pivot?.clone() ?? V().addScaledVector(right, mid.x).addScaledVector(up, mid.y)
    .addScaledVector(direction, mid.z);
  const tan = Math.tan(THREE.MathUtils.degToRad(FOV * .5));
  const tanX = tan * viewport.width / viewport.canvasHeight * fill;
  const tanY = tan * viewport.height / viewport.canvasHeight * fill;
  let distance = 0;
  for (const p of local) {
    const x = (Math.abs(p.x - mid.x) + padding) / tanX;
    const y = (Math.abs(p.y - mid.y) + padding) / tanY;
    distance = Math.max(distance, p.z - mid.z + Math.max(x, y));
  }
  return { target, distance, ...angles(direction) };
}

function siteDirection(model, selected, sites, current, centers) {
  const samples = selected.filter((_, i) => i % Math.ceil(selected.length / 20) === 0);
  const candidates = [current, Z];
  const centroid = samples.reduce((v, p) => v.add(p), V()).divideScalar(samples.length);
  if (centroid.lengthSq() > 1) candidates.push(centroid.normalize());
  for (let i = 0; i < 58; i++) {
    const y = 1 - 2 * (i + .5) / 58;
    const angle = i * Math.PI * (3 - Math.sqrt(5));
    const r = Math.sqrt(1 - y * y);
    candidates.push(V(r * Math.cos(angle), y, r * Math.sin(angle)));
  }
  const chromophore = model.details.find(d => d.kind === 'chromophore' && d.residues.some(s => sites.has(s)));
  let ringNormal;
  if (chromophore) {
    const point = name => chromophore.points[chromophore.atoms.findIndex(a => a[0] === name)];
    const cg = point('66.CG');
    ringNormal = V().subVectors(point('66.CE1'), cg).cross(V().subVectors(point('66.CE2'), cg)).normalize();
    candidates.push(ringNormal, ringNormal.clone().negate());
  }
  const occluders = model.rows.filter(r => !sites.has(r.site));
  const broad = smoothstep(sites.size / model.rows.length, .12, .48);
  const pairs = [];
  for (let i = 1; i < centers.length; i++) {
    for (let j = 0; j < i; j++) pairs.push(V().subVectors(centers[i], centers[j]).normalize());
  }
  let best = current, bestScore = Infinity;
  for (const dir of candidates) {
    let blocked = 0;
    for (const p of samples) {
      let depth = 0;
      for (const other of occluders) {
        const dx = other.point.x - p.x, dy = other.point.y - p.y, dz = other.point.z - p.z;
        const along = dx * dir.x + dy * dir.y + dz * dir.z;
        if (along < 1.6) continue;
        const across = dx * dx + dy * dy + dz * dz - along * along;
        if (across < 9) depth += (1 - across / 9) * .96;
      }
      blocked += 1 - Math.exp(-depth);
    }
    const edgeOnRing = ringNormal ? .47 * (1 - Math.abs(ringNormal.dot(dir))) : 0;
    // Avoid looking along the line joining two measured ions. This keeps both
    // pairs of calcium pockets legible when the entire two-lobed fold is shown.
    let overlap = 0;
    for (const pair of pairs) overlap = Math.max(overlap, smoothstep(Math.abs(pair.dot(dir)), .65, .98));
    const score = blocked / samples.length + .17 * (1 - current.dot(dir)) + edgeOnRing
      + .65 * overlap + .22 * broad * (1 - Z.dot(dir));
    if (score < bestScore) { bestScore = score; best = dir; }
  }
  return eyeDirection(angles(best));
}

function copyPose(p) {
  return { ...p, target: p.target.clone() };
}

// Derivative of the in-flight ease, in world units, radians and log distance
// per second. Retarget from the pose and velocity that were actually drawn.
function poseVelocity(flight) {
  const velocity = { target: V(), yaw: 0, pitch: 0, zoom: 0 };
  if (!flight) return velocity;
  const { from, to, initial, age, duration } = flight;
  const t = age / duration;
  const rate = 30 * t * t * (1 - t) ** 2 / duration;
  const carry = (1 - t) ** 4 * (1 - 6 * t);
  velocity.target.subVectors(to.target, from.target).multiplyScalar(rate).addScaledVector(initial.target, carry);
  velocity.yaw = (to.yaw - from.yaw) * rate + initial.yaw * carry;
  velocity.pitch = (to.pitch - from.pitch) * rate + initial.pitch * carry;
  velocity.zoom = Math.log(to.distance / from.distance) * rate + initial.zoom * carry;
  return velocity;
}

function ease(t) {
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/**
 * Draw an experimentally measured protein on a CSS-sized canvas.
 * Optional settings, callbacks, framing coordinates and lifecycle are documented
 * in structures/README.md. No external fonts, textures or structures are fetched.
 */
export function createMoleculeView(canvas, options = {}) {
  const palette = { ...DEFAULT_PALETTE, ...options.palette };
  const originals = new Map(['tabindex', 'aria-label'].map(k => [k, canvas.getAttribute(k)]));
  const initialTouchAction = canvas.style.touchAction;
  canvas.style.touchAction = 'none';
  if (!canvas.hasAttribute('tabindex')) canvas.tabIndex = 0;
  const motionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  let motionSetting = options.reducedMotion;
  const reduce = () => motionSetting ?? motionQuery?.matches ?? false;

  const camera = new THREE.PerspectiveCamera(FOV, 1, .1, 2000);
  const gpu = options.renderer === 'canvas2d' ? null : webglScene(canvas, options, palette);
  let fallbackCanvas = null;
  function softwareTarget() {
    try {
      if (canvas.getContext('2d')) return canvas;
    } catch { /* A previously allocated GL surface may need a sibling. */ }
    fallbackCanvas = document.createElement('canvas');
    fallbackCanvas.setAttribute('aria-hidden', 'true');
    fallbackCanvas.style.cssText = 'position:absolute;pointer-events:none;margin:0;';
    canvas.insertAdjacentElement('afterend', fallbackCanvas);
    return fallbackCanvas;
  }
  let painter = gpu || softwareScene(softwareTarget(), options, palette);
  let mode = gpu ? 'webgl' : 'canvas2d';
  let disposed = false, serial = 0, abort = null;
  let model = null, surface = null, protein = null;
  const assets = new Map(BUNDLED);
  let pendingSpans = [], pendingHighlights = [], selected = new Set(), selectedPoints = [];
  let pendingMeasurement = null, measurementPoints = null;
  let anchorPoint = null, anchorKind = null;
  const screenPoint = V();
  let focusTime = 1, selectionBefore = 0, selectionAfter = 0;
  let coverageBefore = 0, coverageAfter = 0, groupMasks = null;
  let viewFrame = options.frame ?? null;
  let viewport = { left: 0, top: 0, width: 1, height: 1, canvasWidth: 1, canvasHeight: 1 };
  let dpr = 0;
  let pose = { target: V(), yaw: 0, pitch: 0, distance: 100 };
  let transition = null, projectionTransition = null, manual = false;
  let requestId = 0, lastTime = null, lastDraw = -Infinity, time = 0, idle = 0, quietUntil = 0;
  const pointers = new Map();
  const cleanup = [];
  const listen = (target, name, fn, flags) => {
    if (!target?.addEventListener) return;
    target.addEventListener(name, fn, flags);
    cleanup.push(() => target.removeEventListener(name, fn, flags));
  };

  function status(state, extra = {}) {
    options.onStatus?.({ state, mode, protein: protein?.id ?? null, ...extra });
  }

  function schedule() {
    if (!disposed && model && !requestId && !document.hidden) requestId = window.requestAnimationFrame(tick);
  }

  function home() {
    return framing(model.points, Z, viewport, .82, 1.95);
  }

  function framedSelection(direction) {
    const fill = lerp(.75, .82, smoothstep(selected.size / model.rows.length, .04, .45));
    const partial = framing(selectedPoints, direction, viewport, fill, 2.2, anchorPoint);
    // Retain neighboring ribbon as a scale reference around a single residue.
    partial.distance = Math.max(partial.distance, home().distance * .36, model.radius * 1.2);
    return partial;
  }

  function moveTo(next, animate = true) {
    // Shortest arc across the azimuth seam. Log distance gives a steady zoom.
    const delta = Math.atan2(Math.sin(next.yaw - pose.yaw), Math.cos(next.yaw - pose.yaw));
    next.yaw = pose.yaw + delta;
    if (!animate || reduce()) { pose = next; transition = null; }
    else transition = { from: copyPose(pose), to: next, initial: poseVelocity(transition),
      age: 0, duration: .87 + .16 * Math.abs(delta) };
    schedule();
  }

  function shiftProjection(x, y) {
    camera.projectionMatrix.elements[8] = x;
    camera.projectionMatrix.elements[9] = y;
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
  }

  function setViewport(refit = true) {
    const box = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(box.width));
    const h = Math.max(1, Math.round(box.height));
    // The ribbon is a full-window surface. Keep its backing buffer within
    // roughly two megapixels, independently of the display's device scale.
    const ratio = Math.min(window.devicePixelRatio || 1, options.maxPixelRatio ?? 1.5,
      Math.sqrt(2_073_600 / (w * h)));
    const desired = typeof viewFrame === 'function' ? viewFrame({ width: w, height: h }) : viewFrame;
    const left = clamp(desired?.left ?? 0, 0, w - 1);
    const top = clamp(desired?.top ?? 0, 0, h - 1);
    const width = clamp(desired?.width ?? w, 1, w - left);
    const height = clamp(desired?.height ?? h, 1, h - top);
    if (fallbackCanvas) {
      Object.assign(fallbackCanvas.style, {
        left: canvas.offsetLeft + 'px', top: canvas.offsetTop + 'px', width: w + 'px', height: h + 'px'
      });
    }
    const sizeChanged = w !== viewport.canvasWidth || h !== viewport.canvasHeight;
    const framingChanged = width !== viewport.width || height !== viewport.height ||
      left !== viewport.left || top !== viewport.top || sizeChanged;
    if (sizeChanged || ratio !== dpr) {
      painter.resize(w, h, ratio);
      dpr = ratio;
      schedule();
    }
    if (!framingChanged) return;
    const oldFit = model && manual ? framing(model.points, eyeDirection(pose), viewport, .82, 1.95).distance : null;
    viewport = { left, top, width, height, canvasWidth: w, canvasHeight: h };
    // Shift only the projection. The canvas and its pointer coordinates stay in
    // page space when an app reserves an asymmetric rectangle for the model.
    const toX = 1 - (2 * left + width) / w;
    const toY = (2 * top + height) / h - 1;
    if (!sizeChanged && model && refit && !reduce()) {
      projectionTransition = { x: camera.projectionMatrix.elements[8], y: camera.projectionMatrix.elements[9], toX, toY, age: 0 };
    } else {
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      projectionTransition = null;
      shiftProjection(toX, toY);
    }
    if (model && refit) {
      if (manual && oldFit) {
        const scale = framing(model.points, eyeDirection(pose), viewport, .82, 1.95).distance / oldFit;
        pose.distance *= scale;
        if (transition) {
          transition.from.distance *= scale;
          transition.to.distance *= scale;
        }
      } else {
        const next = selectedPoints.length ? framedSelection(eyeDirection(transition?.to ?? pose)) : home();
        moveTo(next, !sizeChanged);
      }
    }
    schedule();
  }

  function currentSelection() {
    return lerp(selectionBefore, selectionAfter, ease(focusTime));
  }

  function draw() {
    const selectedWeight = currentSelection();
    const still = reduce() ? 0 : idle;
    const drift = still * lerp(1, .26, selectedWeight);
    const sway = still * (1 - selectedWeight);
    const yaw = pose.yaw + .093 * Math.sin(time * .235) * drift;
    const pitch = clamp(pose.pitch + .049 * Math.sin(time * .31) * drift, -1.5, 1.5);
    const direction = eyeDirection({ yaw, pitch });
    const right = V().crossVectors(Y, direction).normalize();
    const up = V().crossVectors(direction, right);
    const target = pose.target.clone()
      .addScaledVector(up, .014 * model.radius * Math.sin(time * .50) * sway)
      .addScaledVector(right, .008 * model.radius * Math.sin(time * .33) * sway);
    camera.position.copy(target).addScaledVector(direction, pose.distance);
    camera.up.copy(Y);
    camera.lookAt(target);
    camera.rotateZ(.010 * Math.sin(time * .265) * drift);
    camera.updateMatrixWorld();
    const coverage = lerp(coverageBefore, coverageAfter, ease(focusTime));
    const buriedStrength = lerp(1, .24, smoothstep(coverage, .06, .42));
    painter.draw(camera, ease(focusTime), selectedWeight, buriedStrength);
    if (measurementPoints && options.onMeasurement) {
      const projected = measurementPoints.map(point => {
        screenPoint.copy(point).project(camera);
        return { x: (.5 + .5 * screenPoint.x) * viewport.canvasWidth,
          y: (.5 - .5 * screenPoint.y) * viewport.canvasHeight, depth: screenPoint.z };
      });
      const visible = focusTime > .72 && projected.every(p => p.depth > -1 && p.depth < 1 &&
        p.x > viewport.left && p.x < viewport.left + viewport.width &&
        p.y > viewport.top && p.y < viewport.top + viewport.height);
      options.onMeasurement(visible ? { points: projected, angstroms: pendingMeasurement.angstroms } : null);
    }
    if (anchorKind && options.onAnchor) {
      screenPoint.copy(anchorPoint).project(camera);
      const x = (.5 + .5 * screenPoint.x) * viewport.canvasWidth;
      const y = (.5 - .5 * screenPoint.y) * viewport.canvasHeight;
      options.onAnchor({
        x, y,
        visible: focusTime > .8 && screenPoint.z > -1 && screenPoint.z < 1 &&
          x > viewport.left + .03 * viewport.width && x < viewport.left + .97 * viewport.width &&
          y > viewport.top + .06 * viewport.height && y < viewport.top + .94 * viewport.height,
        kind: anchorKind
      });
    }
  }

  function tick(timestamp) {
    requestId = 0;
    if (disposed || !model || document.hidden) return;
    const movingCamera = transition || projectionTransition || pointers.size;
    const frameRate = mode === 'webgl' && movingCamera ? 60 : 24;
    if (!reduce() && timestamp - lastDraw < 1000 / frameRate - 0.5) {
      schedule();
      return;
    }
    const dt = lastTime == null ? 0 : Math.min(.12, Math.max(0, (timestamp - lastTime) / 1000));
    lastTime = timestamp;
    if (transition) {
      transition.age += dt;
      const t = reduce() ? 1 : Math.min(transition.age / transition.duration, 1);
      const f = ease(t), a = transition.from, b = transition.to, v = transition.initial;
      const carry = transition.age * (1 - t) ** 5;
      pose.target.lerpVectors(a.target, b.target, f).addScaledVector(v.target, carry);
      pose.yaw = lerp(a.yaw, b.yaw, f) + v.yaw * carry;
      pose.pitch = clamp(lerp(a.pitch, b.pitch, f) + v.pitch * carry, -1.48, 1.48);
      pose.distance = Math.exp(lerp(Math.log(a.distance), Math.log(b.distance), f) + v.zoom * carry);
      if (t === 1) transition = null;
    }
    if (projectionTransition) {
      const p = projectionTransition;
      p.age += dt;
      const t = reduce() ? 1 : Math.min(p.age / .73, 1);
      shiftProjection(lerp(p.x, p.toX, ease(t)), lerp(p.y, p.toY, ease(t)));
      if (t === 1) projectionTransition = null;
    }
    focusTime = reduce() ? 1 : Math.min(1, focusTime + dt / .56);
    if (!reduce()) {
      time += dt;
      idle = lerp(idle, pointers.size || timestamp < quietUntil ? 0 : 1, 1 - Math.exp(-dt * 3.2));
    }
    draw();
    lastDraw = timestamp;
    if (!reduce() || transition || focusTime < 1) schedule();
  }

  function writeMasks() {
    if (!groupMasks) return;
    const {focusFrom, focusTo} = surface.geometry.attributes;
    for (let i = 0; i < surface.labels.length; i++) {
      const group = 8 * surface.labels[i];
      for (let k = 0; k < 4; k++) {
        focusFrom.array[4*i+k] = Math.round(255 * groupMasks[group+k]);
        focusTo.array[4*i+k] = Math.round(255 * groupMasks[group+4+k]);
      }
    }
    focusFrom.needsUpdate = focusTo.needsUpdate = true;
  }

  function masks(sequenceOnly) {
    // Group IDs follow residue and detail order at either mesh resolution.
    groupMasks ??= new Float32Array(8 * surface.groups.length);
    const siteColors = new Map();
    for (const {start, end, hex} of pendingHighlights) {
      const color = new THREE.Color(hex);
      for (let n = start; n <= end; n++) if (selected.has(n)) siteColors.set(n, color);
    }
    const f = ease(focusTime);
    for (const g of surface.groups) {
      const j = g.id * 8;
      for (let k = 0; k < 4; k++) groupMasks[j+k] = sequenceOnly ? 0 : lerp(groupMasks[j+k], groupMasks[j+4+k], f);
      const colors = new Set(g.sites.map(s => siteColors.get(s)).filter(Boolean));
      // A shared ion keeps its material when ligands belong to different colors.
      const color = colors.size === 1 ? colors.values().next().value : null;
      groupMasks[j+4] = color?.r || 0;
      groupMasks[j+5] = color?.g || 0;
      groupMasks[j+6] = color?.b || 0;
      groupMasks[j+7] = color ? 1 : 0;
    }
    writeMasks();
    selectionBefore = currentSelection();
    selectionAfter = selected.size ? 1 : 0;
    coverageBefore = lerp(coverageBefore, coverageAfter, f);
    coverageAfter = selected.size / model.rows.length;
    focusTime = reduce() ? 1 : 0;
    if (sequenceOnly) lastDraw = -Infinity;
  }

  function focus(spans, measurement = null, keepCamera = false, highlights) {
    if (disposed) return;
    pendingSpans = orderedSpans(spans, protein?.sequence?.length ?? 0);
    pendingHighlights = highlights || assignHighlights(pendingSpans, pendingHighlights);
    pendingMeasurement = measurement?.kind === 'distance' ? measurement : null;
    measurementPoints = null;
    options.onMeasurement?.(null);
    if (!model) return;
    if (pendingMeasurement?.positions?.length === 2) {
      const points = pendingMeasurement.positions.map(n => model.bySite.get(n)?.point);
      if (points.every(Boolean)) measurementPoints = points;
    }
    releasePointers();
    selected = new Set();
    selectedPoints = [];
    let requestedCount = 0;
    for (const { start, end } of pendingSpans) {
      requestedCount += end - start + 1;
      for (let site = start; site <= end; site++) {
        const row = model.bySite.get(site);
        if (row) { selected.add(site); selectedPoints.push(row.point); }
      }
    }
    if (selected.size) {
      for (const d of model.details) {
        if (!d.residues.some(s => selected.has(s))) continue;
        d.points.forEach((p, i) => {
          let site = null;
          if (d.atomSites) site = d.atomSites[i];
          if (d.kind === 'chromophore') site = Number(d.atoms[i][0].split('.')[0]);
          if (site == null || selected.has(site)) selectedPoints.push(p);
        });
      }
    }
    anchorPoint = null; anchorKind = null;
    const centers = model.details.filter(d => ['zinc', 'calcium', 'chromophore'].includes(d.kind) &&
      d.residues.every(n => selected.has(n))).map(d => ({
      kind: d.kind, point: d.points.reduce((v, p) => v.add(p), V()).divideScalar(d.points.length)
    }));
    if (centers.length === 1 && selected.size <= 12) {
      const center = centers[0];
      anchorPoint = center.point;
      anchorKind = center.kind;
    } else if (selected.size === 1) {
      const site = selected.values().next().value;
      anchorPoint = model.bySite.get(site).point;
      // The host labels a residue with the first requested sequence position.
      if (site === pendingSpans[0].start) anchorKind = 'residue';
    }
    options.onAnchor?.(null);
    masks(requestedCount > 0 && !selected.size);
    if (!keepCamera) {
      const direction = selected.size ? siteDirection(model, selectedPoints, selected, eyeDirection(pose),
        centers.map(c => c.point)) : Z;
      manual = false;
      moveTo(selected.size ? framedSelection(direction) : home());
    } else schedule();
    options.onFocus?.({ spans: pendingSpans.map(s => ({ ...s })), requestedCount,
      observedCount: selected.size, observedSpans: orderedSpans([...selected].map(i => ({ start: i, end: i })), protein.sequence.length) });
  }

  function reset() {
    focus([]);
  }

  function releasePointers() {
    for (const id of pointers.keys()) {
      if (canvas.hasPointerCapture?.(id)) canvas.releasePointerCapture(id);
    }
    pointers.clear();
  }

  function clearModel() {
    painter.clear();
    surface?.geometry.dispose();
    surface = model = null;
    anchorPoint = anchorKind = null; options.onAnchor?.(null);
    measurementPoints = pendingMeasurement = null; options.onMeasurement?.(null);
    transition = null;
    if (projectionTransition) {
      shiftProjection(projectionTransition.toX, projectionTransition.toY);
      projectionTransition = null;
    }
    selected = new Set(); selectedPoints = [];
    focusTime = 1; selectionBefore = selectionAfter = 0;
    coverageBefore = coverageAfter = 0; groupMasks = null;
    releasePointers();
  }

  async function load(next) {
    if (disposed) return;
    const request = ++serial;
    abort?.abort();
    abort = new AbortController();
    clearModel();
    protein = next; pendingSpans = []; pendingHighlights = [];
    status('loading');
    try {
      let asset = assets.get(next.structureUrl);
      if (asset) {
        // Preserve asynchronous load ordering for immediately available assets.
        await Promise.resolve();
      } else {
        const response = await fetch(next.structureUrl, { signal: abort.signal });
        if (!response.ok) throw new Error('Could not load ' + next.pdb + ' (' + response.status + ').');
        asset = await response.json();
      }
      if (request !== serial || disposed) return;
      if (asset.version !== 1 || asset.accession !== next.id || asset.pdb !== next.pdb) {
        throw new Error('Structure metadata does not match ' + next.id + '.');
      }
      assets.set(next.structureUrl, asset);
      model = shapeStructure(asset);
      surface = buildSurface(model, palette, next.color, mode === 'canvas2d');
      painter.attach(surface, model, next.color);
      setViewport(false);
      pose = home();
      manual = false; lastTime = null; lastDraw = -Infinity; time = idle = 0;
      canvas.setAttribute('aria-label', next.name + ', structure ' + next.pdb + '. Drag or use arrow keys to rotate. Scroll or use plus and minus to zoom. Home resets the view.');
      if (pendingSpans.length) focus(pendingSpans, pendingMeasurement, false, pendingHighlights);
      draw();
      status('ready', { observedCount: model.rows.length });
      schedule();
    } catch (error) {
      if (disposed || request !== serial || error.name === 'AbortError') return;
      clearModel();
      status('error', { message: error.message });
      throw error;
    }
  }

  function manualInput() {
    manual = true;
    quietUntil = performance.now() + 1700;
    schedule();
  }

  function zoom(factor) {
    if (!model || !Number.isFinite(factor) || factor <= 0) return;
    manualInput();
    pose.distance = clamp(pose.distance / factor, model.radius * .64, home().distance * 4);
    options.onManualView?.(factor > 1 ? 'zoomed in' : 'zoomed out');
    if (transition) {
      transition.from.distance = transition.to.distance = pose.distance;
      transition.initial.zoom = 0;
    }
  }

  function orbit(dx, dy) {
    if (!model) return;
    manualInput();
    pose.yaw -= TAU * dx / Math.max(240, viewport.width);
    pose.pitch = clamp(pose.pitch + Math.PI * dy / Math.max(220, viewport.height), -1.48, 1.48);
    if (dx || dy) options.onManualView?.('rotated the structure');
    // Orbit takes over the angles while the selected site finishes centering.
    if (transition) {
      transition.from.yaw = transition.to.yaw = pose.yaw;
      transition.from.pitch = transition.to.pitch = pose.pitch;
      transition.initial.yaw = transition.initial.pitch = 0;
    }
  }

  function separation() {
    const [a, b] = pointers.values();
    return b ? Math.hypot(b.x - a.x, b.y - a.y) : 0;
  }

  listen(canvas, 'pointerdown', e => {
    if (!model || e.defaultPrevented || e.button !== 0 || pointers.size >= 2) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    canvas.setPointerCapture?.(e.pointerId);
    schedule();
  });
  listen(canvas, 'pointermove', e => {
    const last = pointers.get(e.pointerId);
    if (!last) return;
    const before = separation(), dx = e.clientX - last.x, dy = e.clientY - last.y;
    last.x = e.clientX; last.y = e.clientY;
    if (!dx && !dy) return;
    if (pointers.size === 1) orbit(dx, dy);
    else if (before > 2 && separation() > 2) zoom(separation() / before);
  });
  const release = e => {
    if (pointers.delete(e.pointerId)) quietUntil = performance.now() + 1700;
  };
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) listen(canvas, name, release);
  listen(canvas, 'wheel', e => {
    if (!model || e.defaultPrevented) return;
    e.preventDefault();
    if (pointers.size > 1) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? viewport.height : 1;
    zoom(Math.exp(-clamp(e.deltaY * unit, -400, 400) * .00145));
  }, { passive: false });
  listen(canvas, 'keydown', e => {
    if (!model || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const actions = { ArrowLeft: () => orbit(-20, 0), ArrowRight: () => orbit(20, 0),
      ArrowUp: () => orbit(0, -16), ArrowDown: () => orbit(0, 16),
      '+': () => zoom(1.16), '=': () => zoom(1.16), '-': () => zoom(1 / 1.16), Home: reset };
    if (Object.hasOwn(actions, e.key)) {
      e.preventDefault();
      if (e.repeat && e.key === 'Home') return;
      releasePointers();
      actions[e.key]();
    }
  });
  function motionChanged() {
    if (reduce()) {
      if (transition) { pose = transition.to; transition = null; }
      if (projectionTransition) {
        shiftProjection(projectionTransition.toX, projectionTransition.toY);
        projectionTransition = null;
      }
      focusTime = 1; idle = 0;
    }
    lastTime = null;
    schedule();
  }
  listen(motionQuery, 'change', motionChanged);
  listen(window, 'resize', () => setViewport());
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => setViewport());
  observer?.observe(canvas);
  listen(document, 'visibilitychange', () => {
    lastTime = null;
    if (document.hidden) { releasePointers(); window.cancelAnimationFrame(requestId); requestId = 0; }
    else schedule();
  });

  function replacePainter(next, nextMode) {
    painter = next; mode = nextMode; dpr = 0;
    setViewport(false);
    if (model) {
      surface.geometry.dispose();
      surface = buildSurface(model, palette, protein.color, mode === 'canvas2d');
      painter.attach(surface, model, protein.color);
      writeMasks();
      draw(); schedule();
      status('ready', { observedCount: model.rows.length });
    }
  }
  if (gpu) {
    listen(canvas, 'webglcontextlost', e => {
      e.preventDefault();
      if (mode === 'webgl') {
        gpu.clear();
        replacePainter(softwareScene(softwareTarget(), options, palette), 'canvas2d');
      }
    });
    listen(canvas, 'webglcontextrestored', () => {
      if (mode === 'canvas2d') {
        painter.dispose();
        fallbackCanvas?.remove(); fallbackCanvas = null;
        replacePainter(gpu, 'webgl');
      }
    });
  }
  setViewport(false);

  function dispose() {
    if (disposed) return;
    disposed = true; serial++;
    abort?.abort();
    window.cancelAnimationFrame(requestId);
    observer?.disconnect();
    for (const remove of cleanup) remove();
    clearModel();
    painter.dispose();
    if (gpu && gpu !== painter) gpu.dispose();
    fallbackCanvas?.remove();
    canvas.style.touchAction = initialTouchAction;
    for (const [key, value] of originals) {
      if (value == null) canvas.removeAttribute(key); else canvas.setAttribute(key, value);
    }
    assets.clear();
  }
  return { load, focus, reset, dispose, zoom,
    setReducedMotion(value) { motionSetting = value; motionChanged(); },
    setFrame(rect) { viewFrame = rect; setViewport(); },
    get mode() { return mode; }
  };
}
