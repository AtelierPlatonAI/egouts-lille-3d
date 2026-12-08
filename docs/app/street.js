// 3D street around the hero manhole of the rue du Ballon example (contract section 8).
//
//   const street = await createStreet(viewer, { base: 'data', lite, projection: true });
//
// Content, all in viewer.groups.street (the "street" layer, opacity through
// viewer.setLayerOpacity('street', a) which calls group.userData.setOpacity):
//   - surface: a plane displaced by the IGN surface model (trees, curbs, buildings), textured
//     by a shader that mixes (uPhotoMix) the Panoramax photo PROJECTED from its calibrated pose
//     (camera mapping: perspective projection, only what lies in the photo's field, in front of
//     the camera and seen by it) with the IGN aerial photo, slightly desaturated and darkened
//     for the night palette;
//   - a sky backdrop (the photo's sky on a far plane of the photo frustum): with it, the 3D
//     view from the photo pose looks like the photo itself;
//   - the cover: a disc textured with cover.jpg, that can lift and slide aside, a hole in the
//     surface and a dark shaft below it;
//   - a ring on the cover, and a floating frame of the photo at the shooting point with thin
//     lines (camera pyramid, ray from the cover in the photo to the real cover).
//   - a clear glass sheet at the road level around the open manhole (top of the depth dimension).
// Thin lines are screen-space quads (constant width in pixels, antialiased in the shader).

import * as THREE from 'three';
import { shared, FOG_GLSL, pick } from './scene.js';

const RING_R = 0.5;          // ring radius around the cover (m)
const FRAME_DIST = 1.6;      // distance of the floating frame in front of the photo eye (m)
const DEPTH_FAR = 700;       // depth map range for the photo visibility test (m)

async function fetchJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

async function fetchBin(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return new Float32Array(await r.arrayBuffer());
}

function loadTexture(url, { srgb = true, flipY = false, aniso = 1 } = {}) {
  return new THREE.TextureLoader().loadAsync(url).then((t) => {
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.flipY = flipY;
    t.anisotropy = aniso;
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.wrapS = THREE.ClampToEdgeWrapping;
    t.wrapT = THREE.ClampToEdgeWrapping;
    t.needsUpdate = true;
    return t;
  });
}

// ------------------------------------------------------------------ shaders
const COMMON_GLSL = /* glsl */`
vec3 nightGrade(vec3 c) {
  // Linear color in, darker and less saturated, slightly cool: sits in the night palette.
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  vec3 d = mix(vec3(l), c, 0.45);
  return d * vec3(0.27, 0.31, 0.40);
}
`;

const SURF_VERT = /* glsl */`
uniform float uMaxY;         // the surface model is cut flat above this altitude (m)
varying vec3 vW;
varying vec3 vN;
varying float vDepth;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  wp.y = min(wp.y, uMaxY);
  vW = wp.xyz;
  vN = normal;
  vec4 mv = viewMatrix * wp;
  vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;

const SURF_FRAG = /* glsl */`
${FOG_GLSL}
${COMMON_GLSL}
uniform sampler2D uOrtho;
uniform sampler2D uPhoto;
uniform sampler2D uSkyMask;
uniform sampler2D uPhotoDepth;
uniform mat3 uPhotoR;
uniform vec3 uPhotoPos;
uniform float uPhotoF;
uniform vec2 uPhotoSize;
uniform vec2 uDepthTexel;
uniform float uDepthFar;
uniform float uPhotoMix;     // 0 aerial photo, 1 projected street photo
uniform float uGrade;        // night grade (0 daylight colors, 1 night palette)
uniform float uStrict;       // 0: photo on everything in its field, 1: only where the photo saw it
uniform float uShade;        // relief shading strength on the aerial photo
uniform float uOpacity;
uniform vec4 uBounds;        // xmin, zmin, size, edge fade (m)
uniform vec4 uHole;          // x, z, radius, on
uniform vec4 uPhotoZone;     // x, z, r0, r1: the projected photo is kept within r0 of (x, z), gone beyond r1
uniform float uDim;          // aerial photo brightness outside the photo zone (spotlight on the cover)
uniform float uSkyCut;       // 1: surface points the photo shows as sky are cut away (the sky backdrop shows)
uniform float uFieldFade;    // width (photo px) of the fade at the edges of the photo field
uniform float uContrast;     // contrast around a mid grey (1: unchanged)
uniform float uExposure;     // overall gain (1: unchanged)
uniform float uBehindDim;    // aerial photo brightness behind the shooting point (outside the projector beam)
uniform vec3 uLight;
varying vec3 vW;
varying vec3 vN;
varying float vDepth;

float unpack16(vec2 c) {
  vec2 b = floor(c * 255.0 + 0.5);
  return (b.x * 256.0 + b.y) / 65535.0;
}

float seenByPhoto(vec2 uv, float z) {
  float bias = 0.25 + 0.015 * z;
  float s = 0.0;
  for (int k = 0; k < 4; k++) {
    vec2 o = vec2(float(k / 2) - 0.5, float(k - (k / 2) * 2) - 0.5) * uDepthTexel;
    float d = unpack16(texture2D(uPhotoDepth, uv + o).rg) * uDepthFar;
    s += z <= d + bias ? 0.25 : 0.0;
  }
  return s;
}

