// Build small mock data in docs/data-mock/ with the exact formats of spec/contract.md section 4,
// so the web app can be developed before the real tools/ output exists.
//
// Usage: node docs/data-mock/make_mock.mjs
//
// If data/raw/ass_gravit.geojson exists (real MEL network, lon/lat), pipe geometry is real:
// the overview keeps one feature in four, tiles keep every pipe of the 3x3 tiles around
// rue du Ballon. Ground altitude is SYNTHETIC (smooth analytic surface), depths follow the
// contract rule on that synthetic ground. Without the raw file, a synthetic street grid is used.
// Nothing here is meant to be published as real data.

import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lonLatToWorld } from '../app/geo.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const OUT = HERE;
const RAW = join(ROOT, 'data', 'raw', 'ass_gravit.geojson');
const PHOTO_DIR = join(ROOT, 'data', 'photo');

const TILE = 500;
const COVER_MIN = 1.8;
const SLOPE_MIN = 0.003;
const DEPTH_CAP = 8.0;
const OVERVIEW_Y = 20;
const OVERVIEW_KEEP_ONE_IN = 4;
const TYPE_MAP = { UN: 'U', U: 'U', EU: 'EU', EP: 'EP' };
const TYPES = ['U', 'EU', 'EP'];

// Seeded PRNG (mulberry32) for the synthetic fallback.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Synthetic ground altitude (m NGF), smooth, around 20 to 25 m like central Lille.
function ground(x, z) {
  return 21.5 + 1.6 * Math.sin((x + 300) / 650) + 1.1 * Math.cos((z - 200) / 480)
    + 0.35 * Math.sin(x / 95 + z / 140);
}

const r2 = (v) => Math.round(v * 100) / 100;

function polyLength(pts) {
  let s = 0;
  for (let i = 1; i < pts.length; i++) s += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return s;
}

function midpoint(pts) {
  const half = polyLength(pts) / 2;
  let s = 0;
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    if (s + l >= half && l > 0) {
      const f = (half - s) / l;
      return [pts[i - 1][0] + f * (pts[i][0] - pts[i - 1][0]), pts[i - 1][1] + f * (pts[i][1] - pts[i - 1][1])];
    }
    s += l;
  }
  return pts[0];
}

// ---------------------------------------------------------------- load pipes (world coords)
const photo = JSON.parse(readFileSync(join(PHOTO_DIR, 'ballon.json'), 'utf8'));
const [camX, camZ] = lonLatToWorld(photo.lon, photo.lat);

let pipes = []; // {id, t, pts: [[x, z], ...]}
let realSource = false;
if (existsSync(RAW)) {
  realSource = true;
  const fc = JSON.parse(readFileSync(RAW, 'utf8'));
  const unknown = {};
  for (const f of fc.features) {
    const lab = f.properties.type_label_lvl1;
    const t = TYPE_MAP[lab];
    if (!t) { unknown[lab] = (unknown[lab] || 0) + 1; continue; }
    const pts = f.geometry.coordinates.map(([lon, lat]) => lonLatToWorld(lon, lat));
    if (pts.length < 2) continue;
    pipes.push({ id: String(f.properties.code_obj), t, pts });
  }
  if (Object.keys(unknown).length) console.log('unknown types skipped:', unknown);
} else {
  // Synthetic street grid around the photo point, 3 km wide, slightly rotated.
  const rand = rng(42);
  const ang = 0.35;
  const ca = Math.cos(ang), sa = Math.sin(ang);
  let id = 1;
  for (let a = -1500; a <= 1500; a += 60) {
    for (let b = -1500; b < 1500; b += 45) {
      if (rand() < 0.15) continue;
      const t = rand() < 0.7 ? 'U' : (rand() < 0.5 ? 'EU' : 'EP');
      const seg = [[a, b], [a, b + 45]];
      const segT = [[b, a], [b + 45, a]];
      for (const s of [seg, segT]) {
        const pts = s.map(([u, v]) => [camX + u * ca - v * sa, camZ + u * sa + v * ca]);
        pipes.push({ id: String(id++), t, pts });
      }
    }
  }
}
console.log(`pipes: ${pipes.length} (${realSource ? 'real geometry' : 'synthetic'})`);

// ---------------------------------------------------------------- global stats for meta.json
const byType = { U: 0, EU: 0, EP: 0 };
const lenType = { U: 0, EU: 0, EP: 0 };
let xmin = Infinity, zmin = Infinity, xmax = -Infinity, zmax = -Infinity;
for (const p of pipes) {
  byType[p.t]++;
  lenType[p.t] += polyLength(p.pts);
  for (const [x, z] of p.pts) {
    if (x < xmin) xmin = x; if (x > xmax) xmax = x;
    if (z < zmin) zmin = z; if (z > zmax) zmax = z;
  }
}

