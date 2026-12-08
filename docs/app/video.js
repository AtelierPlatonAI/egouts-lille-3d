// Video mode (?video=1&w=1080&h=1350): deterministic rendering for a headless capture script.
//
//   window.__video = {
//     ready: Promise,          resolves when data, tiles, buildings, photo and fonts are loaded
//     seek(t): Promise,        applies time t (s) and resolves once the frame is rendered and painted
//     duration, fps,
//     addHook(fn),             fn(t, api) runs inside every seek, after the timeline, before rendering
//     api,                     see makeApi() below (viewer, layers, camera helpers, data)
//     calib, labels            debug read-outs (photo pose actually used, last label placement)
//   }
//
// Nothing depends on the wall clock or on randomness: every value is a function of t.
//
// Generic primitives, all driven by the TIMELINE object below (plain numbers, easy to edit):
//   - camera keys: orbit keys or the exact photo camera (with the current photo crop), eased;
//   - tracks: [t, value] pairs for any opacity or progress; "layer:<name>" tracks drive
//     viewer.setLayerOpacity(name, v) for the scene layers (overview, detail, buildings, markers,
//     street: the 3D street hook of contract section 8, an empty THREE.Group in scene.userData.layers);
//   - photo layer (DOM) with crop and push-in, ring drawn around a photo point, tag;
//   - photo to 3D crossfade: the 3D camera reproduces the photo pose and the same crop;
//   - hero manhole: pulse ring, shaft drawn downwards, connected pipes; network reveal radius;
//   - 3D-anchored labels with collision avoidance, captions on scrims, counters, legend, end card.
//
// NOTE: this TIMELINE follows storyboard v1 (40 s). Storyboard v2 (45 s, 3D street, cover opening)
// is to be written by the video worker on top of these primitives.

import * as THREE from 'three';
import { camState, lerpCam, ease, forwardFrom, shared } from './scene.js';
import { fmtNum, NBSP, TYPE_NETWORK, TYPE_LABEL, TYPE_COLOR } from './ui.js';
import { lonLatToWorld } from './geo.js';

export const SITE_URL = 'https://atelierplatonai.github.io/egouts-lille-3d/';
export const FPS = 30;

// ------------------------------------------------------------------ photo to 3D calibration
// If TIMELINE.photoPoseFile is set (street/photo_pose.json, contract section 8) it is used as is
// (position, yaw_deg = compass bearing, pitch_deg + = up, roll_deg, vfov_deg; distortion ignored
// by the DOM photo layer). Otherwise: null = take the value from scene/ballon.json. The metadata pitch (pitch_deg, -12.2) does not
// match the image (the horizon is below the image center): pitch_deg_from_horizon is used.
// With fitCover, the camera is moved within the GPS error so that the regard projects exactly
// on coverPx: the cover and the 3D ring always coincide, whatever the remaining error.
export const CALIB = {
  vfovDeg: null,      // vertical field of view of the full photo
  pitchDeg: null,     // optical axis elevation (+ = up)
  headingDeg: null,   // optical axis bearing
  rollDeg: 0,
  height: null,       // camera height above the street (m)
  coverPx: [1203, 1862], // cover center on the 2448x2048 photo
  fitCover: true,
};

