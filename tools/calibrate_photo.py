"""Calibrate the pose of the Panoramax photo in the world frame of the 3D street (contract section 8).

Control points were picked by hand on enlarged crops of data/photo/ballon.jpg (pixels of the 2448x2048
image) and of docs/data/street/ballon_ortho.jpg (offsets in meters from the hero manhole: dx east,
dn north). Heights come from the surface model of the same folder (road level, median of the pixels
around the point). The pose (position, yaw, pitch, roll, focal length, radial distortion k1) is solved
with OpenCV solvePnP for the starting point, then a weighted least squares refinement (scipy).

Writes docs/data/street/photo_pose.json (and photo_undistorted.jpg only if the distortion is significant).

World frame (contract section 2): x east, y up (altitude, m), z south (north is -z).
Pose convention written in the JSON:
  yaw_deg    azimuth of the optical axis, clockwise from north (90 = looking east)
  pitch_deg  positive when the camera looks up
  roll_deg   positive when the camera is turned clockwise about its axis (right side goes down)
  rotation   3x3 matrix, rows = camera right, down, forward axes in world coordinates (OpenCV camera),
             so p_camera = rotation @ (p_world - position)
Pinhole with the principal point at the image center and focal f_px (square pixels), then radial
distortion on the pixel offset d from the center: d_distorted = d * (1 + k1 r^2 + k2 r^4), with r = |d| / half
diagonal of the image (pixels), d taken on the ideal (undistorted) pinhole image.

Usage: calibrate_photo.py [--preview OUT.png]
"""
import json
import math
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw
from scipy.optimize import least_squares

ROOT = Path(__file__).resolve().parent.parent
STREET = ROOT / "docs" / "data" / "street"
SCENE = ROOT / "docs" / "data" / "scene" / "ballon.json"
PHOTO = ROOT / "data" / "photo" / "ballon.jpg"
PHOTO_META = ROOT / "data" / "photo" / "ballon.json"

IMAGE_W, IMAGE_H = 2448, 2048
CX, CY = IMAGE_W / 2.0, IMAGE_H / 2.0
HALF_DIAG = math.hypot(CX, CY)
SIGMA_GROUND_PX = 3.0     # assumed pick accuracy of the ground control points
SIGMA_LINE_PX = 1.5       # accuracy of the traced straight line used for the distortion
SIGMA_ROLL_DEG = 0.3      # prior on the roll around the metadata value (the horizon and the lamp pole lean agree with it)
SIGNIFICANT_CHI2 = 25.0   # distortion kept only if it lowers the weighted chi-square by more than this

# name, photo pixel (u, v), offset from the hero manhole in meters (dx east, dn north), height mode.
# Heights: "hero" = DEM ground at the manhole, "road" = surface model at road level around the point.
CONTROL_POINTS = [
    ("cover_center", (1200, 1865), (0.00, 0.00), "hero"),
    ("dash1_near_end", (1078.0, 1420.0), (16.50, -2.08), "road"),
    ("dash1_far_end", (1091.5, 1407.5), (19.35, -2.59), "road"),
    ("dash2_near_end", (1093.5, 1401.5), (20.74, -2.93), "road"),
    ("dash2_far_end", (1106.0, 1392.0), (23.67, -3.54), "road"),
    ("dash3_near_end", (1107.0, 1388.0), (25.00, -3.84), "road"),
    ("dash3_far_end", (1115.0, 1381.0), (28.00, -4.47), "road"),
    ("crossing_bar3_center", (1007.0, 1371.5), (30.85, -2.30), "road"),
    ("crossing_bar4_center", (1063.0, 1371.5), (30.50, -3.58), "road"),
    ("crossing_bar5_center", (1124.0, 1371.0), (30.30, -4.82), "road"),
    ("crossing_bar7_center", (1226.0, 1377.0), (29.70, -7.40), "road"),
]
# Crown tops (photo pixel of the highest visible leaves, relief peak position). Not used in the solve:
# the smoothed surface model is 1 to 2 m below the real crown tip, so they only check the skyline.
CHECK_POINTS = [
    ("tree_center_top", (1075.0, 628.0), (58.8, -7.8), "peak"),
    ("tree_small_top", (1460.0, 952.0), (78.8, -33.8), "peak"),
    ("tree_dark_top", (1830.0, 968.0), (65.8, -51.2), "peak"),
]
# A long straight white line (road marking) traced in the photo: used only to measure the lens distortion.
LINE_GUESS = ((540.0, 2048.0), (990.0, 1540.0))
LINE_ROWS = range(1560, 2040, 15)