// ---------------------------------------------------------------- overview.bin
const ovSegs = { U: [], EU: [], EP: [] };
pipes.forEach((p, k) => {
  if (k % OVERVIEW_KEEP_ONE_IN !== 0) return;
  for (let i = 1; i < p.pts.length; i++) {
    ovSegs[p.t].push(Math.round(p.pts[i - 1][0]), Math.round(p.pts[i - 1][1]), Math.round(p.pts[i][0]), Math.round(p.pts[i][1]));
  }
});
const ovTotal = TYPES.reduce((s, t) => s + ovSegs[t].length / 4, 0);
const ovBuf = new Int16Array(ovTotal * 4);
const ovByType = {};
let off = 0;
for (const t of TYPES) {
  const n = ovSegs[t].length / 4;
  ovBuf.set(ovSegs[t], off * 4);
  ovByType[t] = [off, n];
  off += n;
}
mkdirSync(join(OUT, 'tiles'), { recursive: true });
mkdirSync(join(OUT, 'scene'), { recursive: true });
writeFileSync(join(OUT, 'overview.bin'), Buffer.from(ovBuf.buffer));

// ---------------------------------------------------------------- local graph and depths
const ci = Math.floor(camX / TILE);
const cj = Math.floor(camZ / TILE);
const inTiles = (i, j) => Math.abs(i - ci) <= 1 && Math.abs(j - cj) <= 1;
const local = pipes.filter((p) => {
  const [mx, mz] = midpoint(p.pts);
  return inTiles(Math.floor(mx / TILE), Math.floor(mz / TILE));
});

const nodeKey = (x, z) => `${Math.round(x * 2)}_${Math.round(z * 2)}`; // 0.5 m snapping
const nodes = []; // {x, z, g, inv, deg, flags, in: [], out: []}
const nodeIndex = new Map();
function nodeFor(x, z) {
  const k = nodeKey(x, z);
  let n = nodeIndex.get(k);
  if (n === undefined) {
    n = nodes.length;
    nodes.push({ x, z, g: ground(x, z), inv: null, deg: 0, flags: 0, inn: [], out: [] });
    nodeIndex.set(k, n);
  }
  return n;
}
for (const p of local) {
  p.a = nodeFor(...p.pts[0]);
  p.b = nodeFor(...p.pts[p.pts.length - 1]);
  p.len = polyLength(p.pts);
  nodes[p.a].deg++; nodes[p.b].deg++;
  nodes[p.a].out.push(p); nodes[p.b].inn.push(p);
}
// Topological order with DFS, dropping back edges.
const state = new Uint8Array(nodes.length);
const order = [];
let dropped = 0;
for (let s = 0; s < nodes.length; s++) {
  if (state[s]) continue;
  const stack = [[s, 0]];
  state[s] = 1;
  while (stack.length) {
    const top = stack[stack.length - 1];
    const n = nodes[top[0]];
    if (top[1] < n.out.length) {
      const p = n.out[top[1]++];
      if (state[p.b] === 0) { state[p.b] = 1; stack.push([p.b, 0]); }
      else if (state[p.b] === 1) { p.back = true; dropped++; }
    } else {
      state[top[0]] = 2;
      order.push(top[0]);
      stack.pop();
    }
  }
}
order.reverse();
let capped = 0;
for (const k of order) {
  const n = nodes[k];
  let inv = n.g - COVER_MIN;
  for (const p of n.inn) {
    if (p.back) continue;
    const u = nodes[p.a];
    if (u.inv !== null) inv = Math.min(inv, u.inv - SLOPE_MIN * p.len);
  }
  if (n.g - inv > DEPTH_CAP) { inv = n.g - DEPTH_CAP; n.flags |= 1; capped++; }
  n.inv = inv;
}
const depths = nodes.map((n) => n.g - n.inv).sort((a, b) => a - b);
const quant = (q) => depths[Math.min(depths.length - 1, Math.floor(q * depths.length))];

// ---------------------------------------------------------------- tiles
const tiles = new Map();
for (const p of local) {
  const [mx, mz] = midpoint(p.pts);
  const key = `${Math.floor(mx / TILE)}_${Math.floor(mz / TILE)}`;
  if (!tiles.has(key)) tiles.set(key, []);
  tiles.get(key).push(p);
}
const index = { keys: [], pipes: {} };
for (const [key, list] of [...tiles.entries()].sort()) {
  const [i, j] = key.split('_').map(Number);
  const localIdx = new Map();
  const tNodes = [];
  const idx = (g) => {
    if (!localIdx.has(g)) {
      const n = nodes[g];
      localIdx.set(g, tNodes.length);
      tNodes.push([r2(n.x), r2(n.z), r2(n.g), r2(n.inv), n.deg, n.flags]);
    }
    return localIdx.get(g);
  };
  const tPipes = list.map((p) => {
    const ia = nodes[p.a].inv, ib = nodes[p.b].inv;
    let s = 0;
    const pts = p.pts.map(([x, z], k) => {
      if (k > 0) s += Math.hypot(x - p.pts[k - 1][0], z - p.pts[k - 1][1]);
      const f = p.len > 0 ? s / p.len : 0;
      return [r2(x), r2(z), r2(ground(x, z)), r2(ia + f * (ib - ia))];
    });
    return { id: p.id, t: p.t, a: idx(p.a), b: idx(p.b), pts };
  });
  const body = JSON.stringify({ i, j, nodes: tNodes, pipes: tPipes });
  writeFileSync(join(OUT, 'tiles', `${key}.json`), body);
  index.keys.push(key);
  index.pipes[key] = tPipes.length;
  console.log(`tile ${key}: ${tPipes.length} pipes, ${(body.length / 1024).toFixed(0)} KB`);
}
writeFileSync(join(OUT, 'tiles', 'index.json'), JSON.stringify(index));