void main() {
  if (uHole.w > 0.5 && length(vW.xz - uHole.xy) < uHole.z) discard;
  vec2 uvO = (vW.xz - uBounds.xy) / uBounds.z;
  float edgeD = min(min(uvO.x, 1.0 - uvO.x), min(uvO.y, 1.0 - uvO.y)) * uBounds.z;
  float edge = smoothstep(0.0, uBounds.w, edgeD);
  float a = uOpacity * edge;
  // Camera mapping: perspective projection of the street photo from its calibrated pose.
  vec3 pc = uPhotoR * (vW - uPhotoPos);
  float zc = max(pc.z, 0.05);
  vec2 uvp = (uPhotoF * pc.xy / zc + 0.5 * uPhotoSize) / uPhotoSize;
  vec2 m = min(uvp, 1.0 - uvp) * uPhotoSize;
  float inField = step(0.2, pc.z) * smoothstep(0.0, uFieldFade, min(m.x, m.y));
  float sky = texture2D(uSkyMask, uvp).r;
  // Tree crowns of the surface model are wider than the real ones: near the photo pose they
  // would show as grey shapes against the sky, so they give way to the photo sky behind.
  a *= 1.0 - sky * step(0.2, pc.z) * uSkyCut;
#ifdef DEPTH_ONLY
  if (a < 0.5) discard;
  gl_FragColor = vec4(0.0);
#else
  if (a < 0.002) discard;
  vec3 n = normalize(gl_FrontFacing ? vN : -vN);
  float lit = 0.62 + 0.5 * max(dot(n, uLight), 0.0);
  float shade = mix(1.0, lit, uShade);
  vec3 ortho = texture2D(uOrtho, uvO).rgb;
  vec3 col = mix(ortho, nightGrade(ortho), uGrade) * shade;
  // Steep faces of the surface model (tree and wall sides) carry a stretched aerial texture:
  // at night they read as dark masses.
  float steep = 1.0 - smoothstep(0.45, 0.85, abs(n.y));
  col = mix(col, col * 0.3, steep * min(1.0, max(uGrade, 1.6 * (1.0 - uDim))));

  vec3 ph = texture2D(uPhoto, uvp).rgb;
  float seen = seenByPhoto(uvp, pc.z);
  float zone = 1.0 - smoothstep(uPhotoZone.z, uPhotoZone.w, length(vW.xz - uPhotoZone.xy));
  float w = inField * mix(1.0, (1.0 - sky) * seen, uStrict) * uPhotoMix * zone;
  ph = mix(ph, nightGrade(ph) * shade, uGrade);
  // What the photo did not see stays in the dark: its footprint reads like a lit area.
  col *= uDim * mix(uBehindDim, 1.0, smoothstep(0.5, 4.5, pc.z));
  col = mix(col, ph, w) * uExposure;
  col = max(vec3(0.0), (col - 0.3) * uContrast + 0.3);

  col = mix(col, uFogColor, fogAmount(vDepth));
  gl_FragColor = vec4(col, a);
  #include <colorspace_fragment>
#endif
}`;

// Depth map of the surface seen from the photo camera (distance along the optical axis).
const DEPTH_VERT = /* glsl */`
uniform mat3 uPhotoR;
uniform vec3 uPhotoPos;
varying float vZ;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vZ = (uPhotoR * (wp.xyz - uPhotoPos)).z;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const DEPTH_FRAG = /* glsl */`
uniform float uDepthFar;
varying float vZ;
void main() {
  float v = clamp(vZ / uDepthFar, 0.0, 1.0) * 65535.0;
  float hi = floor(v / 256.0);
  float lo = floor(v - hi * 256.0);
  gl_FragColor = vec4(hi / 255.0, lo / 255.0, 0.0, 1.0);
}`;

// Photo sky on a far plane of the photo frustum.
const SKY_VERT = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const SKY_FRAG = /* glsl */`
uniform sampler2D uPhoto;
uniform sampler2D uSkyMask;
uniform float uOpacity;
varying vec2 vUv;
void main() {
  // The whole photo: only seen where no street surface lies in front (sky, beyond the model).
  float a = uOpacity;
  if (a < 0.002) discard;
  gl_FragColor = vec4(texture2D(uPhoto, vUv).rgb, a);
  #include <colorspace_fragment>
}`;

// Floating frame: the photo, readable from behind the shooting point.
const FRAME_FRAG = /* glsl */`
uniform sampler2D uPhoto;
uniform float uOpacity;
varying vec2 vUv;
void main() {
  if (uOpacity < 0.002) discard;
  vec3 c = texture2D(uPhoto, vUv).rgb;
  gl_FragColor = vec4(c, uOpacity);
  #include <colorspace_fragment>
}`;