def load_height():
    info = json.loads((STREET / "ballon.json").read_text())
    nx, nz = info["grid"]
    arr = np.frombuffer((STREET / info["height_file"]).read_bytes(), dtype="<f4").reshape(nz, nx)
    return info, arr


def height_at(grid, res, dx, dn, mode, radius=0.6):
    """Surface model around (dx, dn) in meters from the grid center: median (road) or max (peak)."""
    n = grid.shape[0]
    c0 = int(math.floor((dx - radius) / res + n / 2))
    c1 = int(math.floor((dx + radius) / res + n / 2)) + 1
    r0 = int(math.floor((-dn - radius) / res + n / 2))
    r1 = int(math.floor((-dn + radius) / res + n / 2)) + 1
    sub = grid[r0:r1, c0:c1]
    return float(sub.max() if mode == "peak" else np.median(sub))


def rotation(yaw_deg, pitch_deg, roll_deg):
    """Rows = right, down, forward in world axes (x east, y up, z south)."""
    yaw, pitch, roll = np.radians([yaw_deg, pitch_deg, roll_deg])
    fwd = np.array([math.cos(pitch) * math.sin(yaw), math.sin(pitch), -math.cos(pitch) * math.cos(yaw)])
    right0 = np.array([math.cos(yaw), 0.0, math.sin(yaw)])
    up0 = np.cross(right0, fwd)
    right = right0 * math.cos(roll) - up0 * math.sin(roll)
    down = np.cross(fwd, right)
    return np.stack([right, down, fwd])


def project(pos, world_pts, yaw, pitch, roll, focal, k1, k2):
    pc = (np.asarray(world_pts, float) - pos) @ rotation(yaw, pitch, roll).T
    dx, dy = focal * pc[:, 0] / pc[:, 2], focal * pc[:, 1] / pc[:, 2]
    rho2 = (dx ** 2 + dy ** 2) / HALF_DIAG ** 2
    fac = 1 + k1 * rho2 + k2 * rho2 ** 2
    return np.stack([CX + dx * fac, CY + dy * fac], axis=1), pc[:, 2]


def undistort_offsets(uv, k1, k2):
    """Pixel offsets from the center on the ideal pinhole image (fixed point inversion)."""
    d = np.asarray(uv, float) - [CX, CY]
    u = d.copy()
    for _ in range(40):
        rho2 = (u ** 2).sum(axis=1) / HALF_DIAG ** 2
        u = d / (1 + k1 * rho2 + k2 * rho2 ** 2)[:, None]
    return u


def trace_white_line(gray):
    """Centroid of the bright line pixels on a set of rows (sub-pixel), starting from LINE_GUESS."""
    (xa, ya), (xb, yb) = LINE_GUESS
    pts = []
    for y in LINE_ROWS:
        xg = xa + (ya - y) * (xb - xa) / (ya - yb)
        x0, x1 = int(xg - 50), int(xg + 50)
        row = gray[y - 2:y + 3, x0:x1].mean(axis=0)
        w = np.clip(row - np.median(row) - 25, 0, None)
        if w.sum() < 50:
            continue
        pts.append((x0 + (w * np.arange(len(w))).sum() / w.sum(), float(y)))
    return np.array(pts)


