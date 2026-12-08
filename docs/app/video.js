// Video mode (?video=1&w=1080&h=1350): deterministic rendering for a headless capture script.
//
//   window.__video = {
//     ready: Promise,          resolves when data, tiles, buildings, street, photo and fonts are loaded
//     seek(t): Promise,        applies time t (s) and resolves once the frame is rendered and painted
//     duration, fps,
//     addHook(fn),             fn(t, api) runs inside every seek, after the timeline, before rendering
//     api,                     see the api object below (viewer, layers, street, camera helpers, data)
//     calib, labels            debug read-outs (photo pose actually used, last label placement)
//   }
//
// Nothing depends on the wall clock or on randomness: every value is a function of t.
//
// Storyboard v2 (contract section 7, 45 s):
//   S1  0 to 4.8 s   the photo, slow push-in, ring drawn around the cover, tag
//   S2  4.8 to 9.6   the same view in 3D (photo projected on the IGN surface model), parallax,
//                    rise to drone height while the photo turns into the aerial photo; floating
//                    frame of the photo at the shooting point, ray from the cover in the photo
//   S3  9.6 to 13    push towards the cover, the cover lifts and slides aside
//   S4  13 to 20     down through the opening, the street turns to glass, the pipes appear
//   S5  20 to 36     back up through the glass, the street network, then the district, Lille, the MEL
//   S6  36 to 45     end card over the glowing network
//
// Camera: a list of shots. A 'photo' shot is the exact photo camera with the current crop.
// 'eye' shots interpolate eye and look points (given relative to anchors: C the cover on the
// ground, E the photo eye; offsets along the photo heading, its right and up), 'orbit' shots
// interpolate target, log distance, heading and pitch. Inside a shot every channel follows a
// monotone cubic curve through the keys (no overshoot), with zero speed at both ends of the shot
// and at keys marked stop: soft start, soft stop, no jerk at intermediate keys.

import * as THREE from 'three';
import { camState, ease, forwardFrom, shared } from './scene.js';
import { fmtNum, NBSP, TYPE_NETWORK, TYPE_LABEL, TYPE_COLOR } from './ui.js';
import { lonLatToWorld } from './geo.js';
import { createStreet } from './street.js';

export const SITE_URL = 'https://atelierplatonai.github.io/egouts-lille-3d/';
export const FPS = 30;

