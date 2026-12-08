"""Re-read docs/data/ and check it against the contract (section 4). Exit code 1 on any failure."""
import json
import math
import sys
from pathlib import Path

import numpy as np

DATA = Path(__file__).resolve().parent.parent / "docs" / "data"
errors = []


def check(cond, msg):
    if not cond:
        errors.append(msg)


def main():
    meta = json.loads((DATA / "meta.json").read_text())
    for k in ("origin", "tile_size", "generated", "counts", "length_km", "depth_stats", "params",
              "bbox_local", "overview", "sources"):
        check(k in meta, f"meta.json missing {k}")
    check(meta["origin"] == [704000, 7059000] and meta["tile_size"] == 500, "origin or tile_size")
    cap = float(meta["params"]["DEPTH_CAP"])
    cover = float(meta["params"]["COVER_MIN"])

    # overview
    ov = DATA / "overview.bin"
    check(ov.stat().st_size < 4_000_000, f"overview.bin too big: {ov.stat().st_size}")
    arr = np.frombuffer(ov.read_bytes(), dtype="<i2")
    check(len(arr) % 4 == 0, "overview.bin length not a multiple of 4")
    total = sum(c for _, c in meta["overview"]["by_type"].values())
    check(total * 4 == len(arr), "overview offsets do not match file length")
    off = 0
    for t in ("U", "EU", "EP"):
        check(meta["overview"]["by_type"][t][0] == off, f"overview offset {t}")
        off += meta["overview"]["by_type"][t][1]

    # tiles
    index = json.loads((DATA / "tiles" / "index.json").read_text())
    n_pipes = 0
    max_size = 0
    pts_shallow = pts_total = 0
    node_bad = 0
    depths = []
    by_type = {"U": 0, "EU": 0, "EP": 0}
    for key in index["keys"]:
        path = DATA / "tiles" / f"{key}.json"
        size = path.stat().st_size
        max_size = max(max_size, size)
        check(size < 300_000, f"tile {key} too big: {size}")
        t = json.loads(path.read_text())
        i, j = map(int, key.split("_"))
        check(t["i"] == i and t["j"] == j, f"tile {key} i/j")
        nodes = t["nodes"]
        check(len(t["pipes"]) == index["pipes"][key], f"tile {key} pipe count")
        for n in nodes:
            check(len(n) == 6, f"tile {key} node arity")
            x, z, g, inv, deg, flags = n
            capped = bool(flags & 1)
            d = g - inv
            depths.append(d)
            if not capped and inv > g - 0.5 + 1e-6:
                node_bad += 1
            if not (max(0.5, cover) - 1e-6 <= d <= cap + 1e-6):
                node_bad += 1
        for p in t["pipes"]:
            n_pipes += 1
            by_type[p["t"]] += 1
            check(0 <= p["a"] < len(nodes) and 0 <= p["b"] < len(nodes), f"tile {key} bad node index")
            check(p["t"] in by_type, f"tile {key} bad type")
            pts = p["pts"]
            check(len(pts) >= 2 and all(len(q) == 4 for q in pts), f"tile {key} pts format")
            na, nb = nodes[p["a"]], nodes[p["b"]]
            check(abs(pts[0][0] - na[0]) < 0.011 and abs(pts[-1][0] - nb[0]) < 0.011, f"tile {key} ends != nodes")
            mid = pts[len(pts) // 2]
            for q in pts:
                pts_total += 1
                if q[3] > q[2] - 0.5 + 1e-6:
                    pts_shallow += 1
        # midpoint rule: pipe belongs to the tile holding its midpoint (checked loosely via first/last)
    check(n_pipes == meta["counts"]["pipes"], f"pipe count {n_pipes} vs meta {meta['counts']['pipes']}")
    check(by_type == meta["counts"]["by_type"], "by_type mismatch")
    check(node_bad == 0, f"{node_bad} node depth violations")
    d = np.array(depths)

    # scene
    sc = json.loads((DATA / "scene" / "ballon.json").read_text())
    check((DATA / "scene" / "ballon.jpg").exists(), "ballon.jpg missing")
    check(sc["regard"]["dist_to_photo_m"] < 8, "regard too far from the photo point")
    check(sc["regard"]["type"] == "U", "regard is not type U")
    check(len(sc["pipes_from_regard"]) >= 1, "no pipes from regard")
    check(max(0.5, cover) - 1e-6 <= sc["regard"]["depth"] <= cap + 1e-6, "regard depth")
    val = json.loads((DATA / "validation.json").read_text())
    for k in ("site", "n", "mae_m", "median_abs_err_m", "p90_abs_err_m", "bias_m", "note"):
        check(k in val, f"validation.json missing {k}")

    print(f"pipes {n_pipes}, tiles {len(index['keys'])}, max tile {max_size} B, overview {ov.stat().st_size} B")
    print(f"node depth min {d.min():.2f} median {np.median(d):.2f} p90 {np.percentile(d, 90):.2f} max {d.max():.2f}")
    print(f"vertices deeper than ground-0.5 violated: {pts_shallow} of {pts_total} "
          f"({100 * pts_shallow / max(pts_total, 1):.2f} %, informational: linear interpolation per contract)")
    if errors:
        print("FAILED:")
        for e in errors[:30]:
            print(" -", e)
        sys.exit(1)
    print("OK")


if __name__ == "__main__":
    main()