def line_distances(uv, k1, k2):
    """Perpendicular distances (px) of the undistorted points to their best-fit straight line."""
    u = undistort_offsets(uv, k1, k2)
    c = u - u.mean(axis=0)
    normal = np.linalg.svd(c, full_matrices=False)[2][-1]
    return c @ normal


def pack(p):
    return dict(pos=p[:3], yaw=p[3], pitch=p[4], roll=p[5], focal=p[6], k1=p[7], k2=0.0)


def residuals(p, world, px, sigma, line_uv, roll_ref, free_k):
    q = p if free_k else np.r_[p, 0.0]
    d = pack(q)
    uv, _ = project(d["pos"], world, d["yaw"], d["pitch"], d["roll"], d["focal"], d["k1"], 0.0)
    res = [((uv - px) / sigma[:, None]).ravel(), [(d["roll"] - roll_ref) / SIGMA_ROLL_DEG]]
    res.append(line_distances(line_uv, d["k1"], 0.0) / SIGMA_LINE_PX)
    return np.concatenate(res)


def solve(world, px, sigma, line_uv, start_pos, yaw0, pitch0, roll_ref, focal0):
    """solvePnP start, then least squares on [x, y, z, yaw, pitch, roll, f, k1]."""
    k = np.array([[focal0, 0, CX], [0, focal0, CY], [0, 0, 1.0]])
    ok, rvec, tvec = cv2.solvePnP(world.astype(np.float64), px.astype(np.float64), k, None,
                                  flags=cv2.SOLVEPNP_ITERATIVE)
    p0 = np.r_[start_pos, yaw0, pitch0, roll_ref, focal0, 0.0]
    if ok:  # world -> camera: pc = R (pw - pos), so pos = -R^T t
        rmat = cv2.Rodrigues(rvec)[0]
        pos = (-rmat.T @ tvec).ravel()
        fwd = rmat[2]
        yaw = math.degrees(math.atan2(fwd[0], -fwd[2])) % 360.0
        pitch = math.degrees(math.asin(fwd[1]))
        print(f"solvePnP start: dx={pos[0] - world[0, 0]:.2f} dn={world[0, 2] - pos[2]:.2f} yaw={yaw:.1f} pitch={pitch:.1f}")
        if abs(pos - start_pos).max() < 10:
            p0 = np.r_[pos, yaw, pitch, roll_ref, focal0, 0.0]
    scales = [1, 1, 1, 1, 1, 1, 100, 0.05]
    out = {}
    for free_k in (False, True):
        x0 = p0 if free_k else p0[:7]
        s = least_squares(residuals, x0, x_scale=scales if free_k else scales[:7],
                          args=(world, px, sigma, line_uv, roll_ref, free_k))
        out[free_k] = (s.x if free_k else np.r_[s.x, 0.0], 2.0 * s.cost)  # weighted chi-square
    return out


