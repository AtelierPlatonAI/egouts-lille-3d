"""Small tests for depth.py. Run: .venv/bin/python -m pytest -q tools  (or run this file directly)."""
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from depth import estimate_inverts as _estimate  # noqa: E402


def estimate_inverts(pipes, ground_fn, cover_min=1.8, slope_min=0.003, depth_cap=8.0):
    """Tests use fixed explicit parameters, independent of the calibrated defaults of depth.py."""
    return _estimate(pipes, ground_fn, cover_min, slope_min, depth_cap)


def flat(h=100.0):
    return lambda x, y: np.full(np.shape(x), h, dtype=float)


def line(*pts):
    return np.array(pts, dtype=float)


def test_straight_line_on_plain():
    pipes = [line((0, 0), (100, 0)), line((100.2, 0), (200, 0))]  # second start snaps to first end
    r = estimate_inverts(pipes, flat())
    n = r["nodes"]
    assert len(n["x"]) == 3
    assert list(n["deg"]) == [1, 2, 1]
    assert np.allclose(n["inv"], [98.2, 97.9, 97.6])
    assert r["stats"] == {"capped_nodes": 0, "cycle_edges_dropped": 0}
    assert r["pipes"][0]["a"] == 0 and r["pipes"][0]["b"] == 1


def test_interior_vertex_interpolation():
    r = estimate_inverts([line((0, 0), (50, 0), (100, 0))], flat())
    pts = r["pipes"][0]["pts"]
    assert pts.shape == (3, 4)
    assert np.isclose(pts[1, 3], (pts[0, 3] + pts[2, 3]) / 2)
    assert np.allclose(pts[:, 2], 100.0)


def test_confluence_takes_the_deepest_constraint():
    # two branches of different length join at node C, then one pipe D
    pipes = [line((0, 0), (100, 0)), line((100, 100), (100, 0)), line((100, 0), (200, 0))]
    r = estimate_inverts(pipes, flat())
    n = r["nodes"]
    # all upstream nodes are at 98.2, the confluence is limited by the longer branch (100 m both)
    c = r["pipes"][0]["b"]
    assert r["pipes"][1]["b"] == c
    assert np.isclose(n["inv"][c], 98.2 - 0.3)
    # longer branch dominates
    pipes2 = [line((0, 0), (100, 0)), line((100, 300), (100, 0)), line((100, 0), (200, 0))]
    r2 = estimate_inverts(pipes2, flat())
    c2 = r2["pipes"][0]["b"]
    assert np.isclose(r2["nodes"]["inv"][c2], 98.2 - 0.003 * 300)


def test_cycle_is_broken_and_counted():
    pipes = [line((0, 0), (100, 0)), line((100, 0), (50, 80)), line((50, 80), (0, 0))]
    r = estimate_inverts(pipes, flat())
    assert r["stats"]["cycle_edges_dropped"] == 1
    assert sum(p["cycle"] for p in r["pipes"]) == 1
    assert np.all(np.isfinite(r["nodes"]["inv"]))


def test_depth_cap_flags_node():
    ground = lambda x, y: 100.0 + 2.0 * np.asarray(x)  # steep uphill along the flow
    r = estimate_inverts([line((0, 0), (10, 0))], ground)
    n = r["nodes"]
    assert r["stats"]["capped_nodes"] == 1
    assert n["flags"][1] == 1 and n["flags"][0] == 0
    assert np.isclose(n["g"][1] - n["inv"][1], 8.0)


def test_depth_always_within_bounds():
    rng = np.random.default_rng(0)
    pipes = [line(*(rng.uniform(0, 300, 2) for _ in range(2))) for _ in range(200)]
    ground = lambda x, y: 50 + 0.02 * np.asarray(x) + 3 * np.sin(np.asarray(y) / 40)
    r = estimate_inverts(pipes, ground)
    d = r["nodes"]["g"] - r["nodes"]["inv"]
    assert d.min() >= 1.8 - 1e-9 and d.max() <= 8.0 + 1e-9


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
