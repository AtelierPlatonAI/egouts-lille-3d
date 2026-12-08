// Buildings from IGN BD TOPO, fetched live (WFS with CORS), drawn as translucent extrusions
// with fine edges. Failure is silent apart from a short message handled by the caller.

import * as THREE from 'three';
import { shared, FOG_GLSL, COLORS, pick, designAlpha } from './scene.js';
import { X0, Y0 } from './geo.js';

const WFS = 'https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature'
  + '&TYPENAMES=BDTOPO_V3:batiment&OUTPUTFORMAT=application/json&SRSNAME=EPSG:2154&COUNT=5000';
const DEFAULT_HEIGHT = 9;
const A_FILL = designAlpha(0.10, COLORS.building);
const A_EDGE = designAlpha(0.35, COLORS.building);
const CORNER_COS = Math.cos((28 * Math.PI) / 180); // vertical edge only where the outline turns

const VERT = /* glsl */`
varying vec3 vW;
varying float vDepth;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vW = wp.xyz;
  vec4 mv = viewMatrix * wp;
  vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;

const FRAG = /* glsl */`
${FOG_GLSL}
uniform vec3 uColor;
uniform float uOpacity;
uniform vec2 uCenter;
uniform float uRadius;
varying vec3 vW;
varying float vDepth;
void main() {
  float r = length(vW.xz - uCenter);
  float a = uOpacity * (1.0 - smoothstep(uRadius * 0.7, uRadius, r)) * (1.0 - fogAmount(vDepth));
  if (a < 0.002) discard;
  gl_FragColor = vec4(uColor, a);
  #include <colorspace_fragment>
}`;

function material(opacity) {
  return new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: {
      ...pick(shared, ['uFogColor', 'uFogNear', 'uFogFar']),
      uColor: { value: new THREE.Color(COLORS.building) },
      uOpacity: { value: opacity },
      uCenter: { value: new THREE.Vector2() },
      uRadius: { value: 350 },
    },
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
}

export class Buildings {
  constructor(viewer, { heightAt } = {}) {
    this.viewer = viewer;
    this.heightAt = heightAt || (() => null);
    this.group = viewer.groups.buildings;
    this.fillMat = material(A_FILL);
    this.edgeMat = material(A_EDGE);
    // Depth pre-pass: only the front-most surface gets the veil (no milky build-up where many
    // walls overlap) and edges hidden behind a facade are not drawn. Pipes and ground are drawn
    // before it (lower renderOrder), so they stay visible through the veil.
    this.depthMat = new THREE.MeshBasicMaterial({
      colorWrite: false, depthWrite: true, transparent: true, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 2,
    });
    this.fillMat.depthFunc = THREE.LessEqualDepth;
    this.fillMat.polygonOffset = true;
    this.fillMat.polygonOffsetFactor = 1;
    this.fillMat.polygonOffsetUnits = 2;
    this.depth = null;
    this.fill = null;
    this.edges = null;
    this.center = null;
    this.radius = 0;
    this.abort = null;
    this.count = 0;
  }

  async load(x, z, radius) {
    if (this.abort) this.abort.abort();
    const ctrl = new AbortController();
    this.abort = ctrl;
    const timer = setTimeout(() => ctrl.abort(), 20000);
    const X = x + X0;
    const Y = Y0 - z;
    const bbox = [X - radius, Y - radius, X + radius, Y + radius].map((v) => v.toFixed(1)).join(',');
    const url = `${WFS}&BBOX=${bbox},urn:ogc:def:crs:EPSG::2154`;
    let data;
    try {
      const res = await fetch(url, { signal: ctrl.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!res.ok) throw new Error(`WFS HTTP ${res.status}`);
      data = await res.json();
    } finally {
      clearTimeout(timer);
      if (this.abort === ctrl) this.abort = null;
    }
    this.build(data, x, z, radius);
    return this.count;
  }

  build(fc, cx, cz, radius) {
    const fillPos = [];
    const edgePos = [];
    let count = 0;
    for (const f of fc.features || []) {
      const geom = f.geometry;
      if (!geom) continue;
      const polys = geom.type === 'MultiPolygon' ? geom.coordinates : geom.type === 'Polygon' ? [geom.coordinates] : [];
      const pr = f.properties || {};
      for (const poly of polys) {
        const rings = poly.map((ring) => {
          const pts = ring.map((c) => [c[0] - X0, Y0 - c[1], c[2]]);
          const a = pts[0];
          const b = pts[pts.length - 1];
          if (pts.length > 1 && a[0] === b[0] && a[1] === b[1]) pts.pop();
          return pts;
        }).filter((r) => r.length >= 3);
        if (!rings.length) continue;
        const outer = rings[0];
        let mx = 0;
        let mz = 0;
        for (const p of outer) { mx += p[0]; mz += p[1]; }
        mx /= outer.length;
        mz /= outer.length;
        if (Math.hypot(mx - cx, mz - cz) > radius) continue;
        const hgt = Number.isFinite(pr.hauteur) && pr.hauteur > 0 ? pr.hauteur : null;
        let base = Number.isFinite(pr.altitude_minimale_sol) ? pr.altitude_minimale_sol : null;
        if (base === null) {
          const zs = outer.map((p) => p[2]).filter(Number.isFinite);
          if (zs.length && hgt !== null) base = Math.min(...zs) - hgt;
        }
        if (base === null) base = this.heightAt(mx, mz) ?? 20;
        let top = base + (hgt ?? DEFAULT_HEIGHT);
        if (hgt === null && Number.isFinite(pr.altitude_maximale_toit) && pr.altitude_maximale_toit > base + 2) {
          top = pr.altitude_maximale_toit;
        }
        this.addPrism(rings, base, top, fillPos, edgePos);
        count++;
      }
    }
    this.dispose();
    const fg = new THREE.BufferGeometry();
    fg.setAttribute('position', new THREE.Float32BufferAttribute(fillPos, 3));
    const eg = new THREE.BufferGeometry();
    eg.setAttribute('position', new THREE.Float32BufferAttribute(edgePos, 3));
    this.depth = new THREE.Mesh(fg, this.depthMat);
    this.fill = new THREE.Mesh(fg, this.fillMat);
    this.edges = new THREE.LineSegments(eg, this.edgeMat);
    this.depth.renderOrder = 6.5;
    this.fill.renderOrder = 7;
    this.edges.renderOrder = 7.1;
    for (const o of [this.depth, this.fill, this.edges]) o.frustumCulled = false;
    this.group.add(this.depth, this.fill, this.edges);
    for (const m of [this.fillMat, this.edgeMat]) {
      m.uniforms.uCenter.value.set(cx, cz);
      m.uniforms.uRadius.value = radius;
    }
    this.center = [cx, cz];
    this.radius = radius;
    this.count = count;
  }

  addPrism(rings, base, top, F, E) {
    // Roof (triangulated with holes) and walls; edges as an EdgesGeometry would keep them:
    // outlines at roof and base, vertical lines only at real corners.
    const contour = rings[0].map((p) => new THREE.Vector2(p[0], p[1]));
    const holes = rings.slice(1).map((r) => r.map((p) => new THREE.Vector2(p[0], p[1])));
    let tris = [];
    try {
      tris = THREE.ShapeUtils.triangulateShape(contour, holes);
    } catch (e) {
      tris = [];
    }
    const all = contour.concat(...holes);
    for (const t of tris) {
      for (const k of t) F.push(all[k].x, top, all[k].y);
    }
    for (const ring of rings) {
      const n = ring.length;
      for (let i = 0; i < n; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % n];
        F.push(a[0], base, a[1], b[0], base, b[1], b[0], top, b[1]);
        F.push(a[0], base, a[1], b[0], top, b[1], a[0], top, a[1]);
        E.push(a[0], top, a[1], b[0], top, b[1]);
        E.push(a[0], base, a[1], b[0], base, b[1]);
        const p = ring[(i - 1 + n) % n];
        const d1x = a[0] - p[0];
        const d1z = a[1] - p[1];
        const d2x = b[0] - a[0];
        const d2z = b[1] - a[1];
        const l = Math.hypot(d1x, d1z) * Math.hypot(d2x, d2z);
        if (l > 0 && (d1x * d2x + d1z * d2z) / l < CORNER_COS) E.push(a[0], base, a[1], a[0], top, a[1]);
      }
    }
  }

  setOpacity(a) {
    this.fillMat.uniforms.uOpacity.value = A_FILL * a;
    this.edgeMat.uniforms.uOpacity.value = A_EDGE * a;
    this.group.visible = a > 0.003;
  }

  dispose() {
    if (this.depth) this.group.remove(this.depth);
    for (const o of [this.fill, this.edges]) {
      if (o) { this.group.remove(o); o.geometry.dispose(); }
    }
    this.depth = null;
    this.fill = null;
    this.edges = null;
  }
}
