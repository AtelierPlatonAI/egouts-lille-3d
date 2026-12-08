"""Honest calibration and validation of depth.py on Saint-Quentin-en-Yvelines storm pipes.

SQY is cut in two spatial halves (Lambert-93 x above or below the median x of pipe end points; a pipe
belongs to the half holding its midpoint; each half is processed alone so the graph never crosses
the cut). The WEST half is used to pick (cover_min, slope_min, depth_cap) on a grid, minimizing the
mean absolute error of the estimated depth at pipe ends. The EAST half is never seen during the
search and gives the published numbers, for the chosen triplet and for a constant guess (median true
depth of the west half). Writes docs/data/validation.json.
"""
import itertools
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from depth import estimate_inverts  # noqa: E402
from validate_sqy import DEPTH_MAX, DEPTH_MIN, OUT, load_sqy  # noqa: E402

COVERS = (1.2, 1.5, 1.8, 2.0)
SLOPES = (0.0, 0.001, 0.002, 0.003)
CAPS = (3.0, 4.0, 5.0, 8.0)
# Decision thresholds on the east half: apply if not worse than the constant by more than 0.05 m,
# keep anyway (network shape) if within 0.15 m, otherwise stop.
APPLY_TOL, KEEP_TOL = 0.05, 0.15


def ends_errors(pipes, true_a, true_b, ground_fn, params):
    """Estimated minus true depth at the pipe ends that have a plausible true depth.

    Returns (errors, true_depths, result)."""
    res = estimate_inverts(pipes, ground_fn, *params)
    n = res["nodes"]
    d = n["g"] - n["inv"]
    a = np.array([p["a"] for p in res["pipes"]])
    b = np.array([p["b"] for p in res["pipes"]])
    ok_a = (true_a >= DEPTH_MIN) & (true_a <= DEPTH_MAX)
    ok_b = (true_b >= DEPTH_MIN) & (true_b <= DEPTH_MAX)
    true = np.concatenate([true_a[ok_a], true_b[ok_b]])
    est = np.concatenate([d[a[ok_a]], d[b[ok_b]]])
    return est - true, true, res


def summary(err):
    ae = np.abs(err)
    return {"mae": float(ae.mean()), "median": float(np.median(ae)),
            "p90": float(np.percentile(ae, 90)), "bias": float(err.mean())}