// ------------------------------------------------------------------ storyboard
// crop: photo crop window [t, cx, cy, h] in photo pixels (width = h * output aspect).
// tracks: [t, value] pairs, eased (sine in/out) between keys, held outside.
// captions: { t0, t1, where: 'top' | 'bottom', kicker?, html } with soft fades.
export const TIMELINE = {
  duration: 45,
  photoPoseFile: 'street/photo_pose.json',
  crop: [
    [0.0, 1200, 1024, 2048],
    [4.8, 1200, 1198, 1700],
  ],
  shots: [
    { space: 'photo', t0: 0, t1: 4.8 },
    {
      space: 'eye',
      keys: [
        { t: 4.8, photo: true },
        // S2: small sideways move (parallax), then rise to drone height behind the shooting point.
        { t: 6.3, photo: true, offset: [0.15, -1.25, 0.0] },
        { t: 8.7, eye: ['E', -7.5, 6.5, 13.5], look: ['C', 2.0, -1.0, 0.3], fov: 34 },
        { t: 10.3, eye: ['E', -6.9, 6.0, 13.0], look: ['C', 1.9, -0.95, 0.3], fov: 34 },
        // S3: push towards the cover.
        { t: 13.0, eye: ['C', -1.75, -0.45, 3.0], look: ['C', 0.05, 0.05, 0], fov: 52 },
        // S4: down along the shaft while the street turns to glass, then under the street.
        { t: 14.8, eye: ['C', -1.0, -1.6, 1.3], look: ['C', 0.0, 0.0, -0.6], fov: 54 },
        { t: 16.6, eye: ['C', -2.7, -4.2, 0.55], look: ['C', 0.4, 0.8, -0.8], fov: 50 },
        { t: 18.2, eye: ['C', -3.8, -4.9, 0.6], look: ['C', 0.6, 1.0, -0.85], fov: 48 },
        { t: 20.0, eye: ['C', -4.4, -5.2, 0.6], look: ['C', 0.7, 1.1, -0.9], fov: 48 },
      ],
    },
    {
      space: 'orbit',
      keys: [
        { t: 20.0, same: true },
        // S5: back up through the glass ground, then out by steps (a wide shot at each scale).
        { t: 23.4, target: 'regard', dist: 72, heading: 202, pitch: -38, fov: 45 },
        { t: 24.8, target: 'regard', dist: 84, heading: 206, pitch: -40, fov: 45 },
        { t: 27.3, target: 'regard', dist: 900, heading: 214, pitch: -48, fov: 45 },
        { t: 28.2, target: 'regard', dist: 990, heading: 216, pitch: -49, fov: 45 },
        { t: 30.9, target: 'lille', dist: 8200, heading: 224, pitch: -52, fov: 42, shiftY: -0.14 },
        { t: 31.6, target: 'lille', dist: 8600, heading: 226, pitch: -52, fov: 42, shiftY: -0.14 },
        { t: 35.0, target: 'mel', dist: 82000, heading: 232, pitch: -55, fov: 40, shiftY: -0.06 },
        { t: 36.6, target: 'mel', dist: 83300, heading: 233, pitch: -55, fov: 40, shiftY: -0.08 },
        { t: 38.6, target: 'mel', dist: 88000, heading: 235, pitch: -56, fov: 40, shiftY: -0.36 },
        { t: 45.0, target: 'mel', dist: 86000, heading: 240, pitch: -56, fov: 40, shiftY: -0.37 },
      ],
    },
  ],
  tracks: {
    // S1 photo layer (DOM), ring around the cover (SVG, projected from 3D), tag, credit.
    photo: [[0, 1], [4.0, 1], [4.6, 0]],
    ringDraw: [[1.9, 0], [2.8, 1]],
    ring: [[1.9, 1], [10.5, 1], [11.1, 0]],
    tag: [[2.3, 0], [2.75, 1], [5.5, 1], [5.95, 0]],
    credit: [[0.3, 0], [0.8, 1], [3.9, 1], [4.4, 0]],
    // S2 camera mapping: photo sky, strictness of the projection, photo grade, photo to aerial.
    'layer:street': [[0, 1], [13.6, 1], [15.4, 0.1], [20.0, 0.1], [21.5, 0.16], [23.0, 0.12]],
    sky: [[0, 1], [5.9, 1], [7.3, 0]],
    skyCut: [[0, 1], [6.9, 1], [7.5, 0]],     // surface model parts the photo shows as sky
    fieldFade: [[0, 3], [6.3, 3], [7.6, 110]], // sharp photo edges while the view is the photo's
    strict: [[0, 0], [5.9, 0], [7.1, 1]],
    grade: [[0, 0], [5.9, 0], [7.4, 0.15], [10.4, 0.15], [11.9, 1]],
    contrast: [[0, 1], [6.4, 1], [7.6, 1.15], [10.4, 1.15], [11.9, 1]],
    exposure: [[0, 1], [6.2, 1], [7.3, 1.3], [10.4, 1.3], [11.9, 1]],
    behindDim: [[0, 1], [6.2, 1], [7.1, 0.25], [10.4, 0.25], [11.9, 1]],
    vignette: [[0, 0], [6.4, 0], [7.6, 1], [10.4, 1], [11.9, 0]],
    bloom: [[0, 0], [14.0, 0], [16.0, 0.22], [21.0, 0.22], [24.0, 0.42], [31.5, 0.42], [35.0, 0.3]],
    photoMix: [[0, 1], [20.5, 1], [22.0, 0]],
    photoZone: [[0, 2.6], [6.6, 2.6], [8.8, 1.4], [10.4, 1.4], [12.0, 0.85]],          // log10 of the radius (m) kept around the cover
    dim: [[0, 1], [6.2, 1], [7.3, 0.5], [10.4, 0.5], [11.9, 0.16], [13.4, 0.16], [15.0, 1]],
    frame: [[7.3, 0], [7.9, 1], [10.4, 1], [10.95, 0]],
    frameLines: [[7.6, 0], [8.2, 1], [10.4, 1], [10.95, 0]],
    viewLabel: [[7.6, 0], [8.0, 1], [10.2, 1], [10.6, 0]],
    buildings: [[0, 0], [7.4, 0], [8.9, 1], [12.6, 1], [13.8, 0], [21.0, 0], [22.6, 1]],
    // S3 cover: appears over the aerial photo, lifts, slides aside, lands on the road.
    coverShow: [[9.6, 0], [10.2, 1]],
    coverLift: [[10.6, 0], [11.3, 0.3], [11.9, 0.3], [12.5, 0.0]],
    coverSlide: [[11.2, 0], [12.4, 0.95]],
    shaftInside: [[0, 1], [13.6, 1], [14.8, 0]],
    // S4 under the street: glass ground, hero pipes, shaft line, depth label.
    glass: [[13.6, 0], [15.4, 0.3], [20.0, 0.3], [21.8, 1], [27, 1], [29, 0.7]],
    hero: [[14.4, 0], [15.4, 1]],
    heroPipes: [[14.0, 0], [15.6, 1]],
    shaft: [[14.8, 0], [16.2, 1]],
    depthDim: [[16.0, 0], [16.5, 1], [20.0, 1], [20.45, 0]],   // depth dimension beside the shaft
    roadGlass: [[15.2, 0], [16.4, 1], [20.2, 1], [21.4, 0]],   // road level: clear glass around the open manhole
    // S5 network of the street, then the whole MEL.
    network: [[20.6, 0], [21.4, 1]],
    reveal: [[20.6, 2], [23.2, 30], [25.5, 160], [27.5, 700], [29.0, 1600]],
    overview: [[0, 0], [26.8, 0], [30.0, 1]],
    scrimTop: [[0, 1], [12.9, 1], [13.6, 0.55], [15.0, 0.55], [15.6, 1], [45, 1]],
    scrimBottom: [[0, 0.55], [4.0, 0.55], [4.5, 0], [32.9, 0], [33.5, 1], [45, 1]],
  },
  captions: [
    { t0: 0.3, t1: 3.9, where: 'top', html: 'Lille, rue du Ballon.<br>Une plaque d\'égout.' },
    { t0: 4.5, t1: 8.9, where: 'top', html: 'La même rue, en 3D <span class="v-paren">(données IGN)</span>' },
    { t0: 9.4, t1: 12.9, where: 'top', html: 'On ouvre.' },
    { t0: 15.6, t1: 19.9, where: 'top', html: 'Sous la plaque, le {network}' },
    { t0: 21.6, t1: 25.0, where: 'top', kicker: 'Échelle', html: 'La rue' },
    { t0: 25.3, t1: 28.7, where: 'top', kicker: 'Échelle', html: `Le quartier <span class="num">(500${NBSP}m)</span>` },
    { t0: 29.0, t1: 32.4, where: 'top', kicker: 'Échelle', html: `Lille <span class="num">(5${NBSP}km)</span>` },
    { t0: 33.0, t1: 36.9, where: 'top', kicker: 'Échelle', html: `La métropole <span class="num">(35${NBSP}km)</span>` },
  ],
  counters: { t0: 33.5, t1: 36.9, countUntil: 34.8, where: 'bottom' },
  endCard: { t0: 38.1, t1: 45.6 },
};

