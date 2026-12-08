// Viewer core: renderer, camera model, background, fog, overview lines, post-processing, labels.

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

export const TYPES = ['U', 'EU', 'EP'];
export const COLORS = {
  U: '#F5A524', EU: '#F0563D', EP: '#3CC4F5',
  bgTop: '#070C16', bgHorizon: '#122036', fog: '#0B1424',
  glass: '#9FB3C8', grid10: '#22324A', grid100: '#2E4262',
  building: '#DCE6F2', ring: '#E6EDF5', shaft: '#CBD5E1',
};

const DEG = Math.PI / 180;

// Design opacities (contract section 6) are meant as sRGB blending over the dark background.
// The renderer blends in linear space, which makes faint overlays much brighter, so convert:
// returns the linear-space alpha giving the same result as sRGB blending over bg.
export function designAlpha(a, color, bg = COLORS.fog) {
  const c = new THREE.Color(color);
  const b = new THREE.Color(bg);
  let sum = 0;
  for (const k of ['r', 'g', 'b']) {
    const cl = c[k];
    const bl = b[k];
    const csr = srgbFromLinear(cl);
    const bsr = srgbFromLinear(bl);
    const target = linearFromSrgb(bsr + a * (csr - bsr));
    sum += Math.abs(cl - bl) > 1e-6 ? (target - bl) / (cl - bl) : a;
  }
  return sum / 3;
}
function srgbFromLinear(x) { return x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055; }
function linearFromSrgb(x) { return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }

// Uniforms shared by every custom material, updated once per frame.
export const shared = {
  uTime: { value: 0 },
  uFogColor: { value: new THREE.Color(COLORS.fog) },
  uFogNear: { value: 1000 },
  uFogFar: { value: 5000 },
  uTypeColors: { value: TYPES.map((t) => new THREE.Color(COLORS[t])) },
  uTypeMask: { value: new THREE.Vector3(1, 1, 1) },
  uFocus: { value: new THREE.Vector3() },        // center of the detail area
  uAreaR: { value: 720 },                         // radius of the detail area (m)
  uReveal: { value: new THREE.Vector4(0, 0, 1e6, 60) }, // x, z, radius, soft edge
  uMpp: { value: 0.3 },                           // meters per pixel at the camera target
  uLineGain: { value: 1 },
};

export const FOG_GLSL = /* glsl */`
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;
float fogAmount(float d) { return smoothstep(uFogNear, uFogFar, d); }
`;

// ------------------------------------------------------------------ camera model
// A camera state orbits a target: heading is the compass bearing of the view direction
// (0 = north, 90 = east), pitch is the view elevation (negative = looking down).
// shiftX, shiftY move the principal point (off-axis projection, used to match a photo crop).
export function camState(o = {}) {
  return {
    target: o.target ? o.target.clone() : new THREE.Vector3(),
    dist: o.dist ?? 1000,
    heading: o.heading ?? 0,
    pitch: o.pitch ?? -45,
    roll: o.roll ?? 0,
    fov: o.fov ?? 45,
    shiftX: o.shiftX ?? 0,
    shiftY: o.shiftY ?? 0,
  };
}

export function forwardFrom(heading, pitch, out = new THREE.Vector3()) {
  const h = heading * DEG;
  const p = pitch * DEG;
  return out.set(Math.sin(h) * Math.cos(p), Math.sin(p), -Math.cos(h) * Math.cos(p));
}

function angleLerp(a, b, t) {
  let d = ((b - a) % 360 + 540) % 360 - 180;
  return a + d * t;
}

export function lerpCam(a, b, t, arc = 0) {
  const s = camState();
  s.target.lerpVectors(a.target, b.target, t);
  s.dist = Math.exp(THREE.MathUtils.lerp(Math.log(a.dist), Math.log(b.dist), t) + arc * Math.sin(Math.PI * t));
  s.heading = angleLerp(a.heading, b.heading, t);
  s.pitch = THREE.MathUtils.lerp(a.pitch, b.pitch, t);
  s.roll = THREE.MathUtils.lerp(a.roll, b.roll, t);
  s.fov = THREE.MathUtils.lerp(a.fov, b.fov, t);
  s.shiftX = THREE.MathUtils.lerp(a.shiftX, b.shiftX, t);
  s.shiftY = THREE.MathUtils.lerp(a.shiftY, b.shiftY, t);
  return s;
}