// ---------------------------------------------------------------- hero scene
const head = photo.azimuth_deg * Math.PI / 180;
const aimX = camX + 6 * Math.sin(head);
const aimZ = camZ - 6 * Math.cos(head);
let best = -1, bestD = Infinity;
nodes.forEach((n, k) => {
  const d = Math.hypot(n.x - aimX, n.z - aimZ);
  if (d < bestD) { bestD = d; best = k; }
});
const reg = nodes[best];
const regPipes = local.filter((p) => p.a === best || p.b === best);
const typeCount = {};
regPipes.forEach((p) => { typeCount[p.t] = (typeCount[p.t] || 0) + 1; });
const regType = Object.entries(typeCount).sort((a, b) => b[1] - a[1])[0]?.[0] || 'U';
const regTile = `${Math.floor(reg.x / TILE)}_${Math.floor(reg.z / TILE)}`;
const scene = {
  photo: { ...photo, file: 'scene/ballon.jpg' },
  camera: {
    x: r2(camX), z: r2(camZ), y_ground: r2(ground(camX, camZ)), height: 2.3,
    azimuth_deg: photo.azimuth_deg, pitch_deg: photo.pitch_deg, roll_deg: photo.roll_deg,
    vfov_deg: 64,
  },
  regard: {
    x: r2(reg.x), z: r2(reg.z), g: r2(reg.g), inv: r2(reg.inv), depth: r2(reg.g - reg.inv),
    dist_to_photo_m: r2(Math.hypot(reg.x - camX, reg.z - camZ)), type: regType, tile: regTile,
  },
  pipes_from_regard: regPipes.map((p) => p.id),
};
writeFileSync(join(OUT, 'scene', 'ballon.json'), JSON.stringify(scene, null, 2));
copyFileSync(join(PHOTO_DIR, 'ballon.jpg'), join(OUT, 'scene', 'ballon.jpg'));

// ---------------------------------------------------------------- meta.json and validation.json
const km = (m) => Math.round(m / 10) / 100;
const meta = {
  origin: [704000, 7059000],
  tile_size: TILE,
  generated: new Date().toISOString(),
  mock: true,
  counts: { pipes: pipes.length, nodes: nodes.length, by_type: byType },
  length_km: { total: km(lenType.U + lenType.EU + lenType.EP), U: km(lenType.U), EU: km(lenType.EU), EP: km(lenType.EP) },
  depth_stats: { median: r2(quant(0.5)), p90: r2(quant(0.9)), capped_nodes: capped, cycle_edges_dropped: dropped },
  params: { COVER_MIN, SLOPE_MIN, DEPTH_CAP },
  bbox_local: [Math.floor(xmin), Math.floor(zmin), Math.ceil(xmax), Math.ceil(zmax)],
  overview: { file: 'overview.bin', y: OVERVIEW_Y, by_type: ovByType },
  sources: [
    { name: 'MEL, réseau d\'assainissement gravitaire (annexe PLUi)', url: 'https://data.lillemetropole.fr/', licence: 'Licence Ouverte 2.0' },
    { name: 'IGN, RGE ALTI (altitude du sol)', url: 'https://geoservices.ign.fr/rgealti', licence: 'Licence Ouverte 2.0' },
    { name: 'IGN, BD TOPO (bâtiments)', url: 'https://geoservices.ign.fr/bdtopo', licence: 'Licence Ouverte 2.0' },
    { name: 'Panoramax, photo MEL', url: photo.url, licence: 'Licence Ouverte 2.0' },
  ],
};
writeFileSync(join(OUT, 'meta.json'), JSON.stringify(meta, null, 2));
writeFileSync(join(OUT, 'validation.json'), JSON.stringify({ mock: true, mae_m: 0.6, note: 'MOCK value, not a measurement' }, null, 2));

console.log(`overview: ${ovTotal} segments, ${(ovBuf.byteLength / 1024).toFixed(0)} KB`);
console.log(`nodes ${nodes.length}, capped ${capped}, cycle edges dropped ${dropped}`);
console.log(`camera at ${camX.toFixed(1)}, ${camZ.toFixed(1)}; regard ${best} at ${bestD.toFixed(1)} m from aim, ${scene.regard.dist_to_photo_m} m from camera, depth ${scene.regard.depth}`);