// ------------------------------------------------------------------ helpers
/** Value of a [t, value] track at time t (eased between keys, held outside). */
export function track(keys, t) {
  if (!keys || !keys.length) return 0;
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 0; i < keys.length - 1; i++) {
    const [t0, v0] = keys[i];
    const [t1, v1] = keys[i + 1];
    if (t <= t1) {
      const u = t1 > t0 ? (t - t0) / (t1 - t0) : 1;
      return v0 + (v1 - v0) * ease.inOutSine(u);
    }
  }
  return keys[keys.length - 1][1];
}

function cropAt(t) {
  const k = TIMELINE.crop;
  if (t <= k[0][0]) return { cx: k[0][1], cy: k[0][2], h: k[0][3] };
  for (let i = 0; i < k.length - 1; i++) {
    if (t <= k[i + 1][0]) {
      const u = ease.inOutSine((t - k[i][0]) / (k[i + 1][0] - k[i][0]));
      return {
        cx: k[i][1] + (k[i + 1][1] - k[i][1]) * u,
        cy: k[i][2] + (k[i + 1][2] - k[i][2]) * u,
        h: k[i][3] + (k[i + 1][3] - k[i][3]) * u,
      };
    }
  }
  const l = k[k.length - 1];
  return { cx: l[1], cy: l[2], h: l[3] };
}

function fade(t, t0, t1, d = 0.45) {
  if (t < t0 || t > t1) return 0;
  return Math.min(1, (t - t0) / d, (t1 - t) / d);
}

const smooth = (x, a, b) => THREE.MathUtils.smoothstep(x, a, b);
const rafTwice = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
const DEG = Math.PI / 180;

// Monotone cubic (Fritsch and Butland) through (ts, ys): no overshoot between keys,
// zero slope at both ends and at stop keys.
function monotone(ts, ys, stops) {
  const n = ts.length;
  const h = [];
  const d = [];
  for (let k = 0; k < n - 1; k++) {
    h.push(ts[k + 1] - ts[k]);
    d.push(h[k] > 0 ? (ys[k + 1] - ys[k]) / h[k] : 0);
  }
  const m = new Array(n).fill(0);
  for (let k = 1; k < n - 1; k++) {
    if (stops[k] || d[k - 1] * d[k] <= 0) continue;
    const w1 = 2 * h[k] + h[k - 1];
    const w2 = h[k] + 2 * h[k - 1];
    m[k] = (w1 + w2) / (w1 / d[k - 1] + w2 / d[k]);
  }
  return (t) => {
    if (t <= ts[0]) return ys[0];
    if (t >= ts[n - 1]) return ys[n - 1];
    let k = 0;
    while (k < n - 2 && t > ts[k + 1]) k++;
    const u = (t - ts[k]) / h[k];
    const u2 = u * u;
    const u3 = u2 * u;
    return (2 * u3 - 3 * u2 + 1) * ys[k] + (u3 - 2 * u2 + u) * h[k] * m[k]
      + (-2 * u3 + 3 * u2) * ys[k + 1] + (u3 - u2) * h[k] * m[k + 1];
  };
}