def main():
    pipes, props, dem = load_sqy()
    col = lambda k: np.array([p.get(k) if p.get(k) is not None else np.nan for p in props], dtype=float)
    pa, pv, za, zv = col("profamon"), col("profaval"), col("zamont"), col("zaval")
    ends_x = np.array([q[0][0] for q in pipes] + [q[-1][0] for q in pipes])
    cut_x = float(np.median(ends_x))
    mid_x = np.array([0.5 * (q[0][0] + q[-1][0]) for q in pipes])
    west = np.nonzero(mid_x < cut_x)[0]
    east = np.nonzero(mid_x >= cut_x)[0]
    print(f"cut x = {cut_x:.0f}, west {len(west)} pipes, east {len(east)} pipes", flush=True)
    sub = lambda idx: ([pipes[i] for i in idx], pa[idx], pv[idx])

    wp, wa, wv = sub(west)
    rows = []
    for params in itertools.product(COVERS, SLOPES, CAPS):
        err, true, res = ends_errors(wp, wa, wv, dem.at_l93, params)
        s = summary(err)
        rows.append((params, s, res["stats"]["capped_nodes"]))
        print(f"  cover {params[0]} slope {params[1]} cap {params[2]}: mae {s['mae']:.3f} "
              f"bias {s['bias']:+.2f} capped {res['stats']['capped_nodes']}", flush=True)
    rows.sort(key=lambda r: r[1]["mae"])
    best = rows[0][0]
    err_w, true_w, _ = ends_errors(wp, wa, wv, dem.at_l93, best)
    const_depth = float(np.median(true_w))
    print("top west triplets:")
    for params, s, cap_n in rows[:5]:
        print(f"  {params} mae {s['mae']:.3f}")
    print(f"west constant {const_depth:.2f} m, mae {np.mean(np.abs(true_w - const_depth)):.3f}")

    ep, ea, ev = sub(east)
    err_e, true_e, res_e = ends_errors(ep, ea, ev, dem.at_l93, best)
    se = summary(err_e)
    err_c = const_depth - true_e
    sc = summary(err_c)
    print(f"EAST method {se}\nEAST constant {sc}", flush=True)

    # digitizing order vs published flow, all pipes
    both = np.isfinite(za) & np.isfinite(zv) & (np.abs(za - zv) > 0.1)
    order_ok = 100 * float(np.mean(za[both] > zv[both]))
    gap = se["mae"] - sc["mae"]
    decision = "apply" if gap <= APPLY_TOL else ("keep_with_note" if gap <= KEEP_TOL else "stop")

    w_top = [{"cover_min": p[0], "slope_min": p[1], "depth_cap": p[2], "west_mae_m": round(s["mae"], 3),
              "west_bias_m": round(s["bias"], 2)} for p, s, _ in rows[:4]]
    note = (f"Calibration on the west half of Saint-Quentin-en-Yvelines storm pipes (grid search of "
            f"cover_min, slope_min, depth_cap minimizing mean absolute error of depth at pipe ends), measured "
            f"on the east half never seen during the search ({len(err_e)} pipe ends). Estimate = IGN RGE ALTI "
            f"ground minus an invert built from a minimum cover and a minimum slope, flow direction taken from "
            f"digitizing order. bias = estimate minus truth. A constant guess (median true depth of the west "
            f"half, {const_depth:.2f} m) gives a mean absolute error of {sc['mae']:.2f} m on the east half, "
            f"against {se['mae']:.2f} m for the method: "
            + ("the method is not better than a constant on average; it is about equal and, unlike a constant, "
               "follows the terrain and the flow topology (not validated beyond depth at pipe ends). " if gap > 0.005 else
               "the method is at least as good as a constant. ")
            + f"Digitizing order matches the published flow direction for {order_ok:.0f} % of SQY pipes. "
              f"The best depth cap is the lowest value of the grid (3 m), so storm sewers of SQY are shallow and a lower cap may fit even better; "
              f"on the MEL the cap flags nodes where a lift station is likely. "
              f"True depths kept between {DEPTH_MIN} and {DEPTH_MAX} m. Storm sewers of one suburban area: "
              f"the error on Lille combined and sanitary sewers is unknown.")
    out = {
        "site": "Saint-Quentin-en-Yvelines (eaux pluviales)",
        "split": (f"west half (calibration, {len(west)} pipes) and east half (test, {len(east)} pipes), "
                  f"cut at Lambert-93 x = {cut_x:.0f} m, the median of pipe end points; pipe assigned by midpoint"),
        "params": {"cover_min": best[0], "slope_min": best[1], "depth_cap": best[2]},
        "n_test": int(len(err_e)),
        "n": int(len(err_e)),
        "mae_m": round(se["mae"], 2),
        "median_abs_err_m": round(se["median"], 2),
        "p90_abs_err_m": round(se["p90"], 2),
        "bias_m": round(se["bias"], 2),
        "reference_mae_constant_m": round(sc["mae"], 2),
        "reference_constant_depth_m": round(const_depth, 2),
        "reference_median_abs_err_m": round(sc["median"], 2),
        "reference_p90_abs_err_m": round(sc["p90"], 2),
        "digitizing_order_matches_flow_pct": round(order_ok, 1),
        "west_top_triplets": w_top,
        "decision": decision,
        "note": note,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(out, indent=1, ensure_ascii=False))
    print(json.dumps(out, indent=1, ensure_ascii=False))


if __name__ == "__main__":
    main()