export const ease = {
  linear: (t) => t,
  inOut: (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
  inOutSine: (t) => -(Math.cos(Math.PI * t) - 1) / 2,
  out: (t) => 1 - Math.pow(1 - t, 3),
  in: (t) => t * t * t,
};

// ------------------------------------------------------------------ background
function gradientTexture() {
  const c = document.createElement('canvas');
  c.width = 4; c.height = 512;
  const g = c.getContext('2d');
  const grd = g.createLinearGradient(0, 0, 0, 512);
  grd.addColorStop(0, COLORS.bgTop);
  grd.addColorStop(0.55, '#0B1526');
  grd.addColorStop(1, COLORS.bgHorizon);
  g.fillStyle = grd;
  g.fillRect(0, 0, 4, 512);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// ------------------------------------------------------------------ labels anchored in 3D (DOM)
export class Labels {
  constructor(container) {
    this.container = container;
    this.items = new Map();
    this.v = new THREE.Vector3();
  }

  set(id, { pos, html, cls = 'lbl', opacity = 1, offsetY = 0, anchor = 'above' }) {
    let it = this.items.get(id);
    if (!it) {
      const el = document.createElement('div');
      this.container.appendChild(el);
      it = { el, html: null, cls: null };
      this.items.set(id, it);
    }
    if (it.html !== html) { it.el.innerHTML = html; it.html = html; }
    if (it.cls !== cls) { it.el.className = cls; it.cls = cls; }
    it.pos = pos.clone();
    it.opacity = opacity;
    it.offsetY = offsetY;
    it.anchor = anchor;
    return it.el;
  }

  remove(id) {
    const it = this.items.get(id);
    if (it) { it.el.remove(); this.items.delete(id); }
  }

  clear(prefix = '') {
    for (const id of [...this.items.keys()]) if (id.startsWith(prefix)) this.remove(id);
  }

  update(camera, w, h) {
    for (const it of this.items.values()) {
      this.v.copy(it.pos).project(camera);
      const visible = it.opacity > 0.01 && this.v.z < 1 && this.v.z > -1
        && Math.abs(this.v.x) < 1.2 && Math.abs(this.v.y) < 1.2;
      if (!visible) { it.el.style.display = 'none'; continue; }
      const x = (this.v.x * 0.5 + 0.5) * w;
      const y = (-this.v.y * 0.5 + 0.5) * h + it.offsetY;
      it.el.style.display = '';
      it.el.style.opacity = it.opacity.toFixed(3);
      it.el.style.transform = it.anchor === 'right'
        ? `translate(${(x + 16).toFixed(1)}px, ${y.toFixed(1)}px) translate(0, -50%)`
        : `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -100%)`;
    }
  }
}

// ------------------------------------------------------------------ overview (whole MEL network)
const OVERVIEW_VERT = /* glsl */`
uniform float uY;
varying vec2 vXZ;
varying float vDepth;
void main() {
  vec4 wp = modelMatrix * vec4(position.x, uY, position.y, 1.0);
  vXZ = wp.xz;
  vec4 mv = viewMatrix * wp;
  vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;

const OVERVIEW_FRAG = /* glsl */`
${FOG_GLSL}
uniform vec3 uColor;
uniform float uOpacity;
uniform float uMask;
uniform float uHole;      // 0..1, hides the lines inside the detail area
uniform vec3 uFocus;
uniform float uAreaR;
uniform float uLineGain;
uniform vec4 uReveal;
varying vec2 vXZ;
varying float vDepth;
void main() {
  float a = uOpacity * uMask * uLineGain;
  // Hide the lines where the detailed tubes are shown (inside the area, once revealed).
  float d = length(vXZ - uFocus.xz);
  float inArea = 1.0 - smoothstep(uAreaR * 0.8, uAreaR * 1.02, d);
  float dr = length(vXZ - uReveal.xy);
  float revealed = 1.0 - smoothstep(uReveal.z - uReveal.w, uReveal.z, dr);
  a *= 1.0 - uHole * inArea * revealed;
  a *= 1.0 - fogAmount(vDepth);
  if (a < 0.002) discard;
  gl_FragColor = vec4(uColor, min(a, 1.0));
  #include <colorspace_fragment>
}`;

function buildOverview(meta, buffer) {
  const arr = new Int16Array(buffer);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(arr, 2));
  const [xmin, zmin, xmax, zmax] = meta.bbox_local;
  geo.boundingSphere = new THREE.Sphere(
    new THREE.Vector3((xmin + xmax) / 2, meta.overview.y, (zmin + zmax) / 2),
    Math.hypot(xmax - xmin, zmax - zmin) / 2,
  );
  const mats = [];
  TYPES.forEach((t, k) => {
    const [off, count] = meta.overview.by_type[t] || [0, 0];
    geo.addGroup(off * 2, count * 2, k);
    mats.push(new THREE.ShaderMaterial({
      vertexShader: OVERVIEW_VERT,
      fragmentShader: OVERVIEW_FRAG,
      uniforms: {
        ...pick(shared, ['uFogColor', 'uFogNear', 'uFogFar', 'uFocus', 'uAreaR', 'uLineGain', 'uReveal']),
        uY: { value: meta.overview.y ?? 20 },
        uColor: { value: new THREE.Color(COLORS[t]) },
        uOpacity: { value: 0.55 },
        uMask: { value: 1 },
        uHole: { value: 0 },
      },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
    }));
  });
  const lines = new THREE.LineSegments(geo, mats);
  lines.frustumCulled = false;
  lines.renderOrder = 1;
  return lines;
}

export function pick(obj, keys) {
  const o = {};
  for (const k of keys) o[k] = obj[k];
  return o;
}

// ------------------------------------------------------------------ viewer
export function createViewer({ canvas, lite = false, video = false, width, height }) {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: video,
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setClearColor(COLORS.bgTop, 1);
  const maxDpr = video ? 1 : (lite ? 1.5 : 2);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));

  const scene = new THREE.Scene();
  scene.background = gradientTexture();
  scene.fog = new THREE.Fog(COLORS.fog, 1000, 5000); // used by built-in materials only

  const camera = new THREE.PerspectiveCamera(45, 1, 0.5, 200000);
  // Layers. "street" is an empty hook for the 3D street of the hero scene (contract section 8):
  // a module adds its meshes to it and sets group.userData.setOpacity(a) to react to fades.
  const groups = {
    overview: new THREE.Group(),
    detail: new THREE.Group(),
    buildings: new THREE.Group(),
    markers: new THREE.Group(),
    street: new THREE.Group(),
  };
  for (const [name, g] of Object.entries(groups)) {
    g.name = name;
    g.userData.opacity = 1;
    scene.add(g);
  }
  scene.userData.layers = groups;

  let composer = null;
  let bloom = null;
  if (!lite) {
    const rt = new THREE.WebGLRenderTarget(16, 16, { type: THREE.HalfFloatType, samples: 4 });
    composer = new EffectComposer(renderer, rt);
    composer.addPass(new RenderPass(scene, camera));
    bloom = new UnrealBloomPass(new THREE.Vector2(16, 16), 0.42, 0.22, 0.55);
    composer.addPass(bloom);
    composer.addPass(new OutputPass());
  }

  const labelsEl = document.getElementById('labels');
  const labels = new Labels(labelsEl);

  const viewer = {
    renderer, scene, camera, composer, bloom, groups, labels, lite, video,
    width: 1, height: 1,
    state: camState({ dist: 40000, pitch: -50 }),
    overview: null,
    controls: null,
    flight: null,
    onBeforeRender: [],
  };

  viewer.resize = (w, h) => {
    viewer.width = w;
    viewer.height = h;
    renderer.setSize(w, h, !video);
    if (video) {
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    }
    if (composer) {
      composer.setPixelRatio(renderer.getPixelRatio());
      composer.setSize(w, h);
    }
    const pr = renderer.getPixelRatio();
    // 1 px lines get thinner when the drawing buffer is dense: compensate a little.
    const density = video ? Math.max(1, h / 1350) : pr;
    shared.uLineGain.value = Math.min(2.2, Math.pow(density, 0.6));
    viewer.applyState(viewer.state);
  };

  // Place the camera from a camera state (also updates projection, fog and scale uniforms).
  viewer.applyState = (s) => {
    viewer.state = s;
    const fwd = forwardFrom(s.heading, Math.max(-89.95, Math.min(89.95, s.pitch)));
    camera.position.copy(s.target).addScaledVector(fwd, -s.dist);
    camera.up.set(0, 1, 0);
    camera.lookAt(s.target);
    if (s.roll) camera.rotateZ(-s.roll * DEG);
    viewer.updateProjection(s);
  };

  // Projection: fov, near/far from the zoom level, off-axis shift (photo crop) and the
  // interactive screen offset that keeps the target centered in the free part of the screen.
  viewer.screenOffset = { x: 0, y: 0 }; // px, target moved right / up
  viewer.updateProjection = (s) => {
    camera.fov = s.fov;
    camera.aspect = viewer.width / viewer.height;
    camera.near = THREE.MathUtils.clamp(s.dist * 0.004, 0.05, 80);
    camera.far = THREE.MathUtils.clamp(s.dist * 14, 25000, 900000);
    camera.updateProjectionMatrix();
    const ox = s.shiftX - (2 * viewer.screenOffset.x) / viewer.width;
    const oy = s.shiftY - (2 * viewer.screenOffset.y) / viewer.height;
    if (ox || oy) {
      const e = camera.projectionMatrix.elements;
      e[8] += ox;
      e[9] += oy;
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    }
    camera.updateMatrixWorld(true);
    viewer.updateScaleUniforms();
  };

  viewer.updateScaleUniforms = () => {
    const s = viewer.state;
    const mpp = (2 * s.dist * Math.tan((camera.fov * DEG) / 2)) / Math.max(1, viewer.height);
    shared.uMpp.value = mpp;
    // Fog distances follow the zoom level so every scale keeps depth.
    const near = s.dist * 1.6 + 260;
    const far = s.dist * 6.5 + 1700;
    shared.uFogNear.value = near;
    shared.uFogFar.value = far;
    scene.fog.near = near;
    scene.fog.far = far;
  };

  // Read the state back from the camera and controls (interactive mode).
  viewer.syncFromControls = () => {
    const c = viewer.controls;
    if (!c) return;
    const d = new THREE.Vector3().subVectors(c.target, camera.position);
    const dist = d.length();
    d.normalize();
    viewer.state = camState({
      target: c.target,
      dist,
      heading: Math.atan2(d.x, -d.z) / DEG,
      pitch: Math.asin(THREE.MathUtils.clamp(d.y, -1, 1)) / DEG,
      fov: camera.fov,
    });
    viewer.updateProjection(viewer.state);
  };

  viewer.setOverview = (meta, buffer) => {
    if (viewer.overview) groups.overview.remove(viewer.overview);
    viewer.overview = buildOverview(meta, buffer);
    groups.overview.add(viewer.overview);
  };

  viewer.setOverviewParams = ({ opacity, hole }) => {
    if (!viewer.overview) return;
    for (const m of viewer.overview.material) {
      if (opacity !== undefined) m.uniforms.uOpacity.value = opacity;
      if (hole !== undefined) m.uniforms.uHole.value = hole;
    }
  };

  // Generic layer opacity: hides the group at 0 and forwards the value to the layer's own
  // userData.setOpacity(a) when it defines one (used by the "street" hook).
  viewer.setLayerOpacity = (name, a) => {
    const g = groups[name];
    if (!g) return;
    g.userData.opacity = a;
    g.visible = a > 0.003;
    if (typeof g.userData.setOpacity === 'function') g.userData.setOpacity(a);
  };

  viewer.setTypeVisible = (type, on) => {
    const k = TYPES.indexOf(type);
    shared.uTypeMask.value.setComponent(k, on ? 1 : 0);
    if (viewer.overview) viewer.overview.material[k].uniforms.uMask.value = on ? 1 : 0;
  };

  // Smooth flight between camera states (interactive mode, wall clock).
  viewer.flyTo = (to, { duration = 2.6, arc = null } = {}) => {
    const from = camState(viewer.state);
    const travel = from.target.distanceTo(to.target);
    const lift = arc ?? Math.log(Math.max(1, travel / Math.max(from.dist, to.dist) * 0.9));
    if (viewer.controls) viewer.controls.enabled = false;
    if (viewer.flight) viewer.flight.resolve(false);
    return new Promise((resolve) => {
      viewer.flight = { from, to, lift: Math.max(0, lift), t0: performance.now(), dur: duration * 1000, resolve };
    });
  };

  viewer.stepFlight = (now) => {
    const f = viewer.flight;
    if (!f) return false;
    const u = Math.min(1, (now - f.t0) / f.dur);
    viewer.applyState(lerpCam(f.from, f.to, ease.inOut(u), f.lift));
    if (u >= 1) {
      viewer.flight = null;
      if (viewer.controls) {
        viewer.controls.target.copy(f.to.target);
        viewer.controls.enabled = true;
        viewer.controls.update();
      }
      f.resolve(true);
    }
    return true;
  };

  viewer.render = () => {
    for (const fn of viewer.onBeforeRender) fn(viewer);
    if (composer) composer.render();
    else renderer.render(scene, camera);
    labels.update(camera, viewer.width, viewer.height);
  };

  viewer.resize(width, height);
  return viewer;
}
