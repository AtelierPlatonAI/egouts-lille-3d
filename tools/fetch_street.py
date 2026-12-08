"""Build docs/data/street/ for the hero manhole (rue du Ballon), contract section 8.

Downloads, around the hero manhole (square of SIZE_M meters centered on it):
  - IGN surface model (MNS, WMS BIL float32) at 0.5 m and 1 m,
  - IGN aerial photo (ORTHOPHOTOS, WMS JPEG) at ORTHO_PX pixels,
and crops a rectified cover image from the Panoramax photo.

Writes ballon.json, ballon_height.bin, ballon_height_lite.bin, ballon_ortho.jpg, cover.jpg.
The calibrated photo pose (photo_pose.json) is written by tools/calibrate_photo.py.

Usage: fetch_street.py
"""
import io
import json
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter, ImageOps

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "docs" / "data" / "street"
SCENE = ROOT / "docs" / "data" / "scene" / "ballon.json"
PHOTO = ROOT / "data" / "photo" / "ballon.jpg"

X0, Y0 = 704000.0, 7059000.0  # local origin (Lambert-93), contract section 2
SIZE_M = 300.0
RES_M = 0.5
RES_LITE_M = 1.0
ORTHO_PX = 2048
ORTHO_QUALITY = 85
GROUND_RADIUS_M = 0.75  # surface at the manhole = mean of pixels within this radius
NODATA_BELOW = -500.0   # IGN nodata is -9999 (or -99999); anything below is invalid
MAX_VALID = 2000.0

WMS = "https://data.geopf.fr/wms-r"
MNS_LAYER = "ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES.MNS"
ORTHO_LAYER = "ORTHOIMAGERY.ORTHOPHOTOS"

# Cover plate in the Panoramax photo (pixels of the 2448x2048 image), read on a 3x enlargement:
# outer ring ellipse centered at COVER_CENTER_PX with these semi-axes.
COVER_CENTER_PX = (1201.0, 1864.0)
COVER_SEMI_AXES_PX = (116.0, 44.0)
COVER_TILT_DEG = 0.0
COVER_PX = 512
COVER_DIAMETER_M = 0.8
COVER_RIM_COLOR = (14, 16, 20)


def wms_get(layer, bbox, width, height, fmt, attempts=3):
    """One WMS 1.3.0 GetMap request in EPSG:2154 (axis order x, y). Returns the raw bytes."""
    xmin, ymin, xmax, ymax = bbox
    params = (f"SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS={layer}&STYLES=&CRS=EPSG:2154"
              f"&BBOX={xmin},{ymin},{xmax},{ymax}&WIDTH={width}&HEIGHT={height}"
              f"&FORMAT={urllib.parse.quote(fmt, safe='/;=-')}")
    url = f"{WMS}?{params}"
    last = None
    for attempt in range(1, attempts + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "egouts-lille-3d-fetch/1.0"})
            with urllib.request.urlopen(req, timeout=180) as resp:
                return resp.read()
        except Exception as exc:  # network or HTTP error: retry with a growing pause
            last = exc
            print(f"  {layer} attempt {attempt} failed: {exc}", file=sys.stderr)
            time.sleep(5 * attempt)
    raise RuntimeError(f"{layer} request failed: {last}")


def fetch_mns(bbox, n):
    """Surface model as float32 (n, n), row 0 = north, NaN where nodata."""
    raw = wms_get(MNS_LAYER, bbox, n, n, "image/x-bil;bits=32")
    if len(raw) != n * n * 4:
        raise RuntimeError(f"unexpected MNS size {len(raw)} (expected {n * n * 4}): {raw[:200]!r}")
    arr = np.frombuffer(raw, dtype="<f4").reshape(n, n).astype(np.float32)
    arr[(arr < NODATA_BELOW) | (arr > MAX_VALID) | ~np.isfinite(arr)] = np.nan
    return arr