// ------------------------------------------------------------------ storyboard
// crop: photo crop window [t, cx, cy, h] in photo pixels (width = h * output aspect).
// camera: keys { t, photo: true } (exact photo camera with the current crop) or orbit keys
//   { t, target: 'regard' | 'lille' | 'mel' | [x, y, z], dy, dist, heading, pitch, fov, ease }.
//   heading: compass bearing of the view (deg), pitch: view elevation (deg, - = down).
// tracks: [t, value] pairs, eased between keys.
// captions: { t0, t1, where: 'top' | 'bottom', html } with soft fades.
export const TIMELINE = {
  duration: 40,
  // Calibrated photo pose (contract section 8). null = use scene/ballon.json + CALIB. Set to
  // 'street/photo_pose.json' once that file exists (an absent file would log a 404 in the console).
  photoPoseFile: null,
  crop: [
    [0.0, 1210, 1024, 2048],
    [4.5, 1205, 1190, 1660],
    [8.0, 1203, 1420, 1260],
    [10.5, 1203, 1540, 1010],
    [12.0, 1203, 1540, 1010],
  ],
  camera: [
    { t: 0, photo: true },
    { t: 12, photo: true },
    { t: 15.4, target: 'regard', dy: -0.8, dist: 7, heading: 150, pitch: -5, fov: 56 },
    { t: 21.8, target: 'regard', dy: -1.0, dist: 36, heading: 210, pitch: -32, fov: 52, ease: 'inOutSine' },
    { t: 23.9, target: 'regard', dy: 0, dist: 120, heading: 216, pitch: -42, fov: 45 },
    { t: 26.9, target: 'regard', dy: 0, dist: 900, heading: 222, pitch: -48, fov: 45 },
    { t: 29.9, target: 'lille', dy: 0, dist: 8200, heading: 228, pitch: -52, fov: 42, shiftY: -0.14 },
    { t: 33.0, target: 'mel', dy: 0, dist: 64000, heading: 232, pitch: -55, fov: 40, shiftY: -0.36 },
    { t: 40, target: 'mel', dy: 0, dist: 60000, heading: 238, pitch: -56, fov: 40, shiftY: -0.36, ease: 'linear' },
  ],
  tracks: {
    photo: [[0, 1], [8.6, 1], [10.2, 0]],                 // photo layer opacity
    ring: [[4.6, 0], [5.6, 1]],                           // ring drawing progress
    ringFade: [[4.6, 1], [8.8, 1], [9.8, 0]],             // ring opacity
    tag: [[5.3, 0], [5.8, 1], [8.0, 1], [8.5, 0]],        // tag next to the cover
    'layer:street': [[0, 0]],                             // 3D street hook (section 8), off in v1
    credit: [[0.3, 0], [0.8, 1], [7.6, 1], [8.1, 0]],
    glass: [[8.4, 0], [10.2, 1], [26, 1], [28, 0.7]],
    buildings: [[8.4, 0], [10.4, 1]],
    hero: [[8.8, 0], [9.8, 1]],                           // hero ring, pulse and pipes
    heroPipes: [[9.4, 0], [10.6, 1]],
    shaft: [[10.0, 0], [11.4, 1]],                        // shaft drawing (0..1)
    heroLabel: [[11.0, 0], [11.5, 1], [21.4, 1], [22.0, 0]],
    reveal: [[11.6, 2], [16.0, 25], [20.5, 110], [24.5, 400], [27.5, 1500]], // network reveal radius (m)
    network: [[11.6, 0], [12.4, 1]],                      // detail network opacity
    neighbors: [[17.0, 0], [17.6, 1], [21.4, 1], [22.0, 0]],
    overview: [[0, 0], [22.6, 0], [26.5, 1]],
    scrimTop: [[0, 1], [7.8, 1], [8.4, 0], [12.6, 0], [13.2, 1], [40, 1]],
    scrimBottom: [[0, 0.5], [7.8, 0.5], [8.4, 0], [30.8, 0], [31.4, 1], [40, 1]],
  },
  captions: [
    { t0: 0.4, t1: 4.3, where: 'top', html: 'Lille, rue du Ballon.<br>Une plaque d\'égout.' },
    { t0: 13.0, t1: 21.4, where: 'top', html: 'Ce qui part de cette plaque' },
    { t0: 22.5, t1: 25.2, where: 'top', kicker: 'Échelle', html: 'La rue' },
    { t0: 25.4, t1: 28.1, where: 'top', kicker: 'Échelle', html: `Le quartier <span class="num">(500${NBSP}m)</span>` },
    { t0: 28.3, t1: 31.0, where: 'top', kicker: 'Échelle', html: `Lille <span class="num">(5${NBSP}km)</span>` },
    { t0: 31.2, t1: 34.1, where: 'top', kicker: 'Échelle', html: `La métropole <span class="num">(35${NBSP}km)</span>` },
  ],
  counters: { t0: 31.2, t1: 34.1, countUntil: 33.0, where: 'bottom' },
  endCard: { t0: 34.3, t1: 40.5 },
};

