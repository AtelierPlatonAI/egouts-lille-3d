"""Load Saint-Quentin-en-Yvelines storm pipes (dataset reseau-ep-sqy) and their IGN DEM.

The validation itself (split calibration and test) is in calibrate_sqy.py, which this file calls.

The dataset publishes the true depth at both pipe ends (profamon, profaval) and the true invert
altitudes (zamont, zaval).
Source: https://opendata.sqy.fr/api/explore/v2.1/catalog/datasets/reseau-ep-sqy
"""
import json
import subprocess
import sys
import urllib.request
from pathlib import Path

import numpy as np
from pyproj import Transformer

sys.path.insert(0, str(Path(__file__).resolve().parent))
from depth import estimate_inverts  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw" / "sqy"
URL = ("https://opendata.sqy.fr/api/explore/v2.1/catalog/datasets/reseau-ep-sqy/exports/geojson"
       "?select=numero,profamon,profaval,zamont,zaval,typo_elt_p,commune,pente,nature")
DEPTH_MIN, DEPTH_MAX = 0.3, 15.0
OUT = ROOT / "docs" / "data" / "validation.json"


def load_sqy():
    RAW.mkdir(parents=True, exist_ok=True)
    src = RAW / "reseau-ep-sqy.geojson"
    if not src.exists():
        req = urllib.request.Request(URL, headers={"User-Agent": "egouts-lille-3d-fetch/1.0"})
        with urllib.request.urlopen(req, timeout=300) as r, open(src, "wb") as fh:
            fh.write(r.read())
    with open(src) as fh:
        feats = json.load(fh)["features"]
    tr = Transformer.from_crs(4326, 2154, always_xy=True)
    pipes, props = [], []
    for f in feats:
        g = f.get("geometry") or {}
        if g.get("type") != "LineString" or len(g["coordinates"]) < 2:
            continue
        c = np.asarray(g["coordinates"], dtype=float)
        X, Y = tr.transform(c[:, 0], c[:, 1])
        xy = np.column_stack([X, Y])
        keep = np.ones(len(xy), dtype=bool)
        keep[1:] = np.any(np.diff(xy, axis=0) != 0, axis=1)
        if keep.sum() < 2:
            continue
        pipes.append(xy[keep])
        props.append(f["properties"])
    print(f"{len(pipes)} pipes", flush=True)

    allxy = np.concatenate(pipes)
    prefix = RAW / "dem"
    if not (RAW / "dem.npy").exists():
        subprocess.run([sys.executable, "-I", str(Path(__file__).resolve().parent / "fetch_dem.py"),
                        str(allxy[:, 0].min() - 200), str(allxy[:, 1].min() - 200),
                        str(allxy[:, 0].max() + 200), str(allxy[:, 1].max() + 200), str(prefix)], check=True)
    from build_data import Dem
    return pipes, props, Dem(prefix)


if __name__ == "__main__":
    import calibrate_sqy
    calibrate_sqy.main()
