// Detail network around a position: 3x3 tiles of pipes (tubes with flow dashes), manholes
// (ground ring + shaft down to the invert), glass ground with grids, selection marker, picking.

import * as THREE from 'three';
import { shared, FOG_GLSL, TYPES, COLORS, pick, designAlpha } from './scene.js';

const A_GLASS = designAlpha(0.07, COLORS.glass);
const A_RING = designAlpha(0.92, COLORS.ring);
const A_SHAFT = designAlpha(0.6, COLORS.shaft);

export const PIPE_R = 0.30;
const GROUND_CELL = 25;

// ------------------------------------------------------------------ shaders
const REVEAL_GLSL = /* glsl */`
uniform vec4 uReveal;
uniform vec3 uFocus;
uniform float uAreaR;
float revealAmount(vec2 xz) {
  float r = length(xz - uReveal.xy);
  return 1.0 - smoothstep(uReveal.z - uReveal.w, uReveal.z, r);
}
float revealFront(vec2 xz) {
  float r = length(xz - uReveal.xy);
  return smoothstep(uReveal.z - uReveal.w * 1.6, uReveal.z - uReveal.w * 0.2, r);
}
float areaFade(vec2 xz) {
  float r = length(xz - uFocus.xz);
  return 1.0 - smoothstep(uAreaR * 0.9, uAreaR * 1.0, r);
}
`;

const TUBE_VERT = /* glsl */`
attribute float aAlong;
attribute float aType;
uniform float uRadius;
varying float vAlong;
varying float vType;
varying vec3 vN;
varying vec3 vV;
varying vec3 vW;
varying float vDepth;
void main() {
  vec3 p = position + normal * uRadius;
  vec4 wp = modelMatrix * vec4(p, 1.0);
  vN = normalize(mat3(modelMatrix) * normal);
  vV = cameraPosition - wp.xyz;
  vW = wp.xyz;
  vec4 mv = viewMatrix * wp;
  vDepth = -mv.z;
  vAlong = aAlong;
  vType = aType;
  gl_Position = projectionMatrix * mv;
}`;

const TUBE_FRAG = /* glsl */`
${FOG_GLSL}
${REVEAL_GLSL}
uniform vec3 uTypeColors[3];
uniform vec3 uTypeMask;
uniform float uTime;
uniform float uSpeed;
uniform float uPeriod;
uniform float uDash;
uniform float uDashAmp;
uniform float uOpacity;
uniform float uBoost;
uniform float uUseReveal;
varying float vAlong;
varying float vType;
varying vec3 vN;
varying vec3 vV;
varying vec3 vW;
varying float vDepth;
void main() {
  int t = int(vType + 0.5);
  vec3 base = t == 0 ? uTypeColors[0] : (t == 1 ? uTypeColors[1] : uTypeColors[2]);
  float mask = t == 0 ? uTypeMask.x : (t == 1 ? uTypeMask.y : uTypeMask.z);
  float rev = mix(1.0, revealAmount(vW.xz), uUseReveal);
  float a = uOpacity * mask * rev * areaFade(vW.xz);
  if (a < 0.003) discard;
  float ndv = abs(dot(normalize(vN), normalize(vV)));
  float shade = 0.3 + 0.7 * pow(ndv, 1.1);
  float rim = pow(1.0 - ndv, 4.0) * 0.08;
  // Flow: comet shaped dashes moving downstream (aAlong grows from upstream to downstream).
  float ph = fract((vAlong - uTime * uSpeed) / uPeriod);
  float dash = smoothstep(0.0, uDash, ph) * (1.0 - smoothstep(uDash, uDash + 0.025, ph));
  dash *= dash;
  vec3 col = base * shade * uBoost + vec3(rim);
  col += (base * 0.75 + vec3(0.22)) * dash * uDashAmp * 0.8 * smoothstep(2.0, 16.0, vDepth);
  col += base * revealFront(vW.xz) * 0.9 * uUseReveal;
  col = mix(col, uFogColor, fogAmount(vDepth));
  gl_FragColor = vec4(col, a);
  #include <colorspace_fragment>
}`;