// Shaft under the cover: dark walls, faint glow of the pipe at the bottom.
const SHAFT_VERT = /* glsl */`
uniform float uTop;
uniform float uDepth;
varying float vT;
varying vec3 vW;
varying float vDepthV;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vW = wp.xyz;
  vT = clamp((uTop - wp.y) / uDepth, 0.0, 1.0);
  vec4 mv = viewMatrix * wp;
  vDepthV = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;

const SHAFT_FRAG = /* glsl */`
uniform vec3 uGlow;
uniform float uOpacity;
varying float vT;
varying vec3 vW;
varying float vDepthV;
void main() {
  vec3 top = vec3(0.016, 0.021, 0.03);
  vec3 bottom = vec3(0.003, 0.005, 0.009);
  vec3 c = mix(top, bottom, smoothstep(0.0, 0.6, vT));
  c += uGlow * 0.3 * smoothstep(0.6, 1.0, vT);
  float a = uOpacity * (1.0 - 0.55 * smoothstep(0.75, 1.0, vT));
  if (a < 0.002) discard;
  gl_FragColor = vec4(c, a);
  #include <colorspace_fragment>
}`;

// Cover disc: top textured with cover.jpg, metal sides.
const COVER_VERT = /* glsl */`
varying vec2 vUv;
varying vec3 vNw;
varying float vDepth;
void main() {
  vUv = uv;
  vNw = normalize(mat3(modelMatrix) * normal);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;

const COVER_FRAG = /* glsl */`
${FOG_GLSL}
${COMMON_GLSL}
uniform sampler2D uMap;
uniform float uTextured;
uniform float uOpacity;
uniform vec3 uLight;
varying vec2 vUv;
varying vec3 vNw;
varying float vDepth;
void main() {
  if (uOpacity < 0.002) discard;
  float lit = 0.55 + 0.55 * max(dot(normalize(vNw), uLight), 0.0);
  vec3 metal = vec3(0.16, 0.18, 0.21);
  vec3 c = uTextured > 0.5 ? nightGrade(texture2D(uMap, vUv).rgb) * 0.95 : metal;
  c *= lit;
  c = mix(c, uFogColor, fogAmount(vDepth));
  gl_FragColor = vec4(c, uOpacity);
  #include <colorspace_fragment>
}`;

// Screen-space thick lines: each segment is a quad expanded in the vertex shader.
const LINE_VERT = /* glsl */`
attribute vec3 aA;
attribute vec3 aB;
attribute float aSide;
attribute float aEnd;
attribute float aAlpha;
uniform vec2 uResolution;
uniform float uWidth;
varying float vDist;
varying float vAlpha;
void main() {
  mat4 pv = projectionMatrix * viewMatrix * modelMatrix;
  vec4 a = pv * vec4(aA, 1.0);
  vec4 b = pv * vec4(aB, 1.0);
  const float EPS = 1e-3;
  vAlpha = aAlpha;
  if (a.w < EPS && b.w < EPS) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vDist = 0.0; return; }
  if (a.w < EPS) a = mix(a, b, (EPS - a.w) / (b.w - a.w));
  if (b.w < EPS) b = mix(b, a, (EPS - b.w) / (a.w - b.w));
  vec2 hres = 0.5 * uResolution;
  vec2 sa = a.xy / a.w * hres;
  vec2 sb = b.xy / b.w * hres;
  vec2 d = sb - sa;
  float l = length(d);
  vec2 dir = l > 1e-4 ? d / l : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);
  float hw = 0.5 * uWidth + 1.0;
  vec4 p = aEnd < 0.5 ? a : b;
  vec2 off = nrm * aSide * hw + dir * (aEnd < 0.5 ? -0.5 : 0.5) * uWidth;
  p.xy += off / hres * p.w;
  gl_Position = p;
  vDist = aSide * hw;
}`;

const LINE_FRAG = /* glsl */`
uniform vec3 uColor;
uniform float uOpacity;
uniform float uWidth;
varying float vDist;
varying float vAlpha;
void main() {
  float cov = clamp(0.5 * uWidth + 0.5 - abs(vDist), 0.0, 1.0);
  float a = uOpacity * vAlpha * cov;
  if (a < 0.002) discard;
  gl_FragColor = vec4(uColor, a);
  #include <colorspace_fragment>
}`;

function lineGeometry(segments) {
  // segments: [[A, B, alpha], ...] with A, B Vector3
  const n = segments.length;
  const aA = new Float32Array(n * 4 * 3);
  const aB = new Float32Array(n * 4 * 3);
  const side = new Float32Array(n * 4);
  const end = new Float32Array(n * 4);
  const alpha = new Float32Array(n * 4);
  const index = new Uint32Array(n * 6);
  segments.forEach(([A, B, al = 1], k) => {
    for (let v = 0; v < 4; v++) {
      const i = k * 4 + v;
      aA.set([A.x, A.y, A.z], i * 3);
      aB.set([B.x, B.y, B.z], i * 3);
      side[i] = v % 2 === 0 ? -1 : 1;
      end[i] = v < 2 ? 0 : 1;
      alpha[i] = al;
    }
    index.set([k * 4, k * 4 + 1, k * 4 + 2, k * 4 + 2, k * 4 + 1, k * 4 + 3], k * 6);
  });
  const g = new THREE.BufferGeometry();
  // "position" only feeds three.js bookkeeping; the vertex shader uses aA, aB.
  g.setAttribute('position', new THREE.BufferAttribute(aA, 3));
  g.setAttribute('aA', new THREE.BufferAttribute(aA, 3));
  g.setAttribute('aB', new THREE.BufferAttribute(aB, 3));
  g.setAttribute('aSide', new THREE.BufferAttribute(side, 1));
  g.setAttribute('aEnd', new THREE.BufferAttribute(end, 1));
  g.setAttribute('aAlpha', new THREE.BufferAttribute(alpha, 1));
  g.setIndex(new THREE.BufferAttribute(index, 1));
  return g;
}

function lineMaterial(color, width, resolution) {
  return new THREE.ShaderMaterial({
    vertexShader: LINE_VERT,
    fragmentShader: LINE_FRAG,
    uniforms: {
      uColor: { value: new THREE.Color(color) },
      uOpacity: { value: 0 },
      uWidth: { value: width },
      uResolution: resolution,
    },
    transparent: true,
    depthWrite: false,
    depthTest: false,
    side: THREE.DoubleSide,
  });
}

// ------------------------------------------------------------------ geometry
function buildSurface(h, nx, nz, res, x0, z0) {
  const pos = new Float32Array(nx * nz * 3);
  const nrm = new Float32Array(nx * nz * 3);
  const at = (i, j) => h[Math.min(nz - 1, Math.max(0, j)) * nx + Math.min(nx - 1, Math.max(0, i))];
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      pos[k * 3] = x0 + (i + 0.5) * res;
      pos[k * 3 + 1] = h[k];
      pos[k * 3 + 2] = z0 + (j + 0.5) * res;
      const dx = (at(i + 1, j) - at(i - 1, j)) / (2 * res);
      const dz = (at(i, j + 1) - at(i, j - 1)) / (2 * res);
      const l = Math.hypot(dx, 1, dz);
      nrm[k * 3] = -dx / l;
      nrm[k * 3 + 1] = 1 / l;
      nrm[k * 3 + 2] = -dz / l;
    }
  }
  const index = new Uint32Array((nx - 1) * (nz - 1) * 6);
  let ii = 0;
  for (let j = 0; j < nz - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const k = j * nx + i;
      index[ii++] = k; index[ii++] = k + nx; index[ii++] = k + 1;
      index[ii++] = k + 1; index[ii++] = k + nx; index[ii++] = k + nx + 1;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  g.setIndex(new THREE.BufferAttribute(index, 1));
  g.computeBoundingSphere();
  return g;
}

