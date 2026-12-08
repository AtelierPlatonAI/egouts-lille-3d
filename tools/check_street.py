"""Re-read docs/data/street/ and check it against the contract (section 8). Exit code 1 on any failure.

Usage: check_street.py [--preview OUT.png]
  --preview writes a 2x2 control image: relief shading, aerial photo, blend, height colors.
"""
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
STREET = ROOT / "docs" / "data" / "street"
SCENE = ROOT / "docs" / "data" / "scene" / "ballon.json"
HEIGHT_RANGE = (0.0, 120.0)
GROUND_TOLERANCE_M = 0.05
PHOTO_SIZE = [2448, 2048]
POSE_RMS_MAX_PX = 15.0
errors = []


def check(cond, msg):
    if not cond:
        errors.append(msg)


def bilinear_center(grid):
    """Value at the exact center of the square grid (a corner shared by 4 pixels when n is even)."""
    n = grid.shape[0]
    c = n / 2.0 - 0.5
    i0 = int(np.floor(c))
    t = c - i0
    return float(grid[i0, i0] * (1 - t) * (1 - t) + grid[i0, i0 + 1] * (1 - t) * t
                 + grid[i0 + 1, i0] * t * (1 - t) + grid[i0 + 1, i0 + 1] * t * t)


def load_grid(name, shape):
    path = STREET / name
    check(path.exists(), f"{name} missing")
    if not path.exists():
        return None
    nx, nz = shape
    check(path.stat().st_size == nx * nz * 4, f"{name}: size {path.stat().st_size} != {nx}*{nz}*4")
    if path.stat().st_size != nx * nz * 4:
        return None
    arr = np.frombuffer(path.read_bytes(), dtype="<f4").reshape(nz, nx)
    check(bool(np.isfinite(arr).all()), f"{name}: non finite values")
    lo, hi = HEIGHT_RANGE
    check(bool(arr.min() >= lo and arr.max() <= hi), f"{name}: values outside {lo} to {hi} m "
          f"({arr.min():.2f} to {arr.max():.2f})")
    return arr


def check_pose(pose):
    for k in ("position", "yaw_deg", "pitch_deg", "roll_deg", "vfov_deg", "k1", "k2", "image_size",
              "control_points", "rms_px"):
        check(k in pose, f"photo_pose.json missing {k}")
    if errors:
        return
    check(len(pose["position"]) == 3, "photo_pose position must be [x, y, z]")
    check(pose["image_size"] == PHOTO_SIZE, "photo_pose image_size")
    check(len(pose["control_points"]) >= 6, f"photo_pose: only {len(pose['control_points'])} control points")
    for cp in pose["control_points"]:
        check({"name", "px", "world"} <= set(cp) and len(cp["px"]) == 2 and len(cp["world"]) == 3,
              f"photo_pose control point malformed: {cp}")
    check(float(pose["rms_px"]) < POSE_RMS_MAX_PX, f"photo_pose rms {pose['rms_px']} px >= {POSE_RMS_MAX_PX}")
    check(40.0 < float(pose["vfov_deg"]) < 140.0, f"photo_pose vfov {pose['vfov_deg']}")
    check(abs(float(pose["k1"])) < 1.0 and abs(float(pose["k2"])) < 1.0, "photo_pose k1, k2 out of range")
    if (STREET / "photo_undistorted.jpg").exists():
        check(Image.open(STREET / "photo_undistorted.jpg").size == tuple(PHOTO_SIZE),
              "photo_undistorted.jpg size")


