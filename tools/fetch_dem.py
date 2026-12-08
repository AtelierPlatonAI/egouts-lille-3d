"""Download the IGN RGE ALTI DEM (WMS, BIL float32, Lambert-93) over the network extent + 200 m.

Writes data/raw/dem.npy (float32, row 0 = north, NaN where no data) and data/raw/dem.json
(x0, y0 = top-left corner of the grid, step in m, width, height). Sample (r, c) is the value at the
pixel center X = x0 + (c + 0.5) * step, Y = y0 - (r + 0.5) * step.

Usage: fetch_dem.py [xmin ymin xmax ymax out_prefix]  (defaults: network extent, data/raw/dem)
"""
import json
import sys
import time
import urllib.request
from pathlib import Path

import numpy as np
from pyproj import Transformer

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
WMS = ("https://data.geopf.fr/wms-r?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap"
       "&LAYERS=ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES&STYLES=&CRS=EPSG:2154"
       "&BBOX={xmin},{ymin},{xmax},{ymax}&WIDTH={w}&HEIGHT={h}&FORMAT=image/x-bil;bits=32")
STEP = 4.0
BLOCK = 2000
MARGIN = 200.0
NODATA_BELOW = -500.0  # IGN nodata is -99999; anything below is invalid
MAX_VALID = 2000.0


def network_extent():
    with open(RAW / "ass_gravit.geojson") as fh:
        data = json.load(fh)
    tr = Transformer.from_crs(4326, 2154, always_xy=True)
    lon = np.array([c[0] for f in data["features"] for c in f["geometry"]["coordinates"]])
    lat = np.array([c[1] for f in data["features"] for c in f["geometry"]["coordinates"]])
    x, y = tr.transform(lon, lat)
    return x.min(), y.min(), x.max(), y.max()


def fetch_block(xmin, ymin, w, h):
    url = WMS.format(xmin=xmin, ymin=ymin, xmax=xmin + w * STEP, ymax=ymin + h * STEP, w=w, h=h)
    last = None
    for attempt in range(1, 4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "egouts-lille-3d-fetch/1.0"})
            with urllib.request.urlopen(req, timeout=300) as resp:
                raw = resp.read()
            if len(raw) != w * h * 4:
                raise RuntimeError(f"unexpected size {len(raw)} (expected {w * h * 4}): {raw[:200]!r}")
            arr = np.frombuffer(raw, dtype="<f4").reshape(h, w).astype(np.float32)
            arr[(arr < NODATA_BELOW) | (arr > MAX_VALID) | ~np.isfinite(arr)] = np.nan
            return arr
        except Exception as exc:
            last = exc
            print(f"  block attempt {attempt} failed: {exc}", file=sys.stderr)
            time.sleep(5 * attempt)
    raise RuntimeError(f"block failed: {last}")


def fill_nan(dem, iterations=25):
    """Fill NaN pixels from valid 8-neighbours (mean), growing inward one pixel ring per iteration."""
    h, w = dem.shape
    for _ in range(iterations):
        rows, cols = np.nonzero(np.isnan(dem))
        if len(rows) == 0:
            break
        acc = np.zeros(len(rows), dtype=np.float64)
        cnt = np.zeros(len(rows), dtype=np.int32)
        for dr in (-1, 0, 1):
            for dc in (-1, 0, 1):
                if dr == 0 and dc == 0:
                    continue
                rr = np.clip(rows + dr, 0, h - 1)
                cc = np.clip(cols + dc, 0, w - 1)
                v = dem[rr, cc]
                ok = ~np.isnan(v)
                acc[ok] += v[ok]
                cnt[ok] += 1
        got = cnt > 0
        dem[rows[got], cols[got]] = (acc[got] / cnt[got]).astype(np.float32)
    return dem


def main():
    if len(sys.argv) >= 6:
        xmin, ymin, xmax, ymax = map(float, sys.argv[1:5])
        prefix = Path(sys.argv[5])
        margin = 0.0
    else:
        xmin, ymin, xmax, ymax = network_extent()
        prefix = RAW / "dem"
        margin = MARGIN
    xmin = np.floor((xmin - margin) / STEP) * STEP
    ymin = np.floor((ymin - margin) / STEP) * STEP
    xmax = np.ceil((xmax + margin) / STEP) * STEP
    ymax = np.ceil((ymax + margin) / STEP) * STEP
    width = int(round((xmax - xmin) / STEP))
    height = int(round((ymax - ymin) / STEP))
    print(f"grid {width} x {height} px, extent {xmin} {ymin} {xmax} {ymax}", flush=True)
    dem = np.full((height, width), np.nan, dtype=np.float32)
    # blocks are indexed from the north-west corner
    for r0 in range(0, height, BLOCK):
        h = min(BLOCK, height - r0)
        for c0 in range(0, width, BLOCK):
            w = min(BLOCK, width - c0)
            bx = xmin + c0 * STEP
            by_top = ymax - r0 * STEP
            by = by_top - h * STEP
            dem[r0:r0 + h, c0:c0 + w] = fetch_block(bx, by, w, h)
            print(f"  block r{r0} c{c0} done", flush=True)
            time.sleep(1)
    n_nan = int(np.isnan(dem).sum())
    mask = np.isnan(dem)
    print(f"nodata pixels: {n_nan} of {dem.size}")
    dem = fill_nan(dem)
    n_left = int(np.isnan(dem).sum())
    if n_left:
        print(f"{n_left} pixels still without data after filling (set to the median)")
        dem[np.isnan(dem)] = np.nanmedian(dem)
    prefix.parent.mkdir(parents=True, exist_ok=True)
    np.save(str(prefix) + ".npy", dem)
    np.save(str(prefix) + "_nodata.npy", mask)  # True where the source had no data
    with open(str(prefix) + ".json", "w") as fh:
        json.dump({"x0": xmin, "y0": ymax, "step": STEP, "width": width, "height": height,
                   "crs": "EPSG:2154", "nodata_filled": n_nan, "min": float(dem.min()), "max": float(dem.max())}, fh)
    print(f"wrote {prefix}.npy, min {dem.min():.1f} max {dem.max():.1f}")


if __name__ == "__main__":
    main()
