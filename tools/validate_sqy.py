"""Validate depth.py on Saint-Quentin-en-Yvelines storm pipes (dataset reseau-ep-sqy).

The dataset publishes the true depth at both pipe ends (profamon, profaval) and the true invert
altitudes (zamont, zaval). We run estimate_inverts with the IGN DEM (same WMS) and digitizing order,
compare estimated and true depth at pipe ends, and write docs/data/validation.json.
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


def main():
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
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from build_data import Dem
    dem = Dem(prefix)
    res = estimate_inverts(pipes, dem.at_l93)
    n = res["nodes"]
    est_depth = n["g"] - n["inv"]

    pa, pv, za, zv = (np.array([p.get(k) if p.get(k) is not None else np.nan for p in props], dtype=float)
                      for k in ("profamon", "profaval", "zamont", "zaval"))
    a = np.array([p["a"] for p in res["pipes"]])
    b = np.array([p["b"] for p in res["pipes"]])
    ok_a = (pa >= DEPTH_MIN) & (pa <= DEPTH_MAX)
    ok_b = (pv >= DEPTH_MIN) & (pv <= DEPTH_MAX)
    true = np.concatenate([pa[ok_a], pv[ok_b]])
    est = np.concatenate([est_depth[a[ok_a]], est_depth[b[ok_b]]])
    err = est - true
    ae = np.abs(err)

    # how well does the digitizing order match the true flow direction
    both = np.isfinite(za) & np.isfinite(zv) & (np.abs(za - zv) > 0.1)
    order_ok = float(np.mean(za[both] > zv[both])) if both.any() else float("nan")
    # reference: constant guess at the median true depth
    ref_mae = float(np.mean(np.abs(true - np.median(true))))
    # DEM vs true ground at upstream ends
    first = np.array([q[0] for q in pipes])
    gd = dem.at_l93(first[:, 0], first[:, 1])
    gt = za + pa
    okg = ok_a & np.isfinite(gt)
    ground_err = gd[okg] - gt[okg]
    out = {
        "site": "Saint-Quentin-en-Yvelines (eaux pluviales)",
        "n": int(len(err)),
        "mae_m": round(float(ae.mean()), 2),
        "median_abs_err_m": round(float(np.median(ae)), 2),
        "p90_abs_err_m": round(float(np.percentile(ae, 90)), 2),
        "bias_m": round(float(err.mean()), 2),
        "note": (f"Estimated depth (IGN RGE ALTI + minimum slope, digitizing order as flow direction) versus "
                 f"published depth at {len(err)} pipe ends of {len(pipes)} storm pipes (true depth kept "
                 f"between {DEPTH_MIN} and {DEPTH_MAX} m). bias = estimate minus truth. A constant guess at the "
                 f"median true depth ({np.median(true):.1f} m) gives a mean absolute error of {ref_mae:.2f} m. "
                 f"Digitizing order matches the published flow direction (zamont above zaval) for "
                 f"{100 * order_ok:.0f} % of pipes with a slope above 0.1 m. Median DEM minus published ground "
                 f"altitude at upstream ends: {np.median(ground_err):.2f} m. "
                 f"Capped nodes: {res['stats']['capped_nodes']}, cycle edges dropped: "
                 f"{res['stats']['cycle_edges_dropped']}. Source: opendata.sqy.fr, dataset reseau-ep-sqy."),
        "reference_mae_constant_m": round(ref_mae, 2),
        "digitizing_order_matches_flow_pct": round(100 * order_ok, 1),
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(out, indent=1, ensure_ascii=False))
    print(json.dumps(out, indent=1, ensure_ascii=False))


if __name__ == "__main__":
    main()