// ------------------------------------------------------------------ helpers
const EASES = { inOut: ease.inOut, inOutSine: ease.inOutSine, linear: ease.linear, out: ease.out, in: ease.in };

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
      <ellipse class="v-ring-halo"/>
      <ellipse class="v-ring" pathLength="1"/>
    </svg>
    <div class="v-scrim-top"></div>
    <div class="v-scrim-bottom"></div>
    <div class="v-labels"></div>
    <div class="v-tag"><b><i></i><span class="v-tag-title"></span></b><span class="v-tag-sub"></span></div>
    <div class="v-credit"></div>
    <div class="v-caps"></div>
    <div class="v-cap bottom v-counters"></div>
    <div class="v-end"></div>`;
  const $ = (s) => layer.querySelector(s);
  const photoBox = $('.v-photo');
  const img = $('.v-photo img');
  const ring = $('.v-ring');
  const halo = $('.v-ring-halo');
  const tag = $('.v-tag');
  const credit = $('.v-credit');
  const scrimTop = $('.v-scrim-top');
  const scrimBottom = $('.v-scrim-bottom');
  const labelsBox = $('.v-labels');
  const counters = $('.v-counters');
  const endCard = $('.v-end');

  const caps = TIMELINE.captions.map((c) => {
    const el = document.createElement('div');
    el.className = `v-cap ${c.where}`;
    el.innerHTML = (c.kicker ? `<span class="v-kicker">${c.kicker}</span><br>` : '') + c.html;
    $('.v-caps').appendChild(el);
    return { ...c, el };
  });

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
    <div class="v-end-src">Données ouvertes : MEL (réseau), IGN (altitude, bâtiments), Panoramax (photo). Licence Ouverte 2.0.</div>
    <div class="v-end-url">${SITE_URL.replace(/^https:\/\//, '').replace(/\/$/, '')}</div>`;

  // -------------------------------------------------------------- state resolved at ready
  let scene = null;
  let regard = null;       // manhole object
  let heroInfo = null;
  let photoPose = null;    // { eye, heading, pitch, roll, f, W, H }
  const neighborEls = [];
  let neighbors = [];
  let heroLabel = null;
  const anchors = {};

  function computePhotoPose(calibrated) {
    if (calibrated && Array.isArray(calibrated.position)) {
      const [PW, PH] = calibrated.image_size || scene.photo.size_px || [2448, 2048];
      const f = (PH / 2) / Math.tan((calibrated.vfov_deg * Math.PI) / 360);
      return {
        eye: new THREE.Vector3(...calibrated.position),
        heading: calibrated.yaw_deg, pitch: calibrated.pitch_deg, roll: calibrated.roll_deg || 0,
        f, PW, PH, moved: 0, source: 'street/photo_pose.json',
      };
    }
    const cam = scene.camera;
    const [PW, PH] = scene.photo.size_px || [2448, 2048];
    const vfov = CALIB.vfovDeg ?? cam.vfov_deg ?? 64;
    const pitch = CALIB.pitchDeg ?? cam.pitch_deg_from_horizon ?? -(cam.pitch_deg ?? 0);
    const heading = CALIB.headingDeg ?? cam.azimuth_deg;
    const roll = CALIB.rollDeg ?? 0;
    const height = CALIB.height ?? cam.height ?? 2.3;
    const f = (PH / 2) / Math.tan((vfov * Math.PI) / 360);
    const eyeY = (cam.y_ground ?? regard.g) + height;
    let eye = new THREE.Vector3(cam.x, eyeY, cam.z);
    let moved = 0;
    if (CALIB.fitCover) {
      const [u, v] = CALIB.coverPx || scene.photo.cover_px_approx;
      const fwd = forwardFrom(heading, pitch);
      const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
      const up = new THREE.Vector3().crossVectors(right, fwd).normalize();
      const d = fwd.clone()
        .addScaledVector(right, (u - PW / 2) / f)
        .addScaledVector(up, -(v - PH / 2) / f);
      const R = new THREE.Vector3(regard.x, regard.g, regard.z);
      if (d.y < -1e-3) {
        const s = (R.y - eyeY) / d.y;
        const fitted = R.clone().addScaledVector(d, -s);
        moved = Math.hypot(fitted.x - cam.x, fitted.z - cam.z);
        eye = fitted;
      }
    }
    return { eye, heading, pitch, roll, f, PW, PH, moved, source: 'scene/ballon.json' };
  }

  function photoState(t) {
    const c = cropAt(t);
    const p = photoPose;
    const w = c.h * aspect;
    const fwd = forwardFrom(p.heading, p.pitch);
    const R = new THREE.Vector3(regard.x, regard.g, regard.z);
    const D = Math.max(2, R.clone().sub(p.eye).dot(fwd));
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

  function keyState(k, t) {
    if (k.photo) return photoState(t);
    let tg;
    if (Array.isArray(k.target)) tg = new THREE.Vector3(...k.target);
    else tg = anchors[k.target].clone();
    tg.y += k.dy || 0;
    return camState({ target: tg, dist: k.dist, heading: k.heading, pitch: k.pitch, fov: k.fov ?? 45, shiftY: k.shiftY ?? 0 });
  }

  function cameraAt(t) {
    const keys = TIMELINE.camera;
    if (t <= keys[0].t) return keyState(keys[0], t);
    for (let i = 0; i < keys.length - 1; i++) {
      const a = keys[i];
      const b = keys[i + 1];
      if (t <= b.t) {
        if (a.photo && b.photo) return photoState(t);
        const u = (t - a.t) / (b.t - a.t);
        const e = (EASES[b.ease] || ease.inOut)(u);
        return lerpCam(keyState(a, a.t), keyState(b, b.t), e);
      }
    }
    return keyState(keys[keys.length - 1], t);
  }

  // Photo pixel to output pixel for the crop at time t.
  function photoToScreen(c, u, v) {
    const s = H / c.h;
    const x0 = c.cx - (c.h * aspect) / 2;
    const y0 = c.cy - c.h / 2;
    return [(u - x0) * s, (v - y0) * s, s];
  }

  function project(p) {
    const v = p.clone().project(viewer.camera);
    return { x: (v.x * 0.5 + 0.5) * W, y: (-v.y * 0.5 + 0.5) * H, ok: v.z < 1 && v.z > -1 };
  }

  // Place 3D-anchored labels; a label that would overlap one already placed is hidden.
  let lastLabels = [];
  function placeLabels(list) {
    lastLabels = [];
    const placed = [];
    const fits = (b) => b[0] > 20 * vu && b[2] < W - 20 * vu && b[1] > 40 * vu && b[3] < H - 30 * vu;
    const free = (b) => !placed.some((q) => b[0] < q[2] && b[2] > q[0] && b[1] < q[3] && b[3] > q[1]);
    for (const { el, pos, opacity, side } of list) {
      const p = project(pos);
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const lead = 46 * vu;
      // Candidate placements: side labels go right of the anchor, else left; others above.
      const cands = side
        ? [
          { box: [p.x - 6 * vu, p.y - h / 2 - 12 * vu, p.x + lead + w + 12 * vu, p.y + h / 2 + 12 * vu], x: p.x + lead, flip: false },
          { box: [p.x - lead - w - 12 * vu, p.y - h / 2 - 12 * vu, p.x + 6 * vu, p.y + h / 2 + 12 * vu], x: p.x - lead - w, flip: true },
        ]
        : [{ box: [p.x - w / 2 - 12 * vu, p.y - h - 40 * vu, p.x + w / 2 + 12 * vu, p.y + 6 * vu], x: p.x }];
      const c = cands.find((k) => fits(k.box) && free(k.box));
      lastLabels.push({ p, w, h, ok: !!c, opacity });
      if (!p.ok || opacity < 0.01 || !c) { el.style.opacity = '0'; continue; }
      placed.push(c.box);
      el.style.opacity = opacity.toFixed(3);
      if (side) {
        el.classList.toggle('flip', c.flip);
        el.style.transform = `translate(${c.x.toFixed(1)}px, ${p.y.toFixed(1)}px) translate(0, -50%)`;
      } else {
        el.style.transform = `translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px) translate(-50%, -100%)`;
      }
    }
  }

  // -------------------------------------------------------------- apply time t
  function apply(t) {
    const T = TIMELINE.tracks;
    shared.uTime.value = t;

    // Camera.
    const s = cameraAt(t);
    viewer.applyState(s);
    const d = s.dist;

    // 3D layers.
    const det = track(T.network, t) * (1 - smooth(d, 2400, 5200));
    const revealR = track(T.reveal, t);
    shared.uReveal.value.set(regard.x, regard.z, revealR, Math.max(1.5, revealR * 0.25));
    network.setOpacity({
      pipes: det,
      rings: track(T.network, t) * (1 - smooth(d, 650, 1500)),
      shafts: track(T.network, t) * (1 - smooth(d, 500, 1200)),
      ground: track(T.glass, t) * (1 - smooth(d, 1900, 4200)),
    });
    network.group.visible = true;
    buildings.setOpacity(track(T.buildings, t) * (1 - smooth(d, 1000, 2600)));
    const heroA = track(T.hero, t) * (1 - smooth(d, 900, 2200));
    marker.setOpacity({ all: heroA, pipes: track(T.heroPipes, t) * (1 - smooth(d, 2400, 5200)) });
    marker.setDraw(track(T.shaft, t));
    viewer.setOverviewParams({
      opacity: track(T.overview, t) * (0.38 + 0.24 * smooth(d, 400, 6000)),
      hole: Math.max(det, track(T.network, t) > 0 ? 1 : 0) * (1 - smooth(d, 2400, 5200)),
    });

    // Generic layer tracks: "layer:<name>" drives viewer.setLayerOpacity(name, v).
    for (const [name, keys] of Object.entries(T)) {
      if (name.startsWith('layer:')) viewer.setLayerOpacity(name.slice(6), track(keys, t));
    }

    // Photo layer and ring.
    const c = cropAt(t);
    const photoA = track(T.photo, t);
    photoBox.style.opacity = photoA.toFixed(3);
    photoBox.style.visibility = photoA > 0.001 ? 'visible' : 'hidden';
    const [ox, oy, sc] = photoToScreen(c, 0, 0);
    img.style.transform = `translate(${ox.toFixed(2)}px, ${oy.toFixed(2)}px) scale(${sc.toFixed(5)})`;
    const [cu, cv] = CALIB.coverPx || scene.photo.cover_px_approx;
    const [rx, ry] = photoToScreen(c, cu, cv);
    const rr = 150 * sc;
    const ringA = track(T.ringFade, t) * (track(T.ring, t) > 0 ? 1 : 0);
    for (const e of [ring, halo]) {
      e.setAttribute('cx', rx.toFixed(1));
      e.setAttribute('cy', ry.toFixed(1));
      e.setAttribute('rx', rr.toFixed(1));
      e.setAttribute('ry', (rr * 0.42).toFixed(1));
      e.style.opacity = ringA.toFixed(3);
    }
    ring.style.strokeWidth = `${(4.5 * vu).toFixed(2)}px`;
    ring.style.strokeDasharray = '1 1';
    ring.style.strokeDashoffset = (1 - track(T.ring, t)).toFixed(4);
    halo.style.strokeWidth = `${(16 * vu).toFixed(2)}px`;
    halo.style.opacity = (ringA * track(T.ring, t)).toFixed(3);

    // Tag above the cover (never on it).
    const tagA = track(T.tag, t);
    tag.style.opacity = tagA.toFixed(3);
    const tw = tag.offsetWidth;
    const tx = Math.max(60 * vu, Math.min(W - tw - 60 * vu, rx - tw * 0.5));
    const ty = ry - rr * 0.42 - tag.offsetHeight - 54 * vu;
    tag.style.transform = `translate(${tx.toFixed(1)}px, ${(ty + (1 - tagA) * 10 * vu).toFixed(1)}px)`;
    credit.style.opacity = track(T.credit, t).toFixed(3);

    // Scrims and captions.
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
    const cu2 = ease.out(THREE.MathUtils.clamp((t - C.t0) / (C.countUntil - C.t0), 0, 1));
    countN.textContent = fmtNum(Math.round(nPipes * cu2));
    countKm.textContent = fmtNum(Math.round(km * cu2));
    const E = TIMELINE.endCard;
    const ea = fade(t, E.t0, E.t1, 0.6);
    endCard.style.opacity = ea.toFixed(3);
    endCard.style.transform = `translateY(${((1 - ea) * 16 * vu).toFixed(1)}px)`;

    // 3D anchored labels.
    viewer.camera.updateMatrixWorld(true);
    const na = track(T.neighbors, t);
    placeLabels([
      { el: heroLabel, pos: new THREE.Vector3(regard.x, regard.g - 0.2, regard.z), opacity: track(T.heroLabel, t), side: true },
      ...neighbors.map((m, k) => ({ el: neighborEls[k], pos: new THREE.Vector3(m.x, m.g + 0.3, m.z), opacity: na })),
    ]);

    // External hooks (for example the 3D street module): run last, may override anything.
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
    layers: viewer.scene.userData.layers,    // THREE.Groups: overview, detail, buildings, markers, street
    setLayerOpacity: (name, a) => viewer.setLayerOpacity(name, a),
    track, cropAt, ease, lerpCam, camState,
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
    const [lx, lz] = lonLatToWorld(3.0632, 50.6372); // Lille, Grand Place
    const [xmin, zmin, xmax, zmax] = meta.bbox_local;
    anchors.regard = new THREE.Vector3(regard.x, regard.g, regard.z);
    anchors.lille = new THREE.Vector3(lx, network.heightAt(lx, lz) ?? 20, lz);
    anchors.mel = new THREE.Vector3((xmin + xmax) / 2, meta.overview?.y ?? 20, (zmin + zmax) / 2);
    const calibrated = TIMELINE.photoPoseFile
      ? await fetch(`${base}/${TIMELINE.photoPoseFile}`).then((q) => (q.ok ? q.json() : null)).catch(() => null)
      : null;
    photoPose = computePhotoPose(calibrated);

    // Texts that depend on the scene.
    const type = heroInfo.type || scene.regard.type || 'U';
    $('.v-tag-title').textContent = `Regard du ${TYPE_NETWORK[type]} (données MEL)`;
    $('.v-tag b i').style.background = TYPE_COLOR[type];
    $('.v-tag b i').style.boxShadow = `0 0 calc(12 * var(--vu)) ${TYPE_COLOR[type]}`;
    $('.v-tag-sub').innerHTML = `à <span class="num">${fmtNum(scene.regard.dist_to_photo_m, 1)}${NBSP}m</span> du point de prise de vue`;
    credit.textContent = scene.photo.credit || '';
    heroLabel = document.createElement('div');
    heroLabel.className = 'v-lbl hero side';
    heroLabel.style.setProperty('--lead', '46');
    heroLabel.innerHTML = `≈${NBSP}${fmtNum(heroInfo.depth, 1)}${NBSP}m<small class="block">sous la chaussée (estimé)</small>`;
    labelsBox.appendChild(heroLabel);
    neighbors = network.neighbors(regard, 4);
    neighbors.forEach((m) => {
      const el = document.createElement('div');
      el.className = 'v-lbl';
      el.innerHTML = `≈${NBSP}${fmtNum(m.g - m.inv, 1)}${NBSP}m`;
      labelsBox.appendChild(el);
      neighborEls.push(el);
    });

    // Photo and buildings (buildings are optional: the video works without them).
    img.src = `${base}/${scene.photo.file}`;
    await img.decode();
    img.style.width = `${img.naturalWidth}px`;
    img.style.height = `${img.naturalHeight}px`;
    await buildings.load(regard.x, regard.z, 420).catch(() => 0);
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
        moved_m: Math.round(photoPose.moved * 100) / 100,
        heading: photoPose.heading, pitch: photoPose.pitch, focal_px: Math.round(photoPose.f),
        source: photoPose.source,
      } : null;
    },
  };
}
