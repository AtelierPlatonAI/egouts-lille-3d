"""Build docs/data/ from data/raw/ (contract section 4 and 6 of spec/contract.md).

Reads data/raw/ass_gravit.geojson and data/raw/dem.npy/json, converts to Lambert-93 then to local
world coordinates (x = X - 704000, z = -(Y - 7059000)), estimates inverts with depth.py and writes
meta.json, overview.bin, tiles/, scene/ballon.json and scene/ballon.jpg.
"""
import datetime
import json
import math
import shutil
import sys
from pathlib import Path

import numpy as np
from pyproj import Transformer

sys.path.insert(0, str(Path(__file__).resolve().parent))
from depth import estimate_inverts  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
OUT = ROOT / "docs" / "data"
X0, Y0 = 704000.0, 7059000.0
TILE = 500
COVER_MIN, SLOPE_MIN, DEPTH_CAP = 1.5, 0.003, 3.0  # calibrated on SQY west half, see calibrate_sqy.py
TYPE_MAP = {"UN": "U", "EU": "EU", "EP": "EP"}
TYPES = ["U", "EU", "EP"]
OVERVIEW_MAX = 4_000_000
TILE_MAX = 300_000
OVERVIEW_Y = 20


class Dem:
    def __init__(self, prefix):
        self.z = np.load(str(prefix) + ".npy")
        self.meta = json.load(open(str(prefix) + ".json"))
        self.x0, self.y0, self.step = self.meta["x0"], self.meta["y0"], self.meta["step"]
        self.h, self.w = self.z.shape

    def at_l93(self, X, Y):
        """Bilinear sample at Lambert-93 coordinates (pixel centers)."""
        c = (np.asarray(X) - self.x0) / self.step - 0.5
        r = (self.y0 - np.asarray(Y)) / self.step - 0.5
        c = np.clip(c, 0, self.w - 1.001)
        r = np.clip(r, 0, self.h - 1.001)
        c0 = np.floor(c).astype(int)
        r0 = np.floor(r).astype(int)
        fc, fr = c - c0, r - r0
        z = self.z
        return ((z[r0, c0] * (1 - fc) + z[r0, c0 + 1] * fc) * (1 - fr)
                + (z[r0 + 1, c0] * (1 - fc) + z[r0 + 1, c0 + 1] * fc) * fr)

    def at_world(self, x, z):
        return self.at_l93(np.asarray(x) + X0, Y0 - np.asarray(z))


def simplify(pts, tol):
    """Douglas-Peucker on (n, >=2) points using the first two columns; returns kept indices."""
    n = len(pts)
    if n <= 2:
        return list(range(n))
    keep = np.zeros(n, dtype=bool)
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    xy = pts[:, :2]
    while stack:
        i, j = stack.pop()
        if j <= i + 1:
            continue
        a, b = xy[i], xy[j]
        ab = b - a
        L = np.hypot(*ab)
        seg = xy[i + 1:j]
        if L == 0:
            d = np.hypot(*(seg - a).T)
        else:
            d = np.abs(ab[0] * (seg[:, 1] - a[1]) - ab[1] * (seg[:, 0] - a[0])) / L
        k = int(np.argmax(d))
        if d[k] > tol:
            m = i + 1 + k
            keep[m] = True
            stack.append((i, m))
            stack.append((m, j))
    return list(np.nonzero(keep)[0])


def r2(v):
    return round(float(v), 2)


def load_pipes():
    with open(RAW / "ass_gravit.geojson") as fh:
        feats = json.load(fh)["features"]
    tr = Transformer.from_crs(4326, 2154, always_xy=True)
    ids, types, geoms = [], [], []
    skipped = {}
    for f in feats:
        t = TYPE_MAP.get(f["properties"]["type_label_lvl1"])
        if t is None:
            k = f["properties"]["type_label_lvl1"]
            skipped[k] = skipped.get(k, 0) + 1
            continue
        c = np.asarray(f["geometry"]["coordinates"], dtype=np.float64)
        X, Y = tr.transform(c[:, 0], c[:, 1])
        xy = np.column_stack([np.asarray(X) - X0, -(np.asarray(Y) - Y0)])
        keep = np.ones(len(xy), dtype=bool)
        keep[1:] = np.any(np.diff(xy, axis=0) != 0, axis=1)  # drop repeated vertices
        xy = xy[keep]
        if len(xy) < 2:
            skipped["degenerate"] = skipped.get("degenerate", 0) + 1
            continue
        ids.append(f["properties"]["code_obj"])
        types.append(t)
        geoms.append(xy)
    return ids, types, geoms, skipped


