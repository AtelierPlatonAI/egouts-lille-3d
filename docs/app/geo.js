// Lambert-93 (EPSG:2154) forward projection on the GRS80 ellipsoid (standard IGN formulas),
// plus conversions between Lambert-93 and the three.js world used by the app.
// World: x = X - X0 (east), y = altitude NGF (up), z = -(Y - Y0) (north is -z).

const A = 6378137.0;                 // GRS80 semi-major axis
const F = 1 / 298.257222101;         // GRS80 flattening
const E2 = F * (2 - F);
const E = Math.sqrt(E2);
const DEG = Math.PI / 180;

const LON0 = 3 * DEG;
const LAT0 = 46.5 * DEG;
const LAT1 = 44 * DEG;
const LAT2 = 49 * DEG;
const FALSE_E = 700000;
const FALSE_N = 6600000;

export const X0 = 704000;
export const Y0 = 7059000;

function mFn(phi) {
  const s = Math.sin(phi);
  return Math.cos(phi) / Math.sqrt(1 - E2 * s * s);
}

function tFn(phi) {
  const s = Math.sin(phi);
  return Math.tan(Math.PI / 4 - phi / 2) / Math.pow((1 - E * s) / (1 + E * s), E / 2);
}

const M1 = mFn(LAT1);
const M2 = mFn(LAT2);
const T1 = tFn(LAT1);
const T2 = tFn(LAT2);
const N = (Math.log(M1) - Math.log(M2)) / (Math.log(T1) - Math.log(T2));
const FF = M1 / (N * Math.pow(T1, N));
const RHO0 = A * FF * Math.pow(tFn(LAT0), N);

/** Longitude, latitude in degrees (WGS84, treated as GRS80) to Lambert-93 [X, Y] in meters. */
export function lonLatToL93(lon, lat) {
  const phi = lat * DEG;
  const rho = A * FF * Math.pow(tFn(phi), N);
  const theta = N * (lon * DEG - LON0);
  return [FALSE_E + rho * Math.sin(theta), FALSE_N + RHO0 - rho * Math.cos(theta)];
}

/** Lambert-93 [X, Y] to Longitude, latitude in degrees (iterative inverse). */
export function l93ToLonLat(X, Y) {
  const dx = X - FALSE_E;
  const dy = RHO0 - (Y - FALSE_N);
  const rho = Math.sign(N) * Math.hypot(dx, dy);
  const theta = Math.atan2(dx, dy);
  const t = Math.pow(rho / (A * FF), 1 / N);
  let phi = Math.PI / 2 - 2 * Math.atan(t);
  for (let i = 0; i < 12; i++) {
    const s = Math.sin(phi);
    phi = Math.PI / 2 - 2 * Math.atan(t * Math.pow((1 - E * s) / (1 + E * s), E / 2));
  }
  return [(theta / N + LON0) / DEG, phi / DEG];
}

/** Lambert-93 to world [x, z]. */
export function l93ToWorld(X, Y) {
  return [X - X0, -(Y - Y0)];
}

/** World [x, z] to Lambert-93 [X, Y]. */
export function worldToL93(x, z) {
  return [x + X0, Y0 - z];
}

/** Longitude, latitude to world [x, z]. */
export function lonLatToWorld(lon, lat) {
  const [X, Y] = lonLatToL93(lon, lat);
  return l93ToWorld(X, Y);
}