// Sky of the street photo: bright, grey pixels connected to the top edge (flood fill), dilated.
function skyMaskTexture(img) {
  const w = 612;
  const hgt = Math.round((w * img.naturalHeight) / img.naturalWidth);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = hgt;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, 0, 0, w, hgt);
  const id = g.getImageData(0, 0, w, hgt);
  const d = id.data;
  const cand = new Uint8Array(w * hgt);
  for (let k = 0; k < w * hgt; k++) {
    const r = d[k * 4];
    const gg = d[k * 4 + 1];
    const b = d[k * 4 + 2];
    const mx = Math.max(r, gg, b);
    const mn = Math.min(r, gg, b);
    cand[k] = mn > 175 && mx - mn < 42 ? 1 : 0;
  }
  let sky = new Uint8Array(w * hgt);
  const queue = new Int32Array(w * hgt);
  let qh = 0;
  let qt = 0;
  for (let x = 0; x < w; x++) if (cand[x]) { sky[x] = 1; queue[qt++] = x; }
  while (qh < qt) {
    const k = queue[qh++];
    const x = k % w;
    const y = (k - x) / w;
    const nb = [x > 0 ? k - 1 : -1, x < w - 1 ? k + 1 : -1, y > 0 ? k - w : -1, y < hgt - 1 ? k + w : -1];
    for (const q of nb) {
      if (q >= 0 && cand[q] && !sky[q]) { sky[q] = 1; queue[qt++] = q; }
    }
  }
  for (let it = 0; it < 2; it++) {
    const out = sky.slice();
    for (let y = 1; y < hgt - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const k = y * w + x;
        if (!sky[k] && (sky[k - 1] || sky[k + 1] || sky[k - w] || sky[k + w])) out[k] = 1;
      }
    }
    sky = out;
  }
  for (let k = 0; k < w * hgt; k++) {
    const v = sky[k] ? 255 : 0;
    d[k * 4] = v; d[k * 4 + 1] = v; d[k * 4 + 2] = v; d[k * 4 + 3] = 255;
  }
  g.putImageData(id, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.NoColorSpace;
  t.flipY = false;
  t.minFilter = THREE.LinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = false;
  t.wrapS = THREE.ClampToEdgeWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  return t;
}