def build_overview(geoms, types):
    """Int16 segments grouped by type. Returns (bytes, by_type offsets)."""
    for tol in (1.0, 2.0, 4.0, 8.0):
        chunks, by_type, offset = [], {}, 0
        for t in TYPES:
            segs = []
            seen = set()
            for g, ty in zip(geoms, types):
                if ty != t:
                    continue
                idx = simplify(g, tol)
                q = np.rint(g[idx]).astype(np.int32)
                for k in range(len(q) - 1):
                    s = (q[k, 0], q[k, 1], q[k + 1, 0], q[k + 1, 1])
                    if s[:2] == s[2:]:
                        continue
                    key = s if s[:2] <= s[2:] else s[2:] + s[:2]
                    if key in seen:
                        continue
                    seen.add(key)
                    segs.append(s)
            arr = np.array(segs, dtype=np.int64).reshape(-1, 4)
            assert arr.min() >= -32768 and arr.max() <= 32767
            chunks.append(arr.astype("<i2").tobytes())
            by_type[t] = [offset, len(arr)]
            offset += len(arr)
        data = b"".join(chunks)
        if len(data) <= OVERVIEW_MAX:
            return data, by_type, tol
    raise RuntimeError("overview.bin cannot be brought under the limit")


def tile_json(i, j, tile_pipes, nodes, ids, types, tol):
    local = {}
    node_list = []

    def node_idx(n):
        if n not in local:
            local[n] = len(node_list)
            node_list.append([r2(nodes["x"][n]), r2(nodes["y"][n]), r2(nodes["g"][n]), r2(nodes["inv"][n]),
                              int(nodes["deg"][n]), int(nodes["flags"][n])])
        return local[n]

    pipes_out = []
    for p in tile_pipes:
        pts = p["pts"]
        if tol > 0:
            pts = pts[simplify(pts, tol)]
        pipes_out.append({"id": p["id"], "t": p["t"], "a": node_idx(p["a"]), "b": node_idx(p["b"]),
                          "pts": [[r2(v[0]), r2(v[1]), r2(v[2]), r2(v[3])] for v in pts]})
    return json.dumps({"i": i, "j": j, "nodes": node_list, "pipes": pipes_out}, separators=(",", ":"))


def build_scene(dem, res, meta_nodes, pipe_recs):
    photo = json.load(open(ROOT / "data" / "photo" / "ballon.json"))
    tr = Transformer.from_crs(4326, 2154, always_xy=True)
    X, Y = tr.transform(photo["lon"], photo["lat"])
    cx, cz = X - X0, -(Y - Y0)
    gy = float(dem.at_world(cx, cz))
    az = math.radians(photo["azimuth_deg"])
    fwd = np.array([math.sin(az), -math.cos(az)])  # (dx, dz) in world, north is -z
    n = res["nodes"]
    dx, dz = n["x"] - cx, n["y"] - cz
    dist = np.hypot(dx, dz)
    cand = np.nonzero(dist < 12.0)[0]
    best = None
    for k in cand:
        if dist[k] == 0:
            continue
        ang = math.degrees(math.acos(np.clip((dx[k] * fwd[0] + dz[k] * fwd[1]) / dist[k], -1, 1)))
        if ang <= 25.0 and (best is None or dist[k] < dist[best]):
            best = k
    if best is None:
        raise RuntimeError("no regard found in front of the camera")
    touching = [p for p in pipe_recs if p["a"] == best or p["b"] == best]
    types_here = [p["t"] for p in touching]
    rtype = max(set(types_here), key=types_here.count)
    # vertical FOV from the horizon row and the cover row (see estimate_vfov)
    vfov, vfov_note, pitch_img = estimate_vfov(photo, gy, float(dist[best]))
    scene = {
        "photo": dict(photo, file="scene/ballon.jpg"),
        "camera": {"x": r2(cx), "z": r2(cz), "y_ground": r2(gy), "height": 2.3,
                   "azimuth_deg": photo["azimuth_deg"], "pitch_deg": photo["pitch_deg"],
                   "roll_deg": photo["roll_deg"], "vfov_deg": vfov, "vfov_note": vfov_note,
                   "pitch_deg_from_horizon": pitch_img},
        "regard": {"x": r2(n["x"][best]), "z": r2(n["y"][best]), "g": r2(n["g"][best]),
                   "inv": r2(n["inv"][best]), "depth": r2(n["g"][best] - n["inv"][best]),
                   "dist_to_photo_m": r2(dist[best]), "type": rtype,
                   "tile": f"{int(math.floor(n['x'][best] / TILE))}_{int(math.floor(n['y'][best] / TILE))}",
                   "types_touching": sorted(set(types_here))},
        "pipes_from_regard": [p["id"] for p in touching],
    }
    return scene