// ------------------------------------------------------------------ setup
export function setupVideo(ctx) {
  const { viewer, network, marker, buildings, meta, mae, base, width: W, height: H } = ctx;
  const aspect = W / H;
  const vu = H / 1350;
  const layer = document.getElementById('video-layer');
  layer.hidden = false;
  network.groundMat.uniforms.uUseReveal.value = 0;

  // -------------------------------------------------------------- DOM layers
  layer.innerHTML = `
    <div class="v-photo"><img alt=""></div>
    <svg class="v-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
      <path class="v-ring-halo"/>
      <path class="v-ring" pathLength="1"/>
      <line class="v-lead"/>
      <g class="v-dim"><line class="v-dim-v"/><line class="v-dim-a"/><line class="v-dim-b"/></g>
    </svg>
    <div class="v-vignette"></div>
    <div class="v-scrim-top"></div>
    <div class="v-scrim-bottom"></div>
    <div class="v-labels"></div>
    <div class="v-dimtxt"><div class="v-dim-val"></div><div class="v-dim-sub">sous la chaussée (estimé)</div></div>
    <div class="v-tag"><b><i></i><span class="v-tag-title"></span></b><span class="v-tag-sub"></span></div>
    <div class="v-credit"></div>
    <div class="v-caps"></div>
    <div class="v-cap bottom v-counters"></div>
    <div class="v-end"></div>`;
  const $ = (s) => layer.querySelector(s);
  const photoBox = $('.v-photo');
  const img = $('.v-photo img');
  const ringPath = $('.v-ring');
  const haloPath = $('.v-ring-halo');
  const lead = $('.v-lead');
  const dimG = $('.v-dim');
  const dimLines = ['.v-dim-v', '.v-dim-a', '.v-dim-b'].map((k) => $(k));
  const dimTxt = $('.v-dimtxt');
  const tag = $('.v-tag');
  const credit = $('.v-credit');
  const vignette = $('.v-vignette');
  const scrimTop = $('.v-scrim-top');
  const scrimBottom = $('.v-scrim-bottom');
  const labelsBox = $('.v-labels');
  const counters = $('.v-counters');
  const endCard = $('.v-end');

  let caps = [];
  function buildCaptions(type) {
    caps = TIMELINE.captions.map((c) => {
      const el = document.createElement('div');
      el.className = `v-cap ${c.where}`;
      const html = c.html.replace('{network}', TYPE_NETWORK[type] || TYPE_NETWORK.U);
      el.innerHTML = (c.kicker ? `<span class="v-kicker">${c.kicker}</span><br>` : '') + html;
      $('.v-caps').appendChild(el);
      return { ...c, el };
    });
  }

  const nPipes = meta.counts?.pipes ?? 0;
  const km = meta.length_km?.total ?? 0;
  counters.innerHTML = `
    <div><span class="num v-count-n">0</span> tronçons</div>
    <div class="sub"><span class="num v-count-km">0</span>${NBSP}km de réseau d'assainissement</div>
    <div class="v-legend" style="position: static; margin-top: calc(28 * var(--vu));">
      ${['U', 'EU', 'EP'].map((t) => `<span style="--c:${TYPE_COLOR[t]}"><i></i>${TYPE_LABEL[t]}</span>`).join('')}
    </div>`;
  const countN = counters.querySelector('.v-count-n');
  const countKm = counters.querySelector('.v-count-km');

  const maeTxt = mae !== null && mae !== undefined ? `≈${NBSP}<span class="num">${fmtNum(mae, 1)}${NBSP}m</span>` : 'en cours de mesure';
  endCard.innerHTML = `
    <div class="v-end-main">Profondeur estimée (altitude IGN + pente minimale).<br>Écart moyen mesuré ailleurs${NBSP}: ${maeTxt}.</div>
    <div class="v-end-warn"><svg viewBox="0 0 20 20" width="${Math.round(26 * vu)}" height="${Math.round(26 * vu)}" aria-hidden="true"><path d="M10 2.5 18 17H2Z" fill="none" stroke="#F5A524" stroke-width="1.8" stroke-linejoin="round"/><path d="M10 8v4.2" stroke="#F5A524" stroke-width="1.8" stroke-linecap="round"/><circle cx="10" cy="14.6" r="1.1" fill="#F5A524"/></svg>Ne remplace pas la DT-DICT.</div>
    <div class="v-end-src">Données ouvertes : MEL (réseau), IGN (altitude, relief, photo aérienne, bâtiments), Panoramax (photo). Licence Ouverte 2.0.</div>
    <div class="v-end-url">${SITE_URL.replace(/^https:\/\//, '').replace(/\/$/, '')}</div>`;

  // -------------------------------------------------------------- state resolved at ready
  let scene = null;
  let regard = null;       // manhole object
  let heroInfo = null;
  let photoPose = null;    // { eye, heading, pitch, roll, f, PW, PH }
  let street = null;
  let viewLabel = null;
  const anchors = {};
  const basis = { fh: new THREE.Vector3(), rt: new THREE.Vector3(), up: new THREE.Vector3(0, 1, 0) };
  let shots = [];
  const ringPts = [];

  function computePhotoPose(p) {
    const [PW, PH] = p.image_size || scene.photo.size_px || [2448, 2048];
    const f = p.f_px || (PH / 2) / Math.tan((p.vfov_deg * Math.PI) / 360);
    return {
      eye: new THREE.Vector3(...p.position),
      heading: p.yaw_deg, pitch: p.pitch_deg, roll: p.roll_deg || 0,
      f, PW, PH, source: TIMELINE.photoPoseFile,
    };
  }

  function photoState(t) {
    const c = cropAt(t);
    const p = photoPose;
    const w = c.h * aspect;
    const fwd = forwardFrom(p.heading, p.pitch);
    const D = Math.max(2, anchors.C.clone().sub(p.eye).dot(fwd));
    return camState({
      target: p.eye.clone().addScaledVector(fwd, D),
      dist: D,
      heading: p.heading,
      pitch: p.pitch,
      roll: p.roll,
      fov: (2 * Math.atan((c.h / 2) / p.f) * 180) / Math.PI,
      shiftX: (c.cx - p.PW / 2) / (w / 2),
      shiftY: (p.PH / 2 - c.cy) / (c.h / 2),
    });
  }

  // Point given as [anchor, along photo heading, to its right, up] (meters).
  function point(spec) {
    if (spec instanceof THREE.Vector3) return spec.clone();
    const [a, f = 0, r = 0, u = 0] = spec;
    return anchors[a].clone().addScaledVector(basis.fh, f).addScaledVector(basis.rt, r).addScaledVector(basis.up, u);
  }

  function stateToEye(s) {
    const fwd = forwardFrom(s.heading, s.pitch);
    const eye = s.target.clone().addScaledVector(fwd, -s.dist);
    return [eye.x, eye.y, eye.z, s.target.x, s.target.y, s.target.z, s.fov, s.shiftX, s.shiftY];
  }

  function eyeToState(v) {
    const eye = new THREE.Vector3(v[0], v[1], v[2]);
    const look = new THREE.Vector3(v[3], v[4], v[5]);
    const dvec = look.clone().sub(eye);
    const dist = Math.max(1e-3, dvec.length());
    dvec.divideScalar(dist);
    return camState({
      target: look, dist,
      heading: Math.atan2(dvec.x, -dvec.z) / DEG,
      pitch: Math.asin(THREE.MathUtils.clamp(dvec.y, -1, 1)) / DEG,
      fov: v[6], shiftX: v[7], shiftY: v[8],
    });
  }

  function stateToOrbit(s) {
    return [s.target.x, s.target.y, s.target.z, Math.log(s.dist), s.heading, s.pitch, s.fov, s.shiftX, s.shiftY];
  }

  function orbitToState(v) {
    return camState({
      target: new THREE.Vector3(v[0], v[1], v[2]), dist: Math.exp(v[3]),
      heading: v[4], pitch: v[5], fov: v[6], shiftX: v[7], shiftY: v[8],
    });
  }

  function keyState(k) {
    if (k.photo) {
      // Exact photo camera, optionally moved (same orientation, field and crop): parallax.
      const s = photoState(k.t);
      if (k.offset) s.target.add(point(['C', ...k.offset]).sub(anchors.C));
      return s;
    }
    if (k.eye) return eyeToState([...point(k.eye).toArray(), ...point(k.look).toArray(), k.fov ?? 45, k.shiftX ?? 0, k.shiftY ?? 0]);
    const tg = Array.isArray(k.target) && typeof k.target[0] === 'string' ? point(k.target)
      : Array.isArray(k.target) ? new THREE.Vector3(...k.target) : anchors[k.target].clone();
    tg.y += k.dy || 0;
    return camState({ target: tg, dist: k.dist, heading: k.heading, pitch: k.pitch, fov: k.fov ?? 45, shiftY: k.shiftY ?? 0, shiftX: k.shiftX ?? 0 });
  }

  function buildShots() {
    shots = [];
    let prev = null;
    for (const sh of TIMELINE.shots) {
      if (sh.space === 'photo') {
        shots.push({ space: 'photo', t0: sh.t0, t1: sh.t1 });
        prev = { evalState: (t) => photoState(t) };
        continue;
      }
      const toVec = sh.space === 'eye' ? stateToEye : stateToOrbit;
      const fromVec = sh.space === 'eye' ? eyeToState : orbitToState;
      const ts = sh.keys.map((k) => k.t);
      const vecs = sh.keys.map((k) => toVec(k.same ? prev.evalState(k.t) : keyState(k)));
      if (sh.space === 'orbit') {
        for (let i = 1; i < vecs.length; i++) {
          while (vecs[i][4] - vecs[i - 1][4] > 180) vecs[i][4] -= 360;
          while (vecs[i][4] - vecs[i - 1][4] < -180) vecs[i][4] += 360;
        }
      }
      const stops = sh.keys.map((k) => !!k.stop);
      const curves = vecs[0].map((_, c) => monotone(ts, vecs.map((v) => v[c]), stops));
      const shot = {
        space: sh.space, t0: ts[0], t1: ts[ts.length - 1],
        evalState: (t) => fromVec(curves.map((f) => f(t))),
      };
      shots.push(shot);
      prev = shot;
    }
  }

  function cameraAt(t) {
    let sh = shots.find((s) => t >= s.t0 && t <= s.t1);
    if (!sh) sh = t < shots[0].t0 ? shots[0] : shots[shots.length - 1];
    return sh.space === 'photo' ? photoState(t) : sh.evalState(t);
  }

  // Photo pixel to output pixel for the crop at time t.
  function photoToScreen(c, u, v) {
    const s = H / c.h;
    const x0 = c.cx - (c.h * aspect) / 2;
    const y0 = c.cy - c.h / 2;
    return [(u - x0) * s, (v - y0) * s, s];
  }

  const tmp = new THREE.Vector3();
  function project(p) {
    const v = tmp.copy(p).project(viewer.camera);
    return { x: (v.x * 0.5 + 0.5) * W, y: (-v.y * 0.5 + 0.5) * H, ok: v.z < 1 && v.z > -1 };
  }

  // Depth dimension, technical drawing style: a thin vertical line beside the shaft from the road
  // level down to the bottom of the pipe, a short tick at each end, the value beside it.
  const dimTop = new THREE.Vector3();
  const dimBot = new THREE.Vector3();
  function drawDimension(a) {
    dimG.style.opacity = a.toFixed(3);
    dimTxt.style.opacity = a.toFixed(3);
    dimTxt.style.visibility = a > 0.001 ? 'visible' : 'hidden';
    if (a <= 0.001) return;
    const top = project(dimTop.set(regard.x, regard.g, regard.z));
    const bot = project(dimBot.set(regard.x, regard.g - heroInfo.depth, regard.z));
    const gap = 62 * vu;
    const tick = 22 * vu;
    const tw = dimTxt.offsetWidth;
    let x = Math.max(top.x, bot.x) + gap;
    let tx = x + 26 * vu;
    if (tx + tw > W - 56 * vu) {          // no room on the right: mirror to the left of the shaft
      x = Math.min(top.x, bot.x) - gap;
      tx = x - 26 * vu - tw;
    }
    const set = (el, x1, y1, x2, y2) => {
      el.setAttribute('x1', x1.toFixed(1)); el.setAttribute('y1', y1.toFixed(1));
      el.setAttribute('x2', x2.toFixed(1)); el.setAttribute('y2', y2.toFixed(1));
      el.style.strokeWidth = `${(3 * vu).toFixed(2)}px`;
    };
    set(dimLines[0], x, top.y, x, bot.y);
    set(dimLines[1], x - tick, top.y, x + tick, top.y);
    set(dimLines[2], x - tick, bot.y, x + tick, bot.y);
    // Text a little above the middle: the pipe runs along the bottom of the dimension.
    const ty = top.y + 0.4 * (bot.y - top.y);
    dimTxt.style.transform = `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px) translate(0, -50%)`;
  }

  // Place 3D-anchored labels; a label that would overlap one already placed is hidden.
  // Side labels sit beside their anchor with a horizontal leader line (prefer: 'right' | 'left').
  let lastLabels = [];
  function placeLabels(list) {
    lastLabels = [];
    const placed = [];
    const fits = (b) => b[0] > 30 * vu && b[2] < W - 30 * vu && b[1] > 40 * vu && b[3] < H - 30 * vu;
    const free = (b) => !placed.some((q) => b[0] < q[2] && b[2] > q[0] && b[1] < q[3] && b[3] > q[1]);
    for (const { el, pos, opacity, side, prefer = 'right', lead: leadPx = 46 } of list) {
      const p = project(pos);
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const ld = leadPx * vu;
      const right = { box: [p.x - 6 * vu, p.y - h / 2 - 12 * vu, p.x + ld + w + 12 * vu, p.y + h / 2 + 12 * vu], x: p.x + ld, flip: false };
      const left = { box: [p.x - ld - w - 12 * vu, p.y - h / 2 - 12 * vu, p.x + 6 * vu, p.y + h / 2 + 12 * vu], x: p.x - ld - w, flip: true };
      const below = { box: [p.x - w / 2 - 12 * vu, p.y - 6 * vu, p.x + w / 2 + 12 * vu, p.y + ld + h + 12 * vu], x: p.x, below: true };
      const above = { box: [p.x - w / 2 - 12 * vu, p.y - ld - h - 12 * vu, p.x + w / 2 + 12 * vu, p.y + 6 * vu], x: p.x, above: true };
      const order = { right: [right, left], left: [left, right], below: [below, above], above: [above, below] };
      const cands = order[side ? prefer : (prefer === 'below' ? 'below' : 'above')];
      const c = cands.find((k) => fits(k.box) && free(k.box));
      lastLabels.push({ text: el.textContent, p, w, h, ok: !!c, opacity });
      if (!p.ok || opacity < 0.01 || !c) { el.style.opacity = '0'; continue; }
      placed.push(c.box);
      el.style.opacity = opacity.toFixed(3);
      el.style.setProperty('--lead', String(leadPx));
      el.classList.toggle('flip', !!c.flip);
      el.classList.toggle('side', !c.below && !c.above);
      el.classList.toggle('below', !!c.below);
      if (c.below) el.style.transform = `translate(${p.x.toFixed(1)}px, ${(p.y + ld).toFixed(1)}px) translate(-50%, 0)`;
      else if (c.above) el.style.transform = `translate(${p.x.toFixed(1)}px, ${(p.y - ld).toFixed(1)}px) translate(-50%, -100%)`;
      else el.style.transform = `translate(${c.x.toFixed(1)}px, ${p.y.toFixed(1)}px) translate(0, -50%)`;
    }
  }

  // Ring around the cover: a 3D circle on the street, projected to an SVG path every frame,
  // so it sits on the cover in the photo (S1) and in 3D alike.
  function drawRing(t, ringA) {
    const pts = [];
    let ok = ringA > 0.003;
    for (const q of ringPts) {
      if (!ok) break;
      const p = project(q);
      if (!p.ok) ok = false;
      pts.push(p);
    }
    if (!ok) {
      ringPath.style.opacity = '0';
      haloPath.style.opacity = '0';
      return null;
    }
    const d = `M${pts.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join('L')}Z`;
    ringPath.setAttribute('d', d);
    haloPath.setAttribute('d', d);
    const draw = track(TIMELINE.tracks.ringDraw, t);
    ringPath.style.opacity = ringA.toFixed(3);
    ringPath.style.strokeWidth = `${(4.2 * vu).toFixed(2)}px`;
    ringPath.style.strokeDasharray = '1 1';
    ringPath.style.strokeDashoffset = (1 - draw).toFixed(4);
    haloPath.style.strokeWidth = `${(15 * vu).toFixed(2)}px`;
    haloPath.style.opacity = (ringA * draw).toFixed(3);
    let top = pts[0];
    let cxs = 0;
    for (const p of pts) { if (p.y < top.y) top = p; cxs += p.x; }
    return { x: cxs / pts.length, top: top.y };
  }

  // -------------------------------------------------------------- apply time t
  function apply(t) {
    const T = TIMELINE.tracks;
    shared.uTime.value = t;

    // Camera.
    const s = cameraAt(t);
    viewer.applyState(s);
    const d = s.dist;

    // 3D street (contract section 8).
    viewer.setLayerOpacity('street', track(T['layer:street'], t) * (1 - smooth(d, 260, 700)));
    const lift = track(T.coverLift, t);
    const slide = track(T.coverSlide, t);
    street.set({
      photoMix: track(T.photoMix, t),
      photoZone: [10 ** track(T.photoZone, t), 1.8 * 10 ** track(T.photoZone, t)],
      dim: track(T.dim, t),
      grade: track(T.grade, t),
      strict: track(T.strict, t),
      sky: track(T.sky, t),
      skyCut: track(T.skyCut, t),
      fieldFade: track(T.fieldFade, t),
      contrast: track(T.contrast, t),
      exposure: track(T.exposure, t),
      behindDim: track(T.behindDim, t),
      roadGlass: track(T.roadGlass, t),
      frame: track(T.frame, t),
      lines: track(T.frameLines, t),
      shaft: track(T.shaftInside, t),
      ring: 0,
      cover: { show: track(T.coverShow, t), lift, slide, open: lift > 0.004 || slide > 0.004 ? 1 : 0 },
    });

    if (viewer.bloom) viewer.bloom.strength = track(T.bloom, t);

    // Network, hero manhole, buildings, overview.
    const net = track(T.network, t);
    const det = net * (1 - smooth(d, 2400, 5200));
    const revealR = track(T.reveal, t);
    shared.uReveal.value.set(regard.x, regard.z, revealR, Math.max(1.5, revealR * 0.25));
    network.setOpacity({
      pipes: det,
      rings: net * (1 - smooth(d, 650, 1500)),
      shafts: net * (1 - smooth(d, 500, 1200)),
      ground: track(T.glass, t) * (1 - smooth(d, 1900, 4200)),
    });
    network.group.visible = true;
    buildings.setOpacity(track(T.buildings, t) * (1 - smooth(d, 1000, 2600)));
    const heroA = track(T.hero, t) * (1 - smooth(d, 900, 2200));
    marker.setOpacity({ all: heroA, pipes: track(T.heroPipes, t) * (1 - smooth(d, 2400, 5200)) });
    marker.setDraw(track(T.shaft, t));
    viewer.setOverviewParams({
      opacity: track(T.overview, t) * (0.38 + 0.24 * smooth(d, 400, 6000)),
      hole: Math.max(det, net > 0 ? 1 : 0) * (1 - smooth(d, 2400, 5200)),
    });

    // Photo layer (DOM, S1) and ring.
    const c = cropAt(t);
    const photoA = track(T.photo, t);
    photoBox.style.opacity = photoA.toFixed(3);
    photoBox.style.visibility = photoA > 0.001 ? 'visible' : 'hidden';
    const [ox, oy, sc] = photoToScreen(c, 0, 0);
    img.style.transform = `translate(${ox.toFixed(2)}px, ${oy.toFixed(2)}px) scale(${sc.toFixed(5)})`;
    viewer.camera.updateMatrixWorld(true);
    const ringA = track(T.ring, t);
    const rg = drawRing(t, ringA);

    // Tag above the cover with a leader line down to the ring (never on the cover).
    const tagA = rg ? track(T.tag, t) : 0;
    tag.style.opacity = tagA.toFixed(3);
    lead.style.opacity = tagA.toFixed(3);
    if (rg && tagA > 0.001) {
      const tw = tag.offsetWidth;
      const th = tag.offsetHeight;
      const tx = Math.max(60 * vu, Math.min(W - tw - 60 * vu, rg.x - tw * 0.5));
      const ty = rg.top - th - 64 * vu + (1 - tagA) * 10 * vu;
      tag.style.transform = `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px)`;
      lead.setAttribute('x1', rg.x.toFixed(1));
      lead.setAttribute('x2', rg.x.toFixed(1));
      lead.setAttribute('y1', (ty + th + 2 * vu).toFixed(1));
      lead.setAttribute('y2', (rg.top - 10 * vu).toFixed(1));
      lead.style.strokeWidth = `${(2 * vu).toFixed(2)}px`;
    }
    credit.style.opacity = track(T.credit, t).toFixed(3);

    // Scrims and captions.
    vignette.style.opacity = track(T.vignette, t).toFixed(3);
    scrimTop.style.opacity = track(T.scrimTop, t).toFixed(3);
    scrimBottom.style.opacity = track(T.scrimBottom, t).toFixed(3);
    for (const cap of caps) {
      const a = fade(t, cap.t0, cap.t1);
      cap.el.style.opacity = a.toFixed(3);
      cap.el.style.transform = `translateY(${((1 - a) * 14 * vu).toFixed(1)}px)`;
      cap.el.style.visibility = a > 0.001 ? 'visible' : 'hidden';
    }

    // Counters (S5) and end card (S6).
    const C = TIMELINE.counters;
    const ca = fade(t, C.t0, C.t1);
    counters.style.opacity = ca.toFixed(3);
    counters.style.visibility = ca > 0.001 ? 'visible' : 'hidden';
    const cu = ease.out(THREE.MathUtils.clamp((t - C.t0) / (C.countUntil - C.t0), 0, 1));
    countN.textContent = fmtNum(Math.round(nPipes * cu));
    countKm.textContent = fmtNum(Math.round(km * cu));
    const E = TIMELINE.endCard;
    const ea = fade(t, E.t0, E.t1, 0.6);
    endCard.style.opacity = ea.toFixed(3);
    endCard.style.transform = `translateY(${((1 - ea) * 16 * vu).toFixed(1)}px)`;

    // 3D anchored labels: the shooting point (S2), the depth on the shaft (S4).
    placeLabels([
      { el: viewLabel, pos: street.eye, opacity: track(T.viewLabel, t), side: false, prefer: 'below', lead: 44 },
    ]);
    drawDimension(track(T.depthDim, t));

    // External hooks: run last, may override anything.
    for (const fn of hooks) fn(t, api);
    viewer.camera.updateMatrixWorld(true);
  }

  // -------------------------------------------------------------- API given to hooks
  const hooks = [];
  const api = {
    viewer, network, marker, buildings, meta,
    get scene() { return scene; },           // data/scene/ballon.json
    get regard() { return regard; },         // hero manhole {x, z, g, inv, ...}
    get photoPose() { return photoPose; },   // {eye, heading, pitch, roll, f, PW, PH}
    get street() { return street; },         // 3D street (street.js)
    layers: viewer.scene.userData.layers,    // THREE.Groups: overview, detail, buildings, markers, street
    setLayerOpacity: (name, a) => viewer.setLayerOpacity(name, a),
    track, cropAt, ease, camState,
    cameraAt: (t) => cameraAt(t),
    photoState: (t) => photoState(t),
    project: (v) => project(v),
    timeline: TIMELINE,
    vu, width: W, height: H,
  };

  // -------------------------------------------------------------- ready
  const ready = (async () => {
    const r = await fetch(`${base}/scene/ballon.json`);
    if (!r.ok) throw new Error('scene/ballon.json missing');
    scene = await r.json();
    await network.loadAround(scene.regard.x, scene.regard.z);
    regard = network.nearest(scene.regard.x, scene.regard.z, 3) || network.nearest(scene.regard.x, scene.regard.z);
    heroInfo = network.info(regard);
    marker.set(heroInfo);
    // Underground parts of the hero marker are drawn before the street, which then lets
    // them through as it turns to glass (street render order 6.15 and up).
    for (const o of [marker.pipes, marker.shaft, marker.bottom]) if (o) o.renderOrder = 5.5;
    const [lx, lz] = lonLatToWorld(3.0632, 50.6372); // Lille, Grand Place
    const [xmin, zmin, xmax, zmax] = meta.bbox_local;
    anchors.regard = new THREE.Vector3(regard.x, regard.g, regard.z);
    anchors.C = anchors.regard.clone();
    anchors.lille = new THREE.Vector3(lx, network.heightAt(lx, lz) ?? 20, lz);
    anchors.mel = new THREE.Vector3((xmin + xmax) / 2, meta.overview?.y ?? 20, (zmin + zmax) / 2);
    const pose = await fetch(`${base}/${TIMELINE.photoPoseFile}`).then((q) => {
      if (!q.ok) throw new Error(`${TIMELINE.photoPoseFile} missing`);
      return q.json();
    });
    photoPose = computePhotoPose(pose);
    anchors.E = photoPose.eye.clone();
    const f = forwardFrom(photoPose.heading, 0);
    basis.fh.set(f.x, 0, f.z).normalize();
    basis.rt.set(-basis.fh.z, 0, basis.fh.x);

    street = await createStreet(viewer, {
      base, lite: false, projection: true, photoFile: scene.photo.file,
      shaftDepth: heroInfo.depth, slideDir: [basis.rt.x, basis.rt.z],
    });
    street.set({ lineScale: vu });
    anchors.C.y = street.cover.y;
    const RN = 120;
    for (let k = 0; k <= RN; k++) {
      // Start at the far side of the ring, clockwise seen from above.
      const a = Math.atan2(basis.fh.z, basis.fh.x) + (k / RN) * Math.PI * 2;
      const x = street.cover.x + 0.5 * Math.cos(a);
      const z = street.cover.z + 0.5 * Math.sin(a);
      ringPts.push(new THREE.Vector3(x, street.heightAt(x, z) + 0.02, z));
    }
    buildShots();

    // Texts that depend on the scene.
    const type = heroInfo.type || scene.regard.type || 'U';
    buildCaptions(type);
    $('.v-tag-title').textContent = `Regard du ${TYPE_NETWORK[type]} (données MEL)`;
    $('.v-tag b i').style.background = TYPE_COLOR[type];
    $('.v-tag b i').style.boxShadow = `0 0 calc(12 * var(--vu)) ${TYPE_COLOR[type]}`;
    $('.v-tag-sub').innerHTML = `à <span class="num">${fmtNum(scene.regard.dist_to_photo_m, 1)}${NBSP}m</span> du point de prise de vue`;
    credit.textContent = scene.photo.credit || '';
    $('.v-dim-val').textContent = `≈${NBSP}${fmtNum(heroInfo.depth, 1)}${NBSP}m`;
    viewLabel = document.createElement('div');
    viewLabel.className = 'v-lbl side v-lbl-text';
    viewLabel.textContent = 'Point de prise de vue';
    labelsBox.append(viewLabel);

    // Photo and buildings (buildings are optional: the video works without them).
    img.src = `${base}/${scene.photo.file}`;
    await img.decode();
    img.style.width = `${img.naturalWidth}px`;
    img.style.height = `${img.naturalHeight}px`;
    await buildings.load(regard.x, regard.z, 420).catch(() => 0);
    // Every face used by the captions, loaded now (a face first used mid-video would load late).
    await Promise.all(['400 16px "IBM Plex Sans"', '600 16px "IBM Plex Sans"', '400 16px "IBM Plex Mono"',
      '600 16px "IBM Plex Mono"'].map((f) => document.fonts.load(f, 'Aé0').catch(() => null)));
    await document.fonts.ready;
    apply(0);
    viewer.render();
    await rafTwice();
    return true;
  })();

  let queue = Promise.resolve();
  const seek = (t) => {
    queue = queue.then(async () => {
      await ready;
      apply(Math.max(0, Math.min(TIMELINE.duration, Number(t) || 0)));
      viewer.render();
      await rafTwice();
    });
    return queue;
  };

  window.__video = {
    ready,
    seek,
    get duration() { return TIMELINE.duration; },
    fps: FPS,
    api,
    addHook: (fn) => { hooks.push(fn); },
    get labels() { return lastLabels; },
    get calib() {
      return photoPose ? {
        eye: photoPose.eye.toArray().map((v) => Math.round(v * 100) / 100),
        heading: photoPose.heading, pitch: photoPose.pitch, focal_px: Math.round(photoPose.f),
        source: photoPose.source,
      } : null;
    },
  };
}