const RING_VERT = /* glsl */`
attribute vec3 aCenter;
uniform float uScale;
varying vec3 vW;
varying float vDepth;
void main() {
  vec3 p = aCenter + position * uScale + vec3(0.0, 0.04, 0.0);
  vec4 wp = modelMatrix * vec4(p, 1.0);
  vW = wp.xyz;
  vec4 mv = viewMatrix * wp;
  vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;

const FLAT_FRAG = /* glsl */`
${FOG_GLSL}
${REVEAL_GLSL}
uniform vec3 uColor;
uniform float uOpacity;
uniform float uUseReveal;
varying vec3 vW;
varying float vDepth;
void main() {
  float a = uOpacity * mix(1.0, revealAmount(vW.xz), uUseReveal) * areaFade(vW.xz) * (1.0 - fogAmount(vDepth));
  if (a < 0.003) discard;
  gl_FragColor = vec4(uColor, a);
  #include <colorspace_fragment>
}`;

const SHAFT_VERT = /* glsl */`
attribute float aT;
varying vec3 vW;
varying float vDepth;
varying float vT;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vW = wp.xyz;
  vT = aT;
  vec4 mv = viewMatrix * wp;
  vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;

const SHAFT_FRAG = /* glsl */`
${FOG_GLSL}
${REVEAL_GLSL}
uniform vec3 uColor;
uniform float uOpacity;
varying vec3 vW;
varying float vDepth;
varying float vT;
void main() {
  float a = uOpacity * (1.0 - 0.35 * vT) * revealAmount(vW.xz) * areaFade(vW.xz) * (1.0 - fogAmount(vDepth));
  if (a < 0.003) discard;
  gl_FragColor = vec4(uColor, a);
  #include <colorspace_fragment>
}`;