def fill_nearest(arr):
    """Fill NaN pixels with the value of the nearest valid pixel (ring growth, 4-neighbours first)."""
    arr = arr.copy()
    if np.isnan(arr).all():
        raise RuntimeError("surface model has no valid pixel")
    h, w = arr.shape
    shifts = [(-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (-1, 1), (1, -1), (1, 1)]
    while np.isnan(arr).any():
        rows, cols = np.nonzero(np.isnan(arr))
        new = np.full(len(rows), np.nan, dtype=np.float32)
        for dr, dc in shifts:
            v = arr[np.clip(rows + dr, 0, h - 1), np.clip(cols + dc, 0, w - 1)]
            take = np.isnan(new) & ~np.isnan(v)
            new[take] = v[take]
        arr[rows, cols] = new
    return arr


def ground_at_center(raw, res):
    """Mean of the valid pixels whose centers lie within GROUND_RADIUS_M of the grid center."""
    n = raw.shape[0]
    idx = (np.arange(n) + 0.5) * res - n * res / 2.0  # meters from the center, east for columns
    east, north = np.meshgrid(idx, -idx)
    near = (east ** 2 + north ** 2 <= GROUND_RADIUS_M ** 2) & ~np.isnan(raw)
    if not near.any():
        raise RuntimeError("no valid surface pixel next to the manhole")
    return float(raw[near].mean()), int(near.sum())


def block_mean(arr, k):
    n = arr.shape[0] // k
    return arr.reshape(n, k, n, k).mean(axis=(1, 3)).astype(np.float32)


def fetch_ortho(bbox):
    raw = wms_get(ORTHO_LAYER, bbox, ORTHO_PX, ORTHO_PX, "image/jpeg")
    if raw[:2] != b"\xff\xd8":
        raise RuntimeError(f"ortho response is not a JPEG: {raw[:300]!r}")
    img = Image.open(io.BytesIO(raw)).convert("RGB")
    if img.size != (ORTHO_PX, ORTHO_PX):
        raise RuntimeError(f"unexpected ortho size {img.size}")
    return img


def make_cover():
    """Rectify the cover plate: stretch the foreshortened ellipse to a circle, dark rim around."""
    photo = Image.open(PHOTO).convert("RGB").filter(ImageFilter.GaussianBlur(1.2))  # tame sensor noise
    cx, cy = COVER_CENTER_PX
    a, b = COVER_SEMI_AXES_PX
    radius = COVER_PX * 0.45  # the ring ellipse maps to a circle of this radius (px)
    half = COVER_PX / 2.0
    # Output pixel (u, v) -> source pixel; the ellipse is stretched back to a circle.
    s = np.sin(np.radians(COVER_TILT_DEG))
    c = np.cos(np.radians(COVER_TILT_DEG))
    ka, kb = a / radius, b / radius
    coeffs = (ka * c, -kb * s, cx - half * ka * c + half * kb * s,
              ka * s, kb * c, cy - half * ka * s - half * kb * c)
    flat = photo.transform((COVER_PX, COVER_PX), Image.AFFINE, coeffs, resample=Image.BICUBIC)
    # Sensor noise carries strong color speckles: keep luminance only, tinted with a cool metal grey.
    flat = ImageOps.colorize(ImageOps.autocontrast(flat.convert("L"), cutoff=1),
                             black=(12, 14, 18), white=(196, 202, 210))
    # Dark rim: keep the plate, fade to the rim color outside the ring, solid rim at the border.
    yy, xx = np.mgrid[0:COVER_PX, 0:COVER_PX]
    dist = np.hypot(xx + 0.5 - half, yy + 0.5 - half)
    keep = np.clip((half - 4.0 - dist) / (half - 4.0 - radius * 1.04), 0.0, 1.0)
    keep = np.where(dist <= radius * 1.04, 1.0, keep)
    rim = np.array(COVER_RIM_COLOR, dtype=np.float32)
    out = np.asarray(flat, dtype=np.float32) * keep[..., None] + rim * (1.0 - keep[..., None])
    return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8))


def main():
    scene = json.loads(SCENE.read_text())
    regard = scene["regard"]
    wx, wz, ground = float(regard["x"]), float(regard["z"]), float(regard["g"])
    cx_l93, cy_l93 = wx + X0, -wz + Y0
    half = SIZE_M / 2.0
    bbox = (cx_l93 - half, cy_l93 - half, cx_l93 + half, cy_l93 + half)
    n_hi = int(round(SIZE_M / RES_M))
    n_lo = int(round(SIZE_M / RES_LITE_M))
    print(f"hero Lambert-93 ({cx_l93:.2f}, {cy_l93:.2f}), bbox {bbox}")
    OUT.mkdir(parents=True, exist_ok=True)

    print("MNS 0.5 m ...")
    raw = fetch_mns(bbox, n_hi)
    n_nodata = int(np.isnan(raw).sum())
    print(f"  {n_nodata} nodata pixels, valid range {np.nanmin(raw):.2f} to {np.nanmax(raw):.2f} m")
    surface_at_regard, n_near = ground_at_center(raw, RES_M)
    y_offset = ground - surface_at_regard
    print(f"  surface at the manhole {surface_at_regard:.3f} m ({n_near} px), DEM ground {ground:.2f} m,"
          f" y_offset {y_offset:+.3f} m")
    filled = fill_nearest(raw)
    height = (filled + np.float32(y_offset)).astype("<f4")
    height_lite = (block_mean(filled, int(round(RES_LITE_M / RES_M))) + np.float32(y_offset)).astype("<f4")
    (OUT / "ballon_height.bin").write_bytes(height.tobytes())
    (OUT / "ballon_height_lite.bin").write_bytes(height_lite.tobytes())

    print("ortho ...")
    ortho = fetch_ortho(bbox)
    ortho.save(OUT / "ballon_ortho.jpg", quality=ORTHO_QUALITY, optimize=True)

    print("cover ...")
    make_cover().save(OUT / "cover.jpg", quality=90, optimize=True)

    info = {
        "center": [round(wx, 2), round(wz, 2)],
        "size_m": SIZE_M,
        "res_m": RES_M,
        "grid": [n_hi, n_hi],
        "height_file": "ballon_height.bin",
        "ortho_file": "ballon_ortho.jpg",
        "height_lite_file": "ballon_height_lite.bin",
        "grid_lite": [n_lo, n_lo],
        "res_lite_m": RES_LITE_M,
        "y_offset": round(y_offset, 3),
        "cover": {"file": "cover.jpg", "diameter_m": COVER_DIAMETER_M,
                  "x": round(wx, 2), "z": round(wz, 2), "y": round(ground, 2)},
        "sources": [
            {"name": "IGN, modele numerique de surface (MNS), 0,5 m",
             "url": "https://geoservices.ign.fr/lidarhd",
             "licence": "Licence Ouverte 2.0"},
            {"name": "IGN, orthophotographie (ORTHOIMAGERY.ORTHOPHOTOS)",
             "url": "https://geoservices.ign.fr/bdortho",
             "licence": "Licence Ouverte 2.0"},
            {"name": "Photo Panoramax, Metropole Europeenne de Lille (plaque d'egout)",
             "url": scene["photo"]["url"],
             "licence": "Licence Ouverte 2.0"},
        ],
    }
    (OUT / "ballon.json").write_text(json.dumps(info, indent=2, ensure_ascii=False) + "\n")
    for p in sorted(OUT.iterdir()):
        print(f"  {p.name}: {p.stat().st_size} bytes")


if __name__ == "__main__":
    main()