def preview(pose, world_pts, names, px, check, height, res, out_path):
    """Photo + projected control points (cross) vs picked (circle), 5 m ground grid, surface-model skyline."""
    img = Image.open(PHOTO).convert("RGB")
    d = ImageDraw.Draw(img)
    pos, ang = np.array(pose["position"]), pose
    args = (ang["yaw_deg"], ang["pitch_deg"], ang["roll_deg"], pose["f_px"], pose["k1"], pose["k2"])
    wx, wy, wz = world_pts[:, 0], world_pts[:, 1], world_pts[:, 2]
    # ground plane through the road control points: y = a + b * (x - x0) + c * (z - z0)
    a = np.c_[np.ones(len(wx)), wx - wx[0], wz - wz[0]]
    coef = np.linalg.lstsq(a, wy, rcond=None)[0]
    for ex in range(-5, 36, 5):
        line = [(wx[0] + ex, coef[0] + coef[1] * ex + coef[2] * (-dn), wz[0] - dn) for dn in np.linspace(-9, 5, 15)]
        uv, z = project(pos, line, *args)
        d.line([tuple(p) for p, zz in zip(uv, z) if zz > 0], fill=(0, 200, 255), width=3)
    for dn in range(-8, 6, 4):
        line = [(wx[0] + ex, coef[0] + coef[1] * ex + coef[2] * (-dn), wz[0] - dn) for ex in np.linspace(-5, 35, 41)]
        uv, z = project(pos, line, *args)
        d.line([tuple(p) for p, zz in zip(uv, z) if zz > 0], fill=(255, 200, 0), width=3)
    # surface-model skyline (points farther than 40 m only, the near field is too sparse at 0.5 m)
    n = height.shape[0]
    idx = (np.arange(n) + 0.5) * res - n * res / 2.0
    east, north = np.meshgrid(idx, -idx)
    pts = np.stack([wx[0] + east.ravel(), height.ravel().astype(float), wz[0] - north.ravel()], axis=1)
    uv, z = project(pos, pts, *args)
    keep = (z > 40) & (z < 250) & (uv[:, 0] >= 0) & (uv[:, 0] < IMAGE_W)
    top = {}
    for b, v in zip((uv[keep, 0] // 6).astype(int), uv[keep, 1]):
        if b not in top or v < top[b]:
            top[b] = v
    d.line([(b * 6 + 3, top[b]) for b in sorted(top)], fill=(255, 0, 0), width=4)
    proj, _ = project(pos, world_pts, *args)
    for (u, v), (pu, pv) in zip(px, proj):
        d.ellipse([u - 9, v - 9, u + 9, v + 9], outline=(0, 255, 0), width=3)
        d.line([pu - 14, pv, pu + 14, pv], fill=(255, 0, 255), width=3)
        d.line([pu, pv - 14, pu, pv + 14], fill=(255, 0, 255), width=3)
    img.resize((IMAGE_W // 2, IMAGE_H // 2)).save(out_path)


def main():
    scene = json.loads(SCENE.read_text())
    meta = json.loads(PHOTO_META.read_text())
    hx, hz, hg = scene["regard"]["x"], scene["regard"]["z"], scene["regard"]["g"]
    info, grid = load_height()
    res = info["res_m"]

    def to_world(dx, dn, mode):
        y = hg if mode == "hero" else height_at(grid, res, dx, dn, mode)
        return [hx + dx, y, hz - dn]

    world = np.array([to_world(*c[2], c[3]) for c in CONTROL_POINTS])
    px = np.array([c[1] for c in CONTROL_POINTS], float)
    sigma = np.full(len(CONTROL_POINTS), SIGMA_GROUND_PX)
    gray = np.asarray(Image.open(PHOTO).convert("L"), dtype=float)
    line_uv = trace_white_line(gray)
    print(f"{len(CONTROL_POINTS)} control points, white line traced on {len(line_uv)} rows")

    cam = scene["camera"]
    start = np.array([cam["x"], hg + 1.6, cam["z"]])
    roll_ref = float(meta["roll_deg"])
    sols = solve(world, px, sigma, line_uv, start, 103.0, 12.2, roll_ref, 1450.0)
    p_zero, chi2_zero = sols[False]
    p_free, chi2_free = sols[True]
    for label, p in (("k1 = 0", p_zero), ("k1 free", p_free)):
        uv, _ = project(p[:3], world, p[3], p[4], p[5], p[6], p[7], 0.0)
        r = float(np.sqrt(((uv - px) ** 2).sum(axis=1).mean()))
        lines = np.abs(line_distances(line_uv, p[7], 0.0))
        print(f"{label}: rms {r:.2f} px, line straightness rms {np.sqrt((lines ** 2).mean()):.2f} px, k1 {p[7]:+.4f}, f {p[6]:.0f}")
    significant = chi2_zero - chi2_free > SIGNIFICANT_CHI2
    p = p_free if significant else p_zero
    print(f"distortion: chi2 {chi2_zero:.1f} (k1 = 0) vs {chi2_free:.1f} (k1 free):",
          "significant" if significant else "negligible, k1 = k2 = 0")

    uv, _ = project(p[:3], world, p[3], p[4], p[5], p[6], p[7], 0.0)
    err = np.sqrt(((uv - px) ** 2).sum(axis=1))
    rms = float(np.sqrt((err ** 2).mean()))
    for c, e in zip(CONTROL_POINTS, err):
        print(f"  {c[0]:<22} {e:5.1f} px")
    check_world = np.array([to_world(*c[2], c[3]) for c in CHECK_POINTS])
    check_px = np.array([c[1] for c in CHECK_POINTS], float)
    cuv, _ = project(p[:3], check_world, p[3], p[4], p[5], p[6], p[7], 0.0)
    for c, a, b in zip(CHECK_POINTS, check_px, cuv):
        print(f"  check {c[0]:<16} off by ({b[0] - a[0]:+.0f}, {b[1] - a[1]:+.0f}) px (not in the fit)")

    rmat = rotation(p[3], p[4], p[5])
    pose = {
        "position": [round(float(v), 2) for v in p[:3]],
        "yaw_deg": round(float(p[3]), 2),
        "pitch_deg": round(float(p[4]), 2),
        "roll_deg": round(float(p[5]), 2),
        "vfov_deg": round(math.degrees(2 * math.atan(IMAGE_H / 2 / p[6])), 2),
        "k1": round(float(p[7]), 4) if significant else 0.0,
        "k2": 0.0,
        "image_size": [IMAGE_W, IMAGE_H],
        "f_px": round(float(p[6]), 1),
        "rotation": [[round(float(v), 6) for v in row] for row in rmat],
        "convention": ("world x east, y up, z south; yaw = azimuth clockwise from north; pitch > 0 looks up; "
                       "roll > 0 = right side down; rotation rows = camera right, down, forward in world axes "
                       "(p_camera = rotation @ (p_world - position)); pinhole centered, f_px square pixels; "
                       "k1, k2: d_dist = d * (1 + k1 r^2 + k2 r^4), r = |d| / half diagonal (px), d on the ideal image"),
        "control_points": [
            {"name": c[0], "px": [float(c[1][0]), float(c[1][1])], "world": [round(w, 2) for w in wp]}
            for c, wp in zip(CONTROL_POINTS, world)
        ],
        "rms_px": round(rms, 2),
        "check_points_not_in_fit": [
            {"name": c[0], "px": list(c[1]), "world": [round(w, 2) for w in wp],
             "offset_px": [round(float(b[0] - a[0])), round(float(b[1] - a[1]))]}
            for c, a, b, wp in zip(CHECK_POINTS, check_px, cuv, check_world)
        ],
        "gps_offset_m": round(math.hypot(p[0] - cam["x"], p[2] - cam["z"]), 2),
    }
    (STREET / "photo_pose.json").write_text(json.dumps(pose, indent=2) + "\n")
    print("pose:", json.dumps({k: pose[k] for k in ("position", "yaw_deg", "pitch_deg", "roll_deg", "vfov_deg", "k1", "k2", "rms_px", "gps_offset_m")}))

    undist = STREET / "photo_undistorted.jpg"
    if significant:
        k = np.array([[p[6], 0, CX], [0, p[6], CY], [0, 0, 1.0]])
        src = np.asarray(Image.open(PHOTO).convert("RGB"))
        maps = cv2.initUndistortRectifyMap(k, np.array([pose["k1"] * (p[6] / HALF_DIAG) ** 2, 0, 0, 0]), None, k,
                                           (IMAGE_W, IMAGE_H), cv2.CV_32FC1)
        Image.fromarray(cv2.remap(src, maps[0], maps[1], cv2.INTER_LANCZOS4)).save(undist, quality=88)
    elif undist.exists():
        undist.unlink()

    if "--preview" in sys.argv:
        preview(pose, world, [c[0] for c in CONTROL_POINTS], px, check_px, grid, res, sys.argv[sys.argv.index("--preview") + 1])


if __name__ == "__main__":
    main()
