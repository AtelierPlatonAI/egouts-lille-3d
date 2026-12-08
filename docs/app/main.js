// Entry point: reads URL options, loads data, wires the interface and the render loop.
//   ?data=data-mock   data folder (default "data")
//   ?lite=1 / ?full=1 force the light (phone) or full mode
//   ?video=1&w=1080&h=1350   video capture mode (see video.js)

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createViewer, camState, shared } from './scene.js';
import { Network, Marker } from './tiles.js';
import { Buildings } from './buildings.js';
import { UI, findMae, fmtNum, NBSP } from './ui.js';
import { lonLatToWorld, l93ToWorld } from './geo.js';

const params = new URLSearchParams(location.search);
const VIDEO = params.get('video') === '1';
const dataParam = params.get('data') || 'data';
const BASE = /^[A-Za-z0-9_-]+$/.test(dataParam) ? dataParam : 'data';
const COARSE = matchMedia('(pointer: coarse)').matches;
const LITE = params.get('lite') === '1' ? true
  : params.get('full') === '1' ? false
    : VIDEO ? false : (COARSE || window.innerWidth < 700);
const REDUCED = !VIDEO && matchMedia('(prefers-reduced-motion: reduce)').matches;
const BUILDINGS_R = LITE ? 250 : 350;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const smooth = (x, a, b) => THREE.MathUtils.smoothstep(x, a, b);

async function fetchJSON(url, optional = false) {
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    return await r.json();
  } catch (e) {
    if (optional) return null;
    throw e;
  }
}

function overviewState(meta, viewer) {
  const [xmin, zmin, xmax, zmax] = meta.bbox_local;
  const cx = (xmin + xmax) / 2;
  const cz = (zmin + zmax) / 2;
  const span = Math.max(xmax - xmin, zmax - zmin);
  const fov = 40;
  const aspect = viewer.width / viewer.height;
  const half = Math.min(fov / 2, (Math.atan(Math.tan((fov / 2) * Math.PI / 180) * aspect) * 180) / Math.PI);
  const dist = (span * 0.5) / Math.tan(half * Math.PI / 180) * (aspect < 1 ? 1.32 : 1.08);
  return camState({ target: new THREE.Vector3(cx, meta.overview?.y ?? 20, cz), dist, heading: 12, pitch: -52, fov });
}