def estimate_vfov(photo, ground_y, d_regard):
    """Estimate the vertical FOV of the 2448x2048 photo (pinhole model, measured on the image).

    Measured by eye on the full-size image: the lane lines and kerbs converge at row 1325 (horizon,
    flat street), the manhole cover center is at row 1862, the principal point is at row 1024.
    The camera is 2.3 m above ground and the cover is d_regard away along the view axis, so the cover
    is at depression delta = atan(2.3 / d) below the horizon. With the horizon at 301 px below the
    image center the optical axis looks phi = atan(301 / f) above horizontal, and the cover row is
    1024 + f * tan(delta + phi). Solve f by bisection, vfov = 2 * atan(1024 / f).
    """
    cy, horizon_row, cover_row, h = 1024.0, 1325.0, 1862.0, 2.3
    delta = math.atan(h / d_regard)

    def row(f):
        return cy + f * math.tan(delta + math.atan((horizon_row - cy) / f))

    lo, hi = 300.0, 6000.0
    for _ in range(80):
        mid = (lo + hi) / 2
        if row(mid) > cover_row:
            hi = mid
        else:
            lo = mid
    f = (lo + hi) / 2
    vfov = math.degrees(2 * math.atan(cy / f))
    note = (f"approximate: from horizon row 1325 and cover row 1862 with camera height 2.3 m and cover "
            f"{d_regard:.1f} m ahead (focal about {f:.0f} px); the horizon implies the image looks about "
            f"{math.degrees(math.atan((horizon_row - cy) / f)):.0f} deg above horizontal, unlike the "
            f"metadata pitch of {photo['pitch_deg']} deg")
    return round(vfov, 0), note, round(math.degrees(math.atan((horizon_row - cy) / f)), 0)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "tiles").mkdir(exist_ok=True)
    (OUT / "scene").mkdir(exist_ok=True)
    for old in (OUT / "tiles").glob("*.json"):
        old.unlink()

    print("loading pipes", flush=True)
    ids, types, geoms, skipped = load_pipes()
    print(f"{len(geoms)} pipes, skipped {skipped}", flush=True)
    dem = Dem(RAW / "dem")
    print("estimating inverts", flush=True)
    res = estimate_inverts(geoms, dem.at_world, COVER_MIN, SLOPE_MIN, DEPTH_CAP)
    nodes = res["nodes"]
    mask = np.load(RAW / "dem_nodata.npy")
    cc = np.clip(((nodes["x"] + X0 - dem.x0) / dem.step).astype(int), 0, dem.w - 1)
    rr = np.clip(((dem.y0 - (Y0 - nodes["y"])) / dem.step).astype(int), 0, dem.h - 1)
    nodes_no_dem = int(mask[rr, cc].sum())
    print(f"nodes on a pixel without DEM data: {nodes_no_dem}", flush=True)
    pipe_recs = []
    for k, p in enumerate(res["pipes"]):
        pts = p["pts"]
        seg = np.hypot(*np.diff(pts[:, :2], axis=0).T)
        cum = np.concatenate([[0.0], np.cumsum(seg)])
        mid = np.array([np.interp(cum[-1] / 2, cum, pts[:, 0]), np.interp(cum[-1] / 2, cum, pts[:, 1])])
        pipe_recs.append({"id": ids[k], "t": types[k], "a": p["a"], "b": p["b"], "pts": pts,
                          "len": float(cum[-1]), "mid": mid})

    # tiles
    by_tile = {}
    for p in pipe_recs:
        key = (int(math.floor(p["mid"][0] / TILE)), int(math.floor(p["mid"][1] / TILE)))
        by_tile.setdefault(key, []).append(p)
    index = {"keys": [], "pipes": {}}
    max_tile, simplified = 0, []
    for (i, j), tp in sorted(by_tile.items()):
        used_tol = 0.0
        for tol in (0.0, 0.3, 0.6, 1.2, 2.5):
            text = tile_json(i, j, tp, nodes, ids, types, tol)
            used_tol = tol
            if len(text.encode()) <= TILE_MAX:
                break
        if used_tol > 0:
            simplified.append((f"{i}_{j}", used_tol))
        (OUT / "tiles" / f"{i}_{j}.json").write_text(text)
        index["keys"].append(f"{i}_{j}")
        index["pipes"][f"{i}_{j}"] = len(tp)
        max_tile = max(max_tile, len(text.encode()))
    (OUT / "tiles" / "index.json").write_text(json.dumps(index, separators=(",", ":")))
    print(f"{len(by_tile)} tiles, max {max_tile} bytes, simplified: {simplified}", flush=True)

    # overview
    data, ov_types, ov_tol = build_overview(geoms, types)
    (OUT / "overview.bin").write_bytes(data)
    print(f"overview.bin {len(data)} bytes (simplification {ov_tol} m)", flush=True)

    # meta
    d = nodes["g"] - nodes["inv"]
    length = {t: sum(p["len"] for p in pipe_recs if p["t"] == t) / 1000.0 for t in TYPES}
    allx = np.concatenate([p["pts"][:, 0] for p in pipe_recs])
    allz = np.concatenate([p["pts"][:, 1] for p in pipe_recs])
    meta = {
        "origin": [int(X0), int(Y0)], "tile_size": TILE,
        "generated": datetime.date.today().isoformat(),
        "counts": {"pipes": len(pipe_recs), "nodes": int(len(d)),
                   "by_type": {t: sum(1 for p in pipe_recs if p["t"] == t) for t in TYPES}},
        "length_km": {"total": round(sum(length.values()), 1), **{t: round(length[t], 1) for t in TYPES}},
        "depth_stats": {"median": r2(np.median(d)), "p90": r2(np.percentile(d, 90)),
                        "capped_nodes": res["stats"]["capped_nodes"],
                        "cycle_edges_dropped": res["stats"]["cycle_edges_dropped"]},
        "params": {"COVER_MIN": COVER_MIN, "SLOPE_MIN": SLOPE_MIN, "DEPTH_CAP": DEPTH_CAP},
        "bbox_local": [r2(allx.min()), r2(allz.min()), r2(allx.max()), r2(allz.max())],
        "overview": {"file": "overview.bin", "y": OVERVIEW_Y, "by_type": ov_types},
        "sources": [
            {"name": "Reseau d'assainissement gravitaire (PLUi), Metropole Europeenne de Lille",
             "url": "https://data.lillemetropole.fr/geoserver/ogc/features/v1/collections/mel_plu:ass_gravit/items",
             "licence": "Licence Ouverte"},
            {"name": "IGN RGE ALTI (modele numerique de terrain) et BD TOPO (batiments)",
             "url": "https://geoservices.ign.fr/rgealti",
             "licence": "Licence Ouverte Etalab 2.0"},
            {"name": "Photo Panoramax, Metropole Europeenne de Lille",
             "url": "https://api.panoramax.xyz/#focus=pic&pic=9e1eca8f-410f-41f1-a51a-a751fa10d788",
             "licence": "Licence Ouverte 2.0"},
        ],
        "notes": {"skipped_features": skipped, "dem_pixel_m": dem.step, "nodes_without_dem_data": nodes_no_dem,
                  "overview_simplification_m": ov_tol},
    }
    (OUT / "meta.json").write_text(json.dumps(meta, separators=(",", ":"), ensure_ascii=False))

    # hero scene
    scene = build_scene(dem, res, nodes, pipe_recs)
    (OUT / "scene" / "ballon.json").write_text(json.dumps(scene, indent=1, ensure_ascii=False))
    src = ROOT / "data" / "photo" / "ballon.jpg"
    dst = OUT / "scene" / "ballon.jpg"
    if src.stat().st_size > 900_000:
        from PIL import Image
        Image.open(src).save(dst, quality=85, optimize=True)
    else:
        shutil.copyfile(src, dst)
    print(json.dumps(meta["depth_stats"]), json.dumps(meta["counts"]), json.dumps(meta["length_km"]))
    print(json.dumps(scene["camera"]), json.dumps(scene["regard"]), scene["pipes_from_regard"])


if __name__ == "__main__":
    main()