const GROUND_VERT = /* glsl */`
varying vec3 vW;
varying float vDepth;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vW = wp.xyz;
  vec4 mv = viewMatrix * wp;
  vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;

const GROUND_FRAG = /* glsl */`
${FOG_GLSL}
${REVEAL_GLSL}
uniform vec3 uGlass;
uniform vec3 uGrid10;
uniform vec3 uGrid100;
uniform float uOpacity;
uniform float uGridGain;
uniform float uGlassAlpha;
uniform float uUseReveal;
varying vec3 vW;
varying float vDepth;
float gridLine(vec2 p, float spacing, float halfWidth) {
  vec2 c = p / spacing;
  vec2 fw = max(fwidth(c), vec2(1e-5));
  vec2 g = abs(fract(c - 0.5) - 0.5) / fw;
  float l = min(g.x, g.y);
  float line = 1.0 - smoothstep(halfWidth - 0.5, halfWidth + 0.5, l);
  float dens = max(fw.x, fw.y);
  return line * (1.0 - smoothstep(0.025, 0.065, dens));
}
void main() {
  float r = length(vW.xz - uFocus.xz);
  float edge = 1.0 - smoothstep(uAreaR * 0.5, uAreaR * 0.98, r);
  float g10 = gridLine(vW.xz, 10.0, 0.4) * uGridGain;
  float g100 = gridLine(vW.xz, 100.0, 0.75) * uGridGain;
  vec4 col = vec4(uGlass, uGlassAlpha);
  col = mix(col, vec4(uGrid10, 0.85), clamp(g10, 0.0, 1.0));
  col = mix(col, vec4(uGrid100, 1.0), clamp(g100, 0.0, 1.0));
  col.a *= edge * uOpacity * (1.0 - fogAmount(vDepth)) * mix(1.0, revealAmount(vW.xz), uUseReveal);
  if (col.a < 0.002) discard;
  gl_FragColor = col;
  #include <colorspace_fragment>
}`;

const PULSE_FRAG = /* glsl */`
${FOG_GLSL}
uniform vec3 uColor;
uniform float uOpacity;
uniform float uTime;
varying vec3 vW;
varying float vDepth;
varying vec2 vUv;
void main() {
  // vUv.x = radius in units of the ring (0 center, 1 outer).
  float r = vUv.x;
  float a = 0.0;
  for (int k = 0; k < 2; k++) {
    float ph = fract(uTime / 2.4 + float(k) * 0.5);
    float rr = 0.18 + ph * 0.82;
    float w = 0.035 + 0.02 * ph;
    a += (1.0 - smoothstep(0.0, w, abs(r - rr))) * pow(1.0 - ph, 1.6) * 0.85;
  }
  a *= uOpacity * (1.0 - fogAmount(vDepth));
  if (a < 0.003) discard;
  gl_FragColor = vec4(uColor, a);
  #include <colorspace_fragment>
}`;

const PULSE_VERT = /* glsl */`
uniform float uScale;
varying vec3 vW;
varying float vDepth;
varying vec2 vUv;
void main() {
  vUv = vec2(length(position.xz), 0.0);
  vec4 wp = modelMatrix * vec4(position * uScale, 1.0);
  vW = wp.xyz;
  vec4 mv = viewMatrix * wp;
  vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;

function sharedUniforms() {
  return pick(shared, ['uFogColor', 'uFogNear', 'uFogFar', 'uReveal', 'uFocus', 'uAreaR']);
}

// ------------------------------------------------------------------ geometry builders
function buildTubes(pipes, radial) {
  let nv = 0;
  let ni = 0;
  for (const p of pipes) {
    if (p.pts.length < 2) continue;
    nv += p.pts.length * radial;
    ni += (p.pts.length - 1) * radial * 6;
  }
  const pos = new Float32Array(nv * 3);
  const nrm = new Float32Array(nv * 3);
  const along = new Float32Array(nv);
  const type = new Float32Array(nv);
  const index = new Uint32Array(ni);
  const P = new THREE.Vector3();
  const T = new THREE.Vector3();
  const S = new THREE.Vector3();
  const U = new THREE.Vector3();
  const UP = new THREE.Vector3(0, 1, 0);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  let v = 0;
  let ii = 0;
  for (const p of pipes) {
    const n = p.pts.length;
    if (n < 2) continue;
    const ti = TYPES.indexOf(p.t);
    const pts = p.pts.map((q) => new THREE.Vector3(q[0], q[3] + PIPE_R, q[1]));
    let s = 0;
    const v0 = v;
    for (let k = 0; k < n; k++) {
      if (k > 0) s += pts[k].distanceTo(pts[k - 1]);
      a.copy(pts[Math.max(0, k - 1)]);
      b.copy(pts[Math.min(n - 1, k + 1)]);
      T.subVectors(b, a);
      if (T.lengthSq() < 1e-10) T.set(1, 0, 0);
      T.normalize();
      S.crossVectors(T, UP);
      if (S.lengthSq() < 1e-8) S.set(1, 0, 0);
      S.normalize();
      U.crossVectors(S, T).normalize();
      P.copy(pts[k]);
      for (let r = 0; r < radial; r++) {
        const ang = (r / radial) * Math.PI * 2;
        const c = Math.cos(ang);
        const sn = Math.sin(ang);
        const nx = U.x * c + S.x * sn;
        const ny = U.y * c + S.y * sn;
        const nz = U.z * c + S.z * sn;
        pos[v * 3] = P.x; pos[v * 3 + 1] = P.y; pos[v * 3 + 2] = P.z;
        nrm[v * 3] = nx; nrm[v * 3 + 1] = ny; nrm[v * 3 + 2] = nz;
        along[v] = s;
        type[v] = ti;
        v++;
      }
    }
    for (let k = 0; k < n - 1; k++) {
      for (let r = 0; r < radial; r++) {
        const r2 = (r + 1) % radial;
        const i0 = v0 + k * radial + r;
        const i1 = v0 + (k + 1) * radial + r;
        const i2 = v0 + (k + 1) * radial + r2;
        const i3 = v0 + k * radial + r2;
        index[ii++] = i0; index[ii++] = i1; index[ii++] = i2;
        index[ii++] = i0; index[ii++] = i2; index[ii++] = i3;
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  geo.setAttribute('aAlong', new THREE.BufferAttribute(along, 1));
  geo.setAttribute('aType', new THREE.BufferAttribute(type, 1));
  geo.setIndex(new THREE.BufferAttribute(index, 1));
  return geo;
}

export function makeTubeMaterial({ boost = 1, useReveal = 1 } = {}) {
  return new THREE.ShaderMaterial({
    vertexShader: TUBE_VERT,
    fragmentShader: TUBE_FRAG,
    uniforms: {
      ...sharedUniforms(),
      ...pick(shared, ['uTime', 'uTypeColors', 'uTypeMask']),
      uRadius: { value: PIPE_R },
      uSpeed: { value: 1.5 },
      uPeriod: { value: 9.0 },
      uDash: { value: 0.22 },
      uDashAmp: { value: 1 },
      uOpacity: { value: 1 },
      uBoost: { value: boost },
      uUseReveal: { value: useReveal },
    },
    transparent: true,
    depthWrite: true,
  });
}

// ------------------------------------------------------------------ network
export class Network {
  constructor(viewer, base, meta, { lite = false } = {}) {
    this.viewer = viewer;
    this.base = base;
    this.meta = meta;
    this.tileSize = meta.tile_size || 500;
    this.radial = lite ? 6 : 10;
    this.index = null;
    this.cache = new Map();     // key -> tile data
    this.meshes = new Map();    // key -> tube mesh
    this.center = null;         // [ci, cj] of the loaded block
    this.manholes = [];
    this.group = new THREE.Group();
    viewer.groups.detail.add(this.group);

    this.tubeMat = makeTubeMaterial();
    this.ringMat = new THREE.ShaderMaterial({
      vertexShader: RING_VERT,
      fragmentShader: FLAT_FRAG,
      uniforms: {
        ...sharedUniforms(),
        uScale: { value: 1 },
        uColor: { value: new THREE.Color(COLORS.ring) },
        uOpacity: { value: A_RING },
        uUseReveal: { value: 1 },
      },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.shaftMat = new THREE.ShaderMaterial({
      vertexShader: SHAFT_VERT,
      fragmentShader: SHAFT_FRAG,
      uniforms: {
        ...sharedUniforms(),
        uColor: { value: new THREE.Color(COLORS.shaft) },
        uOpacity: { value: A_SHAFT },
      },
      transparent: true,
      depthWrite: false,
    });
    this.groundMat = new THREE.ShaderMaterial({
      vertexShader: GROUND_VERT,
      fragmentShader: GROUND_FRAG,
      uniforms: {
        ...sharedUniforms(),
        uGlass: { value: new THREE.Color(COLORS.glass) },
        uGrid10: { value: new THREE.Color(COLORS.grid10) },
        uGrid100: { value: new THREE.Color(COLORS.grid100) },
        uOpacity: { value: 1 },
        uGridGain: { value: 1 },
        uGlassAlpha: { value: A_GLASS },
        uUseReveal: { value: 1 },
      },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.rings = null;
    this.shafts = null;
    this.ground = null;
    this.height = null; // heightfield {x0, z0, n, cell, h: Float32Array}

    viewer.onBeforeRender.push(() => this.updateScale());
  }

  async init() {
    const res = await fetch(`${this.base}/tiles/index.json`);
    if (!res.ok) throw new Error(`tiles/index.json: HTTP ${res.status}`);
    this.index = await res.json();
    this.keys = new Set(this.index.keys);
  }

  tileOf(x, z) {
    return [Math.floor(x / this.tileSize), Math.floor(z / this.tileSize)];
  }

  blockKeys(x, z) {
    const [ci, cj] = this.tileOf(x, z);
    const out = [];
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) out.push(`${ci + di}_${cj + dj}`);
    return out;
  }

  hasDataNear(x, z) {
    return this.blockKeys(x, z).some((k) => this.keys.has(k));
  }

  async fetchTile(key) {
    if (this.cache.has(key)) return this.cache.get(key);
    const p = fetch(`${this.base}/tiles/${key}.json`).then((r) => {
      if (!r.ok) throw new Error(`tile ${key}: HTTP ${r.status}`);
      return r.json();
    }).then((t) => this.prepareTile(key, t));
    this.cache.set(key, p);
    try {
      return await p;
    } catch (e) {
      this.cache.delete(key);
      throw e;
    }
  }

  prepareTile(key, t) {
    // Majority type and connected pipes per node.
    const counts = t.nodes.map(() => [0, 0, 0]);
    const nodePipes = t.nodes.map(() => []);
    t.pipes.forEach((p, k) => {
      const ti = TYPES.indexOf(p.t);
      if (ti >= 0) { counts[p.a][ti]++; counts[p.b][ti]++; }
      nodePipes[p.a].push(k);
      nodePipes[p.b].push(k);
    });
    t.key = key;
    t.nodeType = counts.map((c) => {
      let best = 0;
      for (let k = 1; k < 3; k++) if (c[k] > c[best]) best = k;
      return TYPES[best];
    });
    t.nodePipes = nodePipes;
    return t;
  }

  /** Load the 3x3 tiles around (x, z), build meshes, ground and manholes. */
  async loadAround(x, z) {
    const [ci, cj] = this.tileOf(x, z);
    const keys = this.blockKeys(x, z).filter((k) => this.keys.has(k));
    const tiles = (await Promise.all(keys.map((k) => this.fetchTile(k).catch(() => null)))).filter(Boolean);
    this.center = [ci, cj];
    const want = new Set(keys);
    for (const [k, m] of this.meshes) {
      if (!want.has(k)) {
        this.group.remove(m);
        m.geometry.dispose();
        this.meshes.delete(k);
      }
    }
    for (const t of tiles) {
      if (this.meshes.has(t.key)) continue;
      const mesh = new THREE.Mesh(buildTubes(t.pipes, this.radial), this.tubeMat);
      mesh.frustumCulled = false;
      mesh.renderOrder = 2;
      this.group.add(mesh);
      this.meshes.set(t.key, mesh);
    }
    this.tiles = tiles;
    const T = this.tileSize;
    shared.uFocus.value.set((ci + 0.5) * T, 0, (cj + 0.5) * T);
    shared.uAreaR.value = T * 1.46;
    this.buildManholes(tiles);
    this.buildGround(ci, cj, tiles);
    return tiles.length;
  }

  buildManholes(tiles) {
    const seen = new Map();
    const list = [];
    for (const t of tiles) {
      t.nodes.forEach((n, idx) => {
        const k = `${Math.round(n[0] * 2)}_${Math.round(n[1] * 2)}`;
        if (seen.has(k)) return;
        seen.set(k, list.length);
        list.push({ x: n[0], z: n[1], g: n[2], inv: n[3], deg: n[4], flags: n[5], tile: t, idx });
      });
    }
    this.manholes = list;
    this.manholeIndex = seen;
    const n = list.length;
    if (this.rings) { this.group.remove(this.rings); this.rings.geometry.dispose(); }
    if (this.shafts) { this.group.remove(this.shafts); this.shafts.geometry.dispose(); }
    const ringBase = new THREE.RingGeometry(0.25, 0.36, 40, 1);
    ringBase.rotateX(-Math.PI / 2);
    const rg = new THREE.InstancedBufferGeometry();
    rg.index = ringBase.index;
    rg.setAttribute('position', ringBase.attributes.position);
    const centers = new Float32Array(n * 3);
    const sp = new Float32Array(n * 6);
    const st = new Float32Array(n * 2);
    list.forEach((m, k) => {
      centers.set([m.x, m.g, m.z], k * 3);
      sp.set([m.x, m.g, m.z, m.x, m.inv, m.z], k * 6);
      st[k * 2] = 0; st[k * 2 + 1] = 1;
    });
    rg.setAttribute('aCenter', new THREE.InstancedBufferAttribute(centers, 3));
    rg.instanceCount = n;
    this.rings = new THREE.Mesh(rg, this.ringMat);
    this.rings.frustumCulled = false;
    this.rings.renderOrder = 4;
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(sp, 3));
    sg.setAttribute('aT', new THREE.BufferAttribute(st, 1));
    this.shafts = new THREE.LineSegments(sg, this.shaftMat);
    this.shafts.frustumCulled = false;
    this.shafts.renderOrder = 3;
    this.group.add(this.rings, this.shafts);
  }

  buildGround(ci, cj, tiles) {
    const T = this.tileSize;
    const cell = GROUND_CELL;
    const x0 = (ci - 1) * T;
    const z0 = (cj - 1) * T;
    const n = Math.round((3 * T) / cell) + 1;
    const sum = new Float64Array(n * n);
    const cnt = new Float64Array(n * n);
    const add = (x, z, g) => {
      const c = Math.round((x - x0) / cell);
      const r = Math.round((z - z0) / cell);
      if (c < 0 || r < 0 || c >= n || r >= n || !Number.isFinite(g)) return;
      sum[r * n + c] += g;
      cnt[r * n + c] += 1;
    };
    let gsum = 0;
    let gcnt = 0;
    for (const t of tiles) {
      for (const nd of t.nodes) { add(nd[0], nd[1], nd[2]); gsum += nd[2]; gcnt++; }
      for (const p of t.pipes) for (const q of p.pts) add(q[0], q[1], q[2]);
    }
    const mean = gcnt ? gsum / gcnt : 20;
    const h = new Float32Array(n * n);
    const known = new Uint8Array(n * n);
    for (let k = 0; k < n * n; k++) {
      if (cnt[k] > 0) { h[k] = sum[k] / cnt[k]; known[k] = 1; } else h[k] = mean;
    }
    // Fill unknown cells by diffusion, then smooth lightly.
    const tmp = new Float32Array(n * n);
    const relax = (iters, all) => {
      for (let it = 0; it < iters; it++) {
        for (let r = 0; r < n; r++) {
          for (let c = 0; c < n; c++) {
            const k = r * n + c;
            if (!all && known[k]) { tmp[k] = h[k]; continue; }
            let s = 0; let m = 0;
            if (c > 0) { s += h[k - 1]; m++; }
            if (c < n - 1) { s += h[k + 1]; m++; }
            if (r > 0) { s += h[k - n]; m++; }
            if (r < n - 1) { s += h[k + n]; m++; }
            tmp[k] = all ? 0.5 * h[k] + 0.5 * (s / m) : s / m;
          }
        }
        h.set(tmp);
      }
    };
    relax(140, false);
    relax(2, true);
    this.height = { x0, z0, n, cell, h };

    const pos = new Float32Array(n * n * 3);
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        const k = r * n + c;
        pos[k * 3] = x0 + c * cell;
        pos[k * 3 + 1] = h[k] - 0.02;
        pos[k * 3 + 2] = z0 + r * cell;
      }
    }
    const idx = new Uint32Array((n - 1) * (n - 1) * 6);
    let ii = 0;
    for (let r = 0; r < n - 1; r++) {
      for (let c = 0; c < n - 1; c++) {
        const k = r * n + c;
        idx[ii++] = k; idx[ii++] = k + n; idx[ii++] = k + 1;
        idx[ii++] = k + 1; idx[ii++] = k + n; idx[ii++] = k + n + 1;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    if (this.ground) { this.group.remove(this.ground); this.ground.geometry.dispose(); }
    this.ground = new THREE.Mesh(geo, this.groundMat);
    this.ground.frustumCulled = false;
    this.ground.renderOrder = 6;
    this.group.add(this.ground);
  }

  /** Ground altitude from the local heightfield (bilinear), or null outside. */
  heightAt(x, z) {
    const H = this.height;
    if (!H) return null;
    const fc = (x - H.x0) / H.cell;
    const fr = (z - H.z0) / H.cell;
    if (fc < 0 || fr < 0 || fc > H.n - 1 || fr > H.n - 1) return null;
    const c = Math.min(H.n - 2, Math.floor(fc));
    const r = Math.min(H.n - 2, Math.floor(fr));
    const u = fc - c;
    const v = fr - r;
    const k = r * H.n + c;
    return (H.h[k] * (1 - u) + H.h[k + 1] * u) * (1 - v) + (H.h[k + H.n] * (1 - u) + H.h[k + H.n + 1] * u) * v;
  }

  updateScale() {
    const mpp = shared.uMpp.value;
    this.tubeMat.uniforms.uRadius.value = Math.max(PIPE_R, mpp * 0.85);
    this.tubeMat.uniforms.uDashAmp.value = 1 - THREE.MathUtils.smoothstep(mpp, 0.35, 1.1);
    this.ringMat.uniforms.uScale.value = Math.max(1, (mpp * 2.4) / 0.36);
    // Fine grid fades when it would turn into noise; the shader also fades by density.
    this.groundMat.uniforms.uGridGain.value = 1;
  }

  setOpacity({ pipes, rings, shafts, ground }) {
    if (pipes !== undefined) this.tubeMat.uniforms.uOpacity.value = pipes;
    if (rings !== undefined) this.ringMat.uniforms.uOpacity.value = A_RING * rings;
    if (shafts !== undefined) this.shaftMat.uniforms.uOpacity.value = A_SHAFT * shafts;
    if (ground !== undefined) this.groundMat.uniforms.uOpacity.value = ground;
  }

  /** Full description of a manhole. */
  info(m) {
    const t = m.tile;
    const pipes = t.nodePipes[m.idx].map((k) => t.pipes[k]);
    return {
      x: m.x, z: m.z, g: m.g, inv: m.inv, depth: m.g - m.inv,
      capped: (m.flags & 1) === 1,
      type: t.nodeType[m.idx],
      pipes,
      manhole: m,
    };
  }

  /** Nearest manhole to (x, z), optionally within maxDist. */
  nearest(x, z, maxDist = Infinity) {
    let best = null;
    let bd = maxDist;
    for (const m of this.manholes) {
      const d = Math.hypot(m.x - x, m.z - z);
      if (d < bd) { bd = d; best = m; }
    }
    return best;
  }

  /** Manholes connected to m by one pipe, then the nearest others, up to count. */
  neighbors(m, count = 4) {
    const out = [];
    const used = new Set([m]);
    const t = m.tile;
    for (const k of t.nodePipes[m.idx]) {
      const p = t.pipes[k];
      const other = p.a === m.idx ? p.b : p.a;
      const n = t.nodes[other];
      const mm = this.nearest(n[0], n[1], 0.6);
      if (mm && !used.has(mm)) { used.add(mm); out.push(mm); }
    }
    const rest = this.manholes
      .filter((q) => !used.has(q))
      .map((q) => [q, Math.hypot(q.x - m.x, q.z - m.z)])
      .sort((a, b) => a[1] - b[1]);
    for (const [q] of rest) {
      if (out.length >= count) break;
      if (out.some((o) => Math.hypot(o.x - q.x, o.z - q.z) < 8)) continue;
      out.push(q);
    }
    return out.slice(0, count);
  }

  /** Screen-space picking of a manhole (ring or shaft) near a client point. */
  pick(clientX, clientY, radiusPx) {
    const cam = this.viewer.camera;
    const rect = this.viewer.renderer.domElement.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const w = rect.width;
    const h = rect.height;
    const v = new THREE.Vector3();
    let best = null;
    let bd = radiusPx;
    let bz = Infinity;
    for (const m of this.manholes) {
      v.set(m.x, m.g, m.z).project(cam);
      if (v.z > 1 || v.z < -1) continue;
      const ax = (v.x * 0.5 + 0.5) * w;
      const ay = (-v.y * 0.5 + 0.5) * h;
      const az = v.z;
      v.set(m.x, m.inv, m.z).project(cam);
      const bx = (v.x * 0.5 + 0.5) * w;
      const by = (-v.y * 0.5 + 0.5) * h;
      const dx = bx - ax;
      const dy = by - ay;
      const l2 = dx * dx + dy * dy;
      let u = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
      u = Math.max(0, Math.min(1, u));
      const d = Math.hypot(px - (ax + u * dx), py - (ay + u * dy));
      if (d < bd - 2 || (d < bd + 2 && az < bz)) { bd = Math.min(bd, d); best = m; bz = az; }
    }
    return best;
  }
}

// ------------------------------------------------------------------ selection / hero marker
export class Marker {
  constructor(viewer) {
    this.viewer = viewer;
    this.group = new THREE.Group();
    this.group.visible = false;
    viewer.groups.markers.add(this.group);

    const pulseGeo = new THREE.CircleGeometry(1, 64);
    pulseGeo.rotateX(-Math.PI / 2);
    this.pulseMat = new THREE.ShaderMaterial({
      vertexShader: PULSE_VERT,
      fragmentShader: PULSE_FRAG,
      uniforms: {
        ...pick(shared, ['uFogColor', 'uFogNear', 'uFogFar', 'uTime']),
        uColor: { value: new THREE.Color('#F4F7FB') },
        uOpacity: { value: 1 },
        uScale: { value: 1.3 },
      },
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
    });
    this.pulse = new THREE.Mesh(pulseGeo, this.pulseMat);
    this.pulse.renderOrder = 9;

    const ringGeo = new THREE.RingGeometry(0.36, 0.42, 64);
    ringGeo.rotateX(-Math.PI / 2);
    this.ringMat = new THREE.MeshBasicMaterial({ color: '#F4F7FB', transparent: true, opacity: 0.95, depthWrite: false, depthTest: false, side: THREE.DoubleSide, fog: false });
    this.ring = new THREE.Mesh(ringGeo, this.ringMat);
    this.ring.renderOrder = 9;

    const bottomGeo = new THREE.RingGeometry(0.34, 0.42, 48);
    bottomGeo.rotateX(-Math.PI / 2);
    this.bottomMat = new THREE.MeshBasicMaterial({ color: '#F4F7FB', transparent: true, opacity: 0.7, depthWrite: false, side: THREE.DoubleSide, fog: false });
    this.bottom = new THREE.Mesh(bottomGeo, this.bottomMat);
    this.bottom.renderOrder = 9;

    const shaftGeo = new THREE.CylinderGeometry(0.045, 0.045, 1, 12, 1, true);
    shaftGeo.translate(0, -0.5, 0); // top at 0, grows downwards with scale.y
    this.shaftMat = new THREE.MeshBasicMaterial({ color: '#F4F7FB', transparent: true, opacity: 0.9, depthWrite: false, fog: false });
    this.shaft = new THREE.Mesh(shaftGeo, this.shaftMat);
    this.shaft.renderOrder = 9;

    this.pipesMat = makeTubeMaterial({ boost: 1.25, useReveal: 0 });
    this.pipesMat.uniforms.uRadius.value = PIPE_R * 1.12;
    this.pipes = null;

    this.group.add(this.pulse, this.ring, this.bottom, this.shaft);
    this.info = null;
    this.draw = 1;
    this.opacity = 1;
    viewer.onBeforeRender.push(() => this.updateScale());
  }

  set(info) {
    this.info = info;
    if (this.pipes) { this.group.remove(this.pipes); this.pipes.geometry.dispose(); this.pipes = null; }
    if (!info) { this.group.visible = false; return; }
    this.group.visible = true;
    const { x, z, g, inv } = info;
    this.pulse.position.set(x, g + 0.06, z);
    this.ring.position.set(x, g + 0.06, z);
    this.bottom.position.set(x, inv + 0.02, z);
    this.shaft.position.set(x, g, z);
    if (info.pipes && info.pipes.length) {
      this.pipes = new THREE.Mesh(buildTubes(info.pipes, 16), this.pipesMat);
      this.pipes.frustumCulled = false;
      this.pipes.renderOrder = 8;
      this.group.add(this.pipes);
    }
    this.setDraw(this.draw);
  }

  setDraw(t) {
    this.draw = t;
    if (!this.info) return;
    const depth = Math.max(0.05, this.info.g - this.info.inv);
    this.shaft.scale.set(1, Math.max(0.001, depth * t), 1);
    this.bottom.visible = t > 0.98;
  }

  setOpacity({ all = 1, pipes = 1, pulse = 1 } = {}) {
    this.opacity = all;
    this.pulseMat.uniforms.uOpacity.value = all * pulse;
    this.ringMat.opacity = 0.95 * all;
    this.bottomMat.opacity = 0.7 * all;
    this.shaftMat.opacity = 0.9 * all;
    this.pipesMat.uniforms.uOpacity.value = pipes;
    if (this.pipes) this.pipes.visible = pipes > 0.003;
  }

  updateScale() {
    if (!this.info) return;
    const mpp = shared.uMpp.value;
    const k = Math.max(1, (mpp * 9) / 0.42);
    this.pulseMat.uniforms.uScale.value = 1.3 * k;
    this.ring.scale.setScalar(k);
    this.bottom.scale.setScalar(Math.max(1, (mpp * 2) / 0.42));
    const sw = Math.max(1, (mpp * 1.6) / 0.09);
    this.shaft.scale.x = sw;
    this.shaft.scale.z = sw;
    this.pipesMat.uniforms.uRadius.value = Math.max(PIPE_R * 1.12, mpp * 1.1);
  }
}