async function main() {
  if (VIDEO) document.body.classList.add('video-mode');
  const vw = clamp(parseInt(params.get('w'), 10) || 1080, 200, 4096);
  const vh = clamp(parseInt(params.get('h'), 10) || 1350, 200, 4096);

  // UI handlers are filled once the scene exists.
  const handlers = {};
  const ui = new UI(new Proxy(handlers, { get: (o, k) => o[k] || (() => {}) }));

  const canvas = document.getElementById('view');
  let viewer;
  try {
    viewer = createViewer({
      canvas, lite: LITE, video: VIDEO,
      width: VIDEO ? vw : window.innerWidth,
      height: VIDEO ? vh : window.innerHeight,
    });
  } catch (e) {
    ui.showFatal('3D indisponible', 'Ce navigateur ne permet pas l\'affichage 3D (WebGL). Essayez un navigateur récent.', { lite: false });
    return;
  }
  if (VIDEO) {
    const stage = document.getElementById('stage');
    stage.style.width = `${vw}px`;
    stage.style.height = `${vh}px`;
    document.documentElement.style.setProperty('--vu', `${vh / 1350}px`);
  }

  // Context loss: wait a moment (the browser often restores it), then explain clearly.
  let lostTimer = null;
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    if (VIDEO) return;
    clearTimeout(lostTimer);
    lostTimer = setTimeout(() => ui.showFatal(
      'L\'affichage 3D s\'est arrêté',
      'Le téléphone a manqué de mémoire graphique. Rechargez la page ; si cela recommence, passez en mode léger.',
      { lite: !LITE },
    ), 1500);
  });
  canvas.addEventListener('webglcontextrestored', () => {
    clearTimeout(lostTimer);
    document.getElementById('fatal').hidden = true;
  });

  let meta;
  try {
    meta = await fetchJSON(`${BASE}/meta.json`);
  } catch (e) {
    ui.showFatal('Données indisponibles', 'Les données du réseau n\'ont pas pu être chargées. Vérifiez la connexion puis rechargez.', { lite: false });
    return;
  }
  const [ovBuf, validation] = await Promise.all([
    fetch(`${BASE}/${meta.overview?.file || 'overview.bin'}`).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null),
    fetchJSON(`${BASE}/validation.json`, true),
  ]);
  if (ovBuf) viewer.setOverview(meta, ovBuf);
  const mae = findMae(validation);

  const network = new Network(viewer, BASE, meta, { lite: LITE });
  const marker = new Marker(viewer);
  const buildings = new Buildings(viewer, { heightAt: (x, z) => network.heightAt(x, z) });
  try {
    await network.init();
  } catch (e) {
    ui.showFatal('Données indisponibles', 'L\'index des tuiles du réseau est introuvable.', { lite: false });
    return;
  }

  if (params.get('debug') === '1') window.__app = { viewer, network, marker, buildings, shared, THREE };
  if (VIDEO) {
    const { setupVideo } = await import('./video.js');
    setupVideo({ viewer, network, marker, buildings, meta, mae, validation, base: BASE, width: vw, height: vh });
    return;
  }

  // ---------------------------------------------------------------- interactive mode
  ui.setStats(meta);
  ui.fillAbout(meta, validation);

  const controls = new OrbitControls(viewer.camera, canvas);
  viewer.controls = controls;
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.screenSpacePanning = false;
  controls.zoomToCursor = true;
  controls.minDistance = 6;
  controls.maxDistance = 90000;
  controls.maxPolarAngle = Math.PI * 0.47;
  controls.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE };
  controls.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_ROTATE };
  controls.autoRotate = !REDUCED;
  controls.autoRotateSpeed = -0.35;
  controls.keys = { LEFT: 'ArrowLeft', UP: 'ArrowUp', RIGHT: 'ArrowRight', BOTTOM: 'ArrowDown' };
  controls.listenToKeyEvents(window);

  // Keep the target in the free part of the screen: right of the dock (and left of the card)
  // on wide screens, above the dock or the card sheet on phones.
  const offsetGoal = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const cardOpen = document.body.classList.contains('card-open');
    if (w >= 700) {
      const left = Math.min(420, w * 0.3);
      const right = cardOpen ? w - 380 : w;
      return { x: (left + right) / 2 - w / 2, y: 0 };
    }
    const sheet = cardOpen ? (document.getElementById('card').offsetHeight + 60) : 250;
    return { x: 0, y: Math.min(h * 0.32, sheet / 2) };
  };
  const layout = () => {
    viewer.screenOffset = offsetGoal();
    viewer.resize(window.innerWidth, window.innerHeight);
  };
  layout();
  const start = overviewState(meta, viewer);
  viewer.applyState(start);
  controls.target.copy(start.target);
  controls.update();

  let idle = true;
  controls.addEventListener('start', () => {
    if (idle) { idle = false; controls.autoRotate = false; }
  });
  window.addEventListener('resize', layout);

  // ---------------------------------------------------------------- state
  let here = null;           // {x, z, label, kind}
  let selected = null;
  let reveal = null;         // {t0, x, z}
  let detailOn = 0;

  const groundY = (x, z) => network.heightAt(x, z) ?? 22;

  function placeLabel() {
    viewer.labels.remove('here');
    if (!here || here.kind === 'photo') return;
    const y = groundY(here.x, here.z);
    viewer.labels.set('here', {
      pos: new THREE.Vector3(here.x, y, here.z),
      html: here.label,
      cls: 'lbl lbl-place',
    });
  }

  function distanceCtx(m) {
    if (!here) return null;
    const d = Math.hypot(m.x - here.x, m.z - here.z);
    const label = here.kind === 'me' ? 'Distance à vous' : here.kind === 'photo' ? 'Distance à la photo' : 'Distance à l\'adresse';
    return { m: d, label };
  }

  function select(m, extra = {}) {
    selected = m;
    if (!m) {
      marker.set(null);
      viewer.labels.remove('sel');
      ui.hideCard();
      return;
    }
    const info = network.info(m);
    marker.set(info);
    marker.setDraw(1);
    marker.setOpacity({ all: 1, pipes: 1 });
    viewer.labels.set('sel', {
      pos: new THREE.Vector3(m.x, m.g, m.z),
      html: `≈${NBSP}${fmtNum(info.depth, 1)}${NBSP}m<small>estimé</small>`,
      cls: 'lbl lbl-depth right',
      anchor: 'right',
    });
    ui.showCard(info, { distance: distanceCtx(m), mae, cap: meta.params?.DEPTH_CAP, ...extra });
  }

  handlers.onCloseCard = () => select(null);
  handlers.onTypeToggle = (t, on) => viewer.setTypeVisible(t, on);
  handlers.onNorth = () => {
    const s = camState(viewer.state);
    s.heading = 0;
    viewer.flyTo(s, { duration: REDUCED ? 0.3 : 1.0, arc: 0 });
  };

  async function goTo(x, z, { label, kind, dist = 210, heading = null, pitch = -42 } = {}) {
    if (!network.hasDataNear(x, z)) {
      ui.toast('Ce lieu est hors de la métropole lilloise : le réseau publié par la MEL ne le couvre pas.', 5200);
      return false;
    }
    idle = false;
    controls.autoRotate = false;
    select(null);
    here = { x, z, label, kind };
    viewer.labels.remove('here');
    const load = network.loadAround(x, z);
    const target = new THREE.Vector3(x, groundY(x, z), z);
    const s = camState({ target, dist, heading: heading ?? viewer.state.heading, pitch, fov: 45 });
    const fly = viewer.flyTo(s, { duration: REDUCED ? 0.6 : 3.4 });
    try {
      await load;
    } catch (e) {
      ui.toast('Les canalisations de ce secteur n\'ont pas pu être chargées.');
    }
    detailOn = 1;
    const tStart = Math.max(performance.now(), (viewer.flight ? viewer.flight.t0 + viewer.flight.dur * 0.55 : 0));
    reveal = { t0: tStart, x, z };
    shared.uReveal.value.set(x, z, 0, 70);
    target.y = groundY(x, z);
    if (viewer.flight) viewer.flight.to.target.y = target.y;
    placeLabel();
    buildings.load(x, z, BUILDINGS_R).catch(() => {
      ui.toast('Bâtiments IGN indisponibles pour le moment. Le réseau reste affiché.');
    });
    await fly;
    return true;
  }

  handlers.onPlace = async (it) => {
    let x;
    let z;
    if (Number.isFinite(it.x) && Number.isFinite(it.y)) [x, z] = l93ToWorld(it.x, it.y);
    else [x, z] = lonLatToWorld(it.lon, it.lat);
    await goTo(x, z, { label: it.label, kind: 'address' });
  };

  handlers.onLocate = () => {
    if (!('geolocation' in navigator)) {
      ui.toast('La géolocalisation n\'est pas disponible sur ce navigateur.');
      return;
    }
    ui.setBusy('locate', true);
    navigator.geolocation.getCurrentPosition(async (pos) => {
      ui.setBusy('locate', false);
      const [x, z] = lonLatToWorld(pos.coords.longitude, pos.coords.latitude);
      await goTo(x, z, { label: 'Vous êtes ici', kind: 'me', dist: 170 });
    }, (err) => {
      ui.setBusy('locate', false);
      ui.toast(err.code === 1
        ? 'Position refusée. Autorisez la localisation, ou cherchez une adresse.'
        : 'Position introuvable pour le moment. Cherchez plutôt une adresse.');
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 });
  };

  // 3D street of the example (street.js, loaded on demand): aerial photo on the IGN surface
  // model, faded with the distance to the manhole; toggle "Rue en 3D".
  let street = null;
  let streetLoad = null;
  let streetAt = null;
  let streetOn = true;
  let streetFade = 0;
  const STREET_ALPHA = 0.6;
  function loadStreet() {
    streetLoad = streetLoad || import('./street.js')
      .then((m) => m.createStreet(viewer, { base: BASE, lite: LITE }))
      .then((s) => {
        s.set({ grade: 1, dim: 1, cover: { show: 1, lift: 0, slide: 0, open: 0 } });
        viewer.setLayerOpacity('street', 0);
        street = s;
      })
      .catch(() => { streetLoad = null; });
    return streetLoad;
  }
  handlers.onStreetToggle = (on) => { streetOn = on; };

  let heroScene = null;
  handlers.onExample = async () => {
    ui.setBusy('example', true);
    try {
      heroScene = heroScene || await fetchJSON(`${BASE}/scene/ballon.json`);
    } catch (e) {
      ui.setBusy('example', false);
      ui.toast('L\'exemple n\'est pas disponible pour le moment.');
      return;
    }
    ui.setBusy('example', false);
    const sc = heroScene;
    const ok = await goTo(sc.camera.x, sc.camera.z, {
      label: 'Point de vue de la photo', kind: 'photo', dist: 110, heading: sc.camera.azimuth_deg + 30, pitch: -36,
    });
    if (!ok) return;
    streetAt = { x: sc.regard.x, z: sc.regard.z };
    loadStreet();
    const m = network.nearest(sc.regard.x, sc.regard.z, 3);
    if (m) {
      select(m, {
        photo: { src: `${BASE}/${sc.photo.file}`, credit: sc.photo.credit },
      });
      const s = camState(viewer.state);
      s.target.set(m.x, m.g - 1, m.z);
      viewer.flyTo(s, { duration: REDUCED ? 0.3 : 1.2, arc: 0 });
    }
  };

  // ---------------------------------------------------------------- picking (tap / click)
  let down = null;
  canvas.addEventListener('pointerdown', (e) => {
    down = { x: e.clientX, y: e.clientY, t: performance.now(), id: e.pointerId };
  });
  canvas.addEventListener('pointerup', (e) => {
    if (!down || down.id !== e.pointerId) return;
    const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
    const quick = performance.now() - down.t < 450;
    down = null;
    if (moved > 7 || !quick || detailOn < 0.5 || viewer.state.dist > 1500) return;
    const m = network.pick(e.clientX, e.clientY, e.pointerType === 'touch' ? 28 : 16);
    select(m);
  });

  // Load the block under the target after a pan or zoom, when close enough.
  let reloadTimer = null;
  controls.addEventListener('end', () => {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(async () => {
      const t = viewer.state.target;
      if (viewer.state.dist > 2600) return;
      const [ci, cj] = network.tileOf(t.x, t.z);
      const c = network.center;
      if (c && c[0] === ci && c[1] === cj) return;
      if (!network.hasDataNear(t.x, t.z)) return;
      const first = !c;
      await network.loadAround(t.x, t.z);
      detailOn = 1;
      if (first) {
        reveal = { t0: performance.now(), x: t.x, z: t.z };
        shared.uReveal.value.set(t.x, t.z, 0, 70);
      }
      const bc = buildings.center;
      if (viewer.state.dist < 1600 && (!bc || Math.hypot(bc[0] - t.x, bc[1] - t.z) > BUILDINGS_R * 0.6)) {
        buildings.load(t.x, t.z, BUILDINGS_R).catch(() => {});
      }
    }, 450);
  });

  // ---------------------------------------------------------------- render loop
  let last = performance.now();
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    shared.uTime.value = now / 1000;
    if (!viewer.stepFlight(now)) {
      controls.update(dt);
      viewer.syncFromControls();
    }
    const goal = offsetGoal();
    const so = viewer.screenOffset;
    if (Math.abs(goal.x - so.x) + Math.abs(goal.y - so.y) > 0.5) {
      const k = Math.min(1, dt * 5);
      viewer.screenOffset = { x: so.x + (goal.x - so.x) * k, y: so.y + (goal.y - so.y) * k };
      viewer.updateProjection(viewer.state);
    }
    const d = viewer.state.dist;
    controls.maxPolarAngle = d < 1500 ? Math.PI * 0.56 : Math.PI * 0.45;

    // Reveal of the detail network from the chosen point outwards.
    if (reveal) {
      const u = clamp((now - reveal.t0) / 1900, 0, 1);
      shared.uReveal.value.set(reveal.x, reveal.z, 30 + 1400 * (1 - Math.pow(1 - u, 2.2)), 70);
      if (u >= 1) { reveal = null; shared.uReveal.value.z = 1e6; }
    }

    // Level of detail by zoom.
    const det = detailOn * (1 - smooth(d, 2400, 5200));
    network.setOpacity({
      pipes: det,
      rings: detailOn * (1 - smooth(d, 650, 1500)),
      shafts: detailOn * (1 - smooth(d, 500, 1200)),
      ground: detailOn * (1 - smooth(d, 1900, 4200)),
    });
    network.group.visible = det > 0.003;
    buildings.setOpacity(1 - smooth(d, 1000, 2600));
    marker.setOpacity({ all: 1 - smooth(d, 900, 2200), pipes: det });
    viewer.setOverviewParams({ opacity: (LITE ? 0.7 : 1) * (0.38 + 0.24 * smooth(d, 400, 6000)), hole: det });
    if (street) {
      const t = viewer.state.target;
      const near = (1 - smooth(Math.hypot(t.x - streetAt.x, t.z - streetAt.z), 90, 200)) * (1 - smooth(d, 300, 750));
      streetFade += ((streetOn ? near : 0) - streetFade) * Math.min(1, dt * 4);
      viewer.setLayerOpacity('street', STREET_ALPHA * streetFade);
      ui.showStreetToggle(near > 0.3);
    }

    ui.updateScale(shared.uMpp.value, viewer.state.heading);
    viewer.render();
  }
  requestAnimationFrame(frame);
}

main();