// ------------------------------------------------------------------ street
export async function createStreet(viewer, {
  base = 'data', lite = false, projection = false, photoFile = 'scene/ballon.jpg', shaftDepth = 1.5, slideDir = [0, 1],
} = {}) {
  const dir = `${base}/street`;
  const [info, poseRaw] = await Promise.all([fetchJSON(`${dir}/ballon.json`), fetchJSON(`${dir}/photo_pose.json`)]);
  const useLite = lite && info.height_lite_file;
  const aniso = Math.min(lite ? 4 : 16, viewer.renderer.capabilities.getMaxAnisotropy());
  const [heights, ortho, coverTex, photo] = await Promise.all([
    fetchBin(`${dir}/${useLite ? info.height_lite_file : info.height_file}`),
    loadTexture(`${dir}/${info.ortho_file}`, { aniso }),
    loadTexture(`${dir}/${info.cover.file}`, { aniso: 4 }),
    loadTexture(`${base}/${photoFile}`, { aniso }),
  ]);
  const [nx, nz] = useLite ? info.grid_lite : info.grid;
  const res = useLite ? info.res_lite_m : info.res_m;
  const size = info.size_m;
  const [cx, cz] = info.center;
  const x0 = cx - size / 2;
  const z0 = cz - size / 2;
  const sample = (x, z) => {
    const fi = (x - x0) / res - 0.5;
    const fj = (z - z0) / res - 0.5;
    const i = Math.max(0, Math.min(nx - 2, Math.floor(fi)));
    const j = Math.max(0, Math.min(nz - 2, Math.floor(fj)));
    const u = Math.max(0, Math.min(1, fi - i));
    const v = Math.max(0, Math.min(1, fj - j));
    const k = j * nx + i;
    return (heights[k] * (1 - u) + heights[k + 1] * u) * (1 - v) + (heights[k + nx] * (1 - u) + heights[k + nx + 1] * u) * v;
  };

  // Photo pose: rows of rotation = camera right, down, forward in world axes.
  const [PW, PH] = poseRaw.image_size;
  const F = poseRaw.f_px || (PH / 2) / Math.tan((poseRaw.vfov_deg * Math.PI) / 360);
  const R = poseRaw.rotation;
  const eye = new THREE.Vector3(...poseRaw.position);
  const right = new THREE.Vector3(...R[0]);
  const down = new THREE.Vector3(...R[1]);
  const fwd = new THREE.Vector3(...R[2]);
  const R3 = new THREE.Matrix3().set(...R[0], ...R[1], ...R[2]);
  // World point seen at photo pixel (u, v), at distance s along the optical axis.
  const pixelPoint = (u, v, s) => eye.clone()
    .addScaledVector(fwd, s)
    .addScaledVector(right, ((u - PW / 2) / F) * s)
    .addScaledVector(down, ((v - PH / 2) / F) * s);

  const cover = { x: info.cover.x, y: info.cover.y, z: info.cover.z, r: info.cover.diameter_m / 2 };
  const group = viewer.groups.street;
  const light = new THREE.Vector3(-0.45, 0.75, -0.48).normalize();
  const resolution = { value: new THREE.Vector2(1, 1) };

  // -------------------------------------------------------------- surface
  const geo = buildSurface(heights, nx, nz, res, x0, z0);
  const skyTex = projection ? skyMaskTexture(photo.image) : null;
  const blank = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  blank.needsUpdate = true;
  const white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  white.needsUpdate = true;
  const uniforms = {
    ...pick(shared, ['uFogColor', 'uFogNear', 'uFogFar']),
    uOrtho: { value: ortho },
    uPhoto: { value: photo },
    uSkyMask: { value: skyTex || blank },
    uPhotoDepth: { value: white },
    uPhotoR: { value: R3 },
    uPhotoPos: { value: eye.clone() },
    uPhotoF: { value: F },
    uPhotoSize: { value: new THREE.Vector2(PW, PH) },
    uDepthTexel: { value: new THREE.Vector2(1 / 1024, 1 / 1024) },
    uDepthFar: { value: DEPTH_FAR },
    uPhotoMix: { value: 0 },
    uGrade: { value: 1 },
    uStrict: { value: 1 },
    uShade: { value: 0.55 },
    uOpacity: { value: 1 },
    uBounds: { value: new THREE.Vector4(x0, z0, size, 12) },
    uHole: { value: new THREE.Vector4(cover.x, cover.z, cover.r * 0.98, 0) },
    uPhotoZone: { value: new THREE.Vector4(cover.x, cover.z, 1e5, 2e5) },
    uDim: { value: 1 },
    uSkyCut: { value: 0 },
    uFieldFade: { value: 110 },
    uContrast: { value: 1 },
    uExposure: { value: 1 },
    uBehindDim: { value: 1 },
    uMaxY: { value: 1e4 },
    uLight: { value: light },
  };
  const surfMat = new THREE.ShaderMaterial({
    vertexShader: SURF_VERT, fragmentShader: SURF_FRAG, uniforms,
    transparent: true, depthWrite: false, depthFunc: THREE.LessEqualDepth, side: THREE.DoubleSide,
  });
  const prepassMat = new THREE.ShaderMaterial({
    vertexShader: SURF_VERT, fragmentShader: SURF_FRAG, uniforms,
    defines: { DEPTH_ONLY: 1 },
    transparent: true, depthWrite: true, colorWrite: false, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  });
  const surface = new THREE.Mesh(geo, surfMat);
  const prepass = new THREE.Mesh(geo, prepassMat);
  // Underground content (pipes, shafts, glass ground) is drawn before (render order < 6.15),
  // so the street hides it when opaque and lets it through as it turns to glass.
  prepass.renderOrder = 6.15;
  surface.renderOrder = 6.2;
  for (const o of [surface, prepass]) o.frustumCulled = false;
  group.add(prepass, surface);

  // Depth map of the surface seen from the photo camera (visibility test of the projection).
  let depthRT = null;
  const photoCam = new THREE.PerspectiveCamera(poseRaw.vfov_deg, PW / PH, 0.3, DEPTH_FAR);
  photoCam.matrixAutoUpdate = false;
  photoCam.matrixWorld.makeBasis(right, down.clone().negate(), fwd.clone().negate()).setPosition(eye);
  photoCam.matrixWorldInverse.copy(photoCam.matrixWorld).invert();
  photoCam.updateProjectionMatrix();
  if (projection) {
    const dw = lite ? 1024 : 2048;
    const dh = Math.round((dw * PH) / PW);
    depthRT = new THREE.WebGLRenderTarget(dw, dh, {
      type: THREE.UnsignedByteType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      generateMipmaps: false, depthBuffer: true,
    });
    const depthMat = new THREE.ShaderMaterial({
      vertexShader: DEPTH_VERT, fragmentShader: DEPTH_FRAG,
      uniforms: { uPhotoR: { value: R3 }, uPhotoPos: { value: eye }, uDepthFar: { value: DEPTH_FAR } },
      side: THREE.DoubleSide,
    });
    const depthScene = new THREE.Scene();
    const dm = new THREE.Mesh(geo, depthMat);
    dm.frustumCulled = false;
    depthScene.add(dm);
    const r = viewer.renderer;
    const prevTarget = r.getRenderTarget();
    const prevColor = r.getClearColor(new THREE.Color());
    const prevAlpha = r.getClearAlpha();
    r.setRenderTarget(depthRT);
    r.setClearColor(0xffffff, 1);
    r.clear(true, true, true);
    r.render(depthScene, photoCam);
    r.setRenderTarget(prevTarget);
    r.setClearColor(prevColor, prevAlpha);
    depthMat.dispose();
    uniforms.uPhotoDepth.value = depthRT.texture;
    uniforms.uDepthTexel.value.set(1 / dw, 1 / dh);
  }

  // -------------------------------------------------------------- road glass (road level, S4)
  // Clear glass at the road level around the open manhole: a bright rim on the hole, a faint
  // sheet fading out a few metres away. Gives the top of the depth dimension.
  const GLASS_R = 3.4;
  const glassMat = new THREE.ShaderMaterial({
    uniforms: { uOpacity: { value: 0 }, uRin: { value: cover.r }, uRout: { value: GLASS_R } },
    vertexShader: /* glsl */`
      varying vec2 vP;
      void main() {
        vP = position.xy;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */`
      uniform float uOpacity;
      uniform float uRin;
      uniform float uRout;
      varying vec2 vP;
      void main() {
        float r = length(vP);
        float sheet = 1.0 - smoothstep(uRout * 0.45, uRout, r);
        float rim = exp(-pow((r - uRin) / 0.022, 2.0));
        float halo = exp(-pow((r - uRin) / 0.14, 2.0));
        float a = uOpacity * (0.1 * sheet + 0.85 * rim + 0.12 * halo);
        vec3 c = mix(vec3(0.66, 0.77, 0.92), vec3(0.96, 0.98, 1.0), rim);
        gl_FragColor = vec4(c, a);
        #include <colorspace_fragment>
      }`,
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
  });
  const glass = new THREE.Mesh(new THREE.RingGeometry(cover.r, GLASS_R, 128, 1), glassMat);
  glass.rotation.x = -Math.PI / 2;
  glass.position.set(cover.x, cover.y + 0.015, cover.z);
  glass.renderOrder = 6.3;
  glass.visible = false;
  group.add(glass);

  // -------------------------------------------------------------- sky backdrop (photo sky)
  let skyMesh = null;
  const skyMat = projection ? new THREE.ShaderMaterial({
    vertexShader: SKY_VERT, fragmentShader: SKY_FRAG,
    uniforms: { uPhoto: { value: photo }, uSkyMask: { value: skyTex }, uOpacity: { value: 0 } },
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
  }) : null;
  if (projection) {
    const s = 600;
    const corners = [pixelPoint(0, 0, s), pixelPoint(PW, 0, s), pixelPoint(0, PH, s), pixelPoint(PW, PH, s)];
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(corners.flatMap((p) => [p.x, p.y, p.z]), 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1], 2));
    g.setIndex([0, 2, 1, 1, 2, 3]);
    skyMesh = new THREE.Mesh(g, skyMat);
    skyMesh.renderOrder = 0.5;
    skyMesh.frustumCulled = false;
    group.add(skyMesh);
  }

  // -------------------------------------------------------------- cover, hole, shaft
  const coverMats = [false, true, false].map((textured) => new THREE.ShaderMaterial({
    vertexShader: COVER_VERT, fragmentShader: COVER_FRAG,
    uniforms: {
      ...pick(shared, ['uFogColor', 'uFogNear', 'uFogFar']),
      uMap: { value: coverTex }, uTextured: { value: textured ? 1 : 0 }, uOpacity: { value: 1 }, uLight: { value: light },
    },
    transparent: true,
  }));
  const coverGeo = new THREE.CylinderGeometry(cover.r, cover.r, 0.05, 56, 1, false);
  // Top cap uv: north up in the texture, like the aerial photo.
  const coverMesh = new THREE.Mesh(coverGeo, coverMats);
  coverMesh.renderOrder = 6.3;
  coverMesh.visible = false;
  group.add(coverMesh);

  const shaftH = Math.max(0.3, shaftDepth);
  const shaftUniforms = {
    uTop: { value: cover.y }, uDepth: { value: shaftH }, uGlow: { value: new THREE.Color('#F5A524') }, uOpacity: { value: 0 },
  };
  const shaftGeo = new THREE.CylinderGeometry(cover.r * 0.98, cover.r * 0.98, shaftH, 40, 1, true);
  shaftGeo.translate(0, -shaftH / 2, 0);
  const shaftMesh = new THREE.Mesh(shaftGeo, new THREE.ShaderMaterial({
    vertexShader: SHAFT_VERT, fragmentShader: SHAFT_FRAG, uniforms: shaftUniforms,
    transparent: true, depthWrite: false, side: THREE.BackSide,
  }));
  shaftMesh.position.set(cover.x, cover.y, cover.z);
  shaftMesh.renderOrder = 6.25;
  shaftMesh.visible = false;
  group.add(shaftMesh);

  // -------------------------------------------------------------- ring on the cover
  const ringSegs = [];
  const RN = 96;
  const ringPt = (k) => new THREE.Vector3(
    cover.x + RING_R * Math.cos((k / RN) * Math.PI * 2),
    sample(cover.x + RING_R * Math.cos((k / RN) * Math.PI * 2), cover.z + RING_R * Math.sin((k / RN) * Math.PI * 2)) + 0.03,
    cover.z + RING_R * Math.sin((k / RN) * Math.PI * 2),
  );
  for (let k = 0; k < RN; k++) ringSegs.push([ringPt(k), ringPt(k + 1), 1]);
  const ringMat = lineMaterial('#F4F7FB', 3, resolution);
  const ring = new THREE.Mesh(lineGeometry(ringSegs), ringMat);
  ring.renderOrder = 9.6;
  ring.frustumCulled = false;
  group.add(ring);

  // -------------------------------------------------------------- floating frame of the photo
  const fc = [pixelPoint(0, 0, FRAME_DIST), pixelPoint(PW, 0, FRAME_DIST), pixelPoint(0, PH, FRAME_DIST), pixelPoint(PW, PH, FRAME_DIST)];
  const frameGeo = new THREE.BufferGeometry();
  frameGeo.setAttribute('position', new THREE.Float32BufferAttribute(fc.flatMap((p) => [p.x, p.y, p.z]), 3));
  frameGeo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1], 2));
  frameGeo.setIndex([0, 2, 1, 1, 2, 3]);
  const frameMat = new THREE.ShaderMaterial({
    vertexShader: SKY_VERT, fragmentShader: FRAME_FRAG,
    uniforms: { uPhoto: { value: photo }, uOpacity: { value: 0 } },
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
  });
  const frame = new THREE.Mesh(frameGeo, frameMat);
  frame.renderOrder = 9.3;
  frame.frustumCulled = false;
  group.add(frame);

  // Frame border (bright) and camera pyramid (faint): from the eye to the frame corners.
  const [tl, tr, bl, br] = fc;
  const borderMat = lineMaterial('#F4F7FB', 2.2, resolution);
  const border = new THREE.Mesh(lineGeometry([[tl, tr], [tr, br], [br, bl], [bl, tl]]), borderMat);
  const pyramidMat = lineMaterial('#DCE6F2', 1.4, resolution);
  const pyramid = new THREE.Mesh(lineGeometry([[eye, tl, 0.55], [eye, tr, 0.55], [eye, bl, 0.55], [eye, br, 0.55]]), pyramidMat);
  // Ray from the cover as seen in the photo (on the frame) to the real cover, and a small
  // ellipse around the cover in the photo.
  const coverPx = (() => {
    const v = new THREE.Vector3(cover.x, cover.y, cover.z).sub(eye).applyMatrix3(R3);
    return [(F * v.x) / v.z + PW / 2, (F * v.y) / v.z + PH / 2, v.z];
  })();
  const onFrame = pixelPoint(coverPx[0], coverPx[1], FRAME_DIST);
  const coverC = new THREE.Vector3(cover.x, cover.y + 0.03, cover.z);
  const toCover = coverC.clone().sub(onFrame);
  const rayEnd = coverC.clone().addScaledVector(toCover.clone().normalize(), -RING_R * 0.9);
  const ellipse = [];
  const EN = 48;
  const erx = (RING_R * F) / coverPx[2];
  const ery = erx * 0.36;
  const ePt = (k) => pixelPoint(coverPx[0] + erx * Math.cos((k / EN) * Math.PI * 2), coverPx[1] + ery * Math.sin((k / EN) * Math.PI * 2), FRAME_DIST - 0.01);
  for (let k = 0; k < EN; k++) ellipse.push([ePt(k), ePt(k + 1), 1]);
  const rayMat = lineMaterial('#F4F7FB', 1.8, resolution);
  const ray = new THREE.Mesh(lineGeometry([[pixelPoint(coverPx[0], coverPx[1] + ery, FRAME_DIST), rayEnd, 0.85], ...ellipse]), rayMat);
  for (const [o, ro] of [[border, 9.5], [pyramid, 9.4], [ray, 9.55]]) {
    o.renderOrder = ro;
    o.frustumCulled = false;
    group.add(o);
  }

  // -------------------------------------------------------------- state
  const state = {
    opacity: 1, ring: 0, frame: 0, lines: 0, shaft: 0, sky: 0, skyCut: 0, roadGlass: 0,
    cover: { show: 1, lift: 0, slide: 0, open: 0 },
    lineScale: 1,
  };
  const slide = new THREE.Vector2(...slideDir).normalize();

  function applyCover() {
    const c = state.cover;
    const a = state.opacity * c.show;
    coverMesh.visible = a > 0.003;
    for (const m of coverMats) m.uniforms.uOpacity.value = a;
    const lift = c.lift;
    const tilt = Math.sin(Math.min(1, c.slide / 0.9) * Math.PI) * 0.06;
    const px = cover.x + slide.x * c.slide;
    const pz = cover.z + slide.y * c.slide;
    const ground = sample(px, pz);
    coverMesh.position.set(px, Math.max(ground, cover.y) + 0.025 + lift, pz);
    coverMesh.rotation.set(tilt, 0, 0);
    const open = c.open > 0.5 ? 1 : 0;
    uniforms.uHole.value.w = open;
    shaftMesh.visible = open && state.opacity * state.shaft > 0.003;
    shaftUniforms.uOpacity.value = state.opacity * state.shaft;
  }

  function applyAll() {
    const a = state.opacity;
    uniforms.uOpacity.value = a;
    surface.visible = a > 0.003;
    prepass.visible = a > 0.25;
    if (skyMat) {
      skyMat.uniforms.uOpacity.value = state.sky;
      skyMesh.visible = state.sky > 0.003;
    }
    uniforms.uSkyCut.value = skyMat ? state.skyCut : 0;
    glassMat.uniforms.uOpacity.value = state.roadGlass;
    glass.visible = state.roadGlass > 0.003;
    ringMat.uniforms.uOpacity.value = state.ring;
    ring.visible = state.ring > 0.003;
    frameMat.uniforms.uOpacity.value = state.frame;
    frame.visible = state.frame > 0.003;
    borderMat.uniforms.uOpacity.value = state.frame * 0.95;
    pyramidMat.uniforms.uOpacity.value = state.lines;
    rayMat.uniforms.uOpacity.value = state.lines;
    border.visible = state.frame > 0.003;
    pyramid.visible = state.lines > 0.003;
    ray.visible = state.lines > 0.003;
    applyCover();
  }

  // Line widths in drawing-buffer pixels, refreshed before each render.
  const widths = new Map([[ringMat, 3], [borderMat, 2.2], [pyramidMat, 1.4], [rayMat, 1.8]]);
  viewer.onBeforeRender.push(() => {
    const r = viewer.renderer;
    const v = r.getDrawingBufferSize(new THREE.Vector2());
    resolution.value.copy(v);
    const k = state.lineScale * r.getPixelRatio();
    for (const [m, w] of widths) m.uniforms.uWidth.value = w * k;
  });

  const street = {
    info, group, cover, eye, fwd, right, down, F, PW, PH, photoCam, projection,
    heightAt: sample,
    pixelPoint,
    coverPixel: coverPx,
    framePoint: (u, v) => pixelPoint(u, v, FRAME_DIST),
    frameCorners: fc,
    /** Whole street layer opacity (surface, cover, shaft). */
    setOpacity(a) { state.opacity = a; applyAll(); },
    /**
     * Partial update: { photoMix, grade, strict, photoZone: [r0, r1] (m), dim, shade, fieldFade (px), contrast, exposure, behindDim, maxRise (m), roadGlass, sky, skyCut, ring,
     *   frame, lines, shaft,
     *   cover: { show, lift (m), slide (m), open (0/1) }, lineScale }
     */
    set(p) {
      if (p.photoMix !== undefined) uniforms.uPhotoMix.value = projection ? p.photoMix : 0;
      if (p.grade !== undefined) uniforms.uGrade.value = p.grade;
      if (p.strict !== undefined) uniforms.uStrict.value = p.strict;
      if (p.dim !== undefined) uniforms.uDim.value = p.dim;
      if (p.photoZone !== undefined) uniforms.uPhotoZone.value.set(cover.x, cover.z, p.photoZone[0], p.photoZone[1]);
      if (p.shade !== undefined) uniforms.uShade.value = p.shade;
      if (p.fieldFade !== undefined) uniforms.uFieldFade.value = Math.max(1, p.fieldFade);
      if (p.contrast !== undefined) uniforms.uContrast.value = p.contrast;
      if (p.exposure !== undefined) uniforms.uExposure.value = p.exposure;
      if (p.behindDim !== undefined) uniforms.uBehindDim.value = p.behindDim;
      if (p.maxRise !== undefined) uniforms.uMaxY.value = cover.y + p.maxRise;
      for (const k of ['sky', 'skyCut', 'roadGlass', 'ring', 'frame', 'lines', 'shaft', 'lineScale']) if (p[k] !== undefined) state[k] = p[k];
      if (p.cover) Object.assign(state.cover, p.cover);
      applyAll();
    },
    dispose() {
      group.clear();
      geo.dispose();
      for (const t of [ortho, coverTex, photo, skyTex, blank, white]) if (t) t.dispose();
      if (depthRT) depthRT.dispose();
    },
  };
  group.userData.setOpacity = (a) => street.setOpacity(a);
  street.set({});
  return street;
}