def preview(height, ortho, out_path):
    """2x2 control image: hillshade, ortho, 50 % blend, height colors (tree tops and roofs stand out)."""
    side = 700
    res = 300.0 / height.shape[0]
    gy, gx = np.gradient(height.astype(np.float64), res)
    az, alt = np.radians(315.0), np.radians(45.0)
    slope = np.arctan(np.hypot(gx, gy))
    aspect = np.arctan2(gy, -gx)
    shade = np.sin(alt) * np.cos(slope) + np.cos(alt) * np.sin(slope) * np.cos(az - aspect)
    shade = np.clip(shade, 0, 1)
    hill = Image.fromarray((shade * 255).astype(np.uint8)).convert("RGB").resize((side, side), Image.BILINEAR)
    ortho_s = ortho.convert("RGB").resize((side, side), Image.LANCZOS)
    blend = Image.blend(ortho_s, hill, 0.5)
    t = np.clip((height - height.min()) / (np.percentile(height, 99.5) - height.min()), 0, 1)
    color = np.stack([t, 1.0 - np.abs(2 * t - 1), 1.0 - t], axis=-1)
    colors = Image.fromarray((color * 255).astype(np.uint8)).resize((side, side), Image.BILINEAR)
    sheet = Image.new("RGB", (2 * side, 2 * side))
    for i, im in enumerate((hill, ortho_s, blend, colors)):
        sheet.paste(im, ((i % 2) * side, (i // 2) * side))
    sheet.save(out_path)


def main():
    info = json.loads((STREET / "ballon.json").read_text())
    scene = json.loads(SCENE.read_text())
    for k in ("center", "size_m", "res_m", "grid", "height_file", "ortho_file", "height_lite_file",
              "grid_lite", "res_lite_m", "y_offset", "cover", "sources"):
        check(k in info, f"ballon.json missing {k}")
    if errors:
        return finish()
    g = float(scene["regard"]["g"])
    check(info["center"] == [round(scene["regard"]["x"], 2), round(scene["regard"]["z"], 2)],
          "center differs from the hero manhole")
    check(info["size_m"] == 300 and info["res_m"] == 0.5 and info["res_lite_m"] == 1.0, "size or resolution")
    check(info["grid"] == [600, 600] and info["grid_lite"] == [300, 300], "grid sizes")
    check(abs(float(info["cover"]["y"]) - g) < 1e-6, "cover.y differs from g")

    height = load_grid(info["height_file"], info["grid"])
    lite = load_grid(info["height_lite_file"], info["grid_lite"])
    for name, grid in (("height", height), ("height_lite", lite)):
        if grid is not None:
            at_regard = bilinear_center(grid)
            check(abs(at_regard - g) <= GROUND_TOLERANCE_M,
                  f"{name}: surface at the manhole {at_regard:.3f} m differs from ground {g} m")
            print(f"{name}: {grid.shape}, {grid.min():.2f} to {grid.max():.2f} m, at manhole {at_regard:.3f} m")

    ortho_path = STREET / info["ortho_file"]
    check(ortho_path.exists(), "ortho missing")
    ortho = Image.open(ortho_path) if ortho_path.exists() else None
    if ortho is not None:
        check(ortho.size[0] == ortho.size[1] and ortho.size[0] >= 1800, f"ortho size {ortho.size}")
    cover_path = STREET / info["cover"]["file"]
    check(cover_path.exists() and Image.open(cover_path).size == (512, 512), "cover.jpg must be 512x512")
    check(all("licence" in s and "url" in s and "name" in s for s in info["sources"]), "sources fields")

    pose_path = STREET / "photo_pose.json"
    if pose_path.exists():
        pose = json.loads(pose_path.read_text())
        check_pose(pose)
        print(f"photo_pose: rms {pose.get('rms_px')} px, {len(pose.get('control_points', []))} control points")
    elif "--no-pose" not in sys.argv:
        errors.append("photo_pose.json missing")

    if "--preview" in sys.argv and height is not None and ortho is not None:
        preview(height, ortho, sys.argv[sys.argv.index("--preview") + 1])
    finish()


def finish():
    if errors:
        print("FAIL")
        for e in errors:
            print(" -", e)
        sys.exit(1)
    print("OK")


if __name__ == "__main__":
    main()
