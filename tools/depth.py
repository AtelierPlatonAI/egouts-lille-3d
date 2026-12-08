"""Sewer invert estimation (contract section 3). Pure functions, numpy only.

Method (an ESTIMATE, not a survey):
- nodes = pipe end points snapped with a 0.5 m tolerance;
- flow direction = digitizing order (first vertex is upstream);
- g(n) = ground altitude at the node (ground_fn);
- nodes are processed in topological order (DFS back edges are dropped and counted):
    inv(n) = min(g(n) - cover_min, min over incoming pipes p from u of inv(u) - slope_min * length(p))
  then if g(n) - inv(n) > depth_cap: inv(n) = g(n) - depth_cap and the node is flagged capped;
- interior vertices: invert interpolated linearly along the cumulative length between the two end
  nodes, ground sampled at each vertex.
"""
import numpy as np

SNAP_TOL = 0.5
FLAG_CAPPED = 1


def snap_nodes(pipes, tol=SNAP_TOL):
    """Greedy snapping of pipe end points. Returns (node_xy, ends) with ends[i] = (a, b)."""
    cell = tol
    grid = {}
    node_xy = []
    ends = []
    tol2 = tol * tol

    def find_or_add(x, y):
        cx = int(np.floor(x / cell))
        cy = int(np.floor(y / cell))
        best = -1
        best_d2 = tol2
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for idx in grid.get((cx + dx, cy + dy), ()):
                    nx, ny = node_xy[idx]
                    d2 = (nx - x) ** 2 + (ny - y) ** 2
                    if d2 <= best_d2:
                        best_d2 = d2
                        best = idx
        if best >= 0:
            return best
        idx = len(node_xy)
        node_xy.append((x, y))
        grid.setdefault((cx, cy), []).append(idx)
        return idx

    for p in pipes:
        a = find_or_add(float(p[0][0]), float(p[0][1]))
        b = find_or_add(float(p[-1][0]), float(p[-1][1]))
        ends.append((a, b))
    return np.array(node_xy, dtype=np.float64).reshape(-1, 2), ends


def topological_order(n_nodes, edges):
    """Topological order of a directed graph after dropping DFS back edges.

    edges: list of (u, v, pipe_index). Returns (order, dropped_pipe_indices).
    DFS starts from sources (in-degree 0) first, so cycles are broken downstream of real sources.
    """
    out_start = np.zeros(n_nodes + 1, dtype=np.int64)
    for u, _, _ in edges:
        out_start[u + 1] += 1
    np.cumsum(out_start, out=out_start)
    fill = out_start[:-1].copy()
    out_v = np.zeros(len(edges), dtype=np.int64)
    out_e = np.zeros(len(edges), dtype=np.int64)
    indeg = np.zeros(n_nodes, dtype=np.int64)
    for u, v, e in edges:
        k = fill[u]
        out_v[k] = v
        out_e[k] = e
        fill[u] += 1
        indeg[v] += 1

    color = np.zeros(n_nodes, dtype=np.int8)  # 0 new, 1 on stack, 2 done
    ptr = out_start[:-1].copy()
    post = []
    dropped = set()
    starts = list(np.nonzero(indeg == 0)[0]) + list(range(n_nodes))
    for s in starts:
        if color[s] != 0:
            continue
        color[s] = 1
        stack = [s]
        while stack:
            u = stack[-1]
            if ptr[u] < out_start[u + 1]:
                k = ptr[u]
                ptr[u] += 1
                v = out_v[k]
                if color[v] == 0:
                    color[v] = 1
                    stack.append(v)
                elif color[v] == 1:
                    dropped.add(int(out_e[k]))  # back edge: closes a cycle
            else:
                color[u] = 2
                post.append(u)
                stack.pop()
    order = post[::-1]
    return order, dropped


def estimate_inverts(pipes, ground_fn, cover_min=1.8, slope_min=0.003, depth_cap=8.0):
    """Estimate invert altitudes.

    pipes: list of (n, 2) arrays of planar coordinates in meters, first vertex upstream.
    ground_fn(x, y): vectorized ground altitude (arrays in, array out).
    Returns a dict:
      "nodes": dict of arrays x, y, g, inv, deg (int), flags (int, bit 0 = capped)
      "pipes": list of dicts a, b (node indices, a upstream), pts (n, 4) = x, y, g, inv, cycle (bool)
      "stats": dict capped_nodes, cycle_edges_dropped
    """
    pipes = [np.asarray(p, dtype=np.float64) for p in pipes]
    node_xy, ends = snap_nodes(pipes)
    n_nodes = len(node_xy)
    g = np.asarray(ground_fn(node_xy[:, 0], node_xy[:, 1]), dtype=np.float64)

    # snapped geometry and lengths
    geoms = []
    lengths = np.zeros(len(pipes))
    for i, p in enumerate(pipes):
        q = p.copy()
        q[0] = node_xy[ends[i][0]]
        q[-1] = node_xy[ends[i][1]]
        geoms.append(q)
        lengths[i] = np.hypot(*np.diff(q, axis=0).T).sum()

    deg = np.zeros(n_nodes, dtype=np.int64)
    edges = []
    self_loops = set()
    for i, (a, b) in enumerate(ends):
        deg[a] += 1
        deg[b] += 1
        if a == b:
            self_loops.add(i)
        else:
            edges.append((a, b, i))

    order, dropped = topological_order(n_nodes, edges)
    dropped |= self_loops

    incoming = [[] for _ in range(n_nodes)]
    for a, b, i in edges:
        if i not in dropped:
            incoming[b].append((a, i))

    inv = np.zeros(n_nodes)
    flags = np.zeros(n_nodes, dtype=np.int64)
    for n in order:
        v = g[n] - cover_min
        for u, i in incoming[n]:
            c = inv[u] - slope_min * lengths[i]
            if c < v:
                v = c
        if g[n] - v > depth_cap:
            v = g[n] - depth_cap
            flags[n] |= FLAG_CAPPED
        inv[n] = v

    # interior vertices: ground sampled, inv interpolated along cumulative length
    counts = [len(q) for q in geoms]
    all_xy = np.concatenate(geoms)
    all_g = np.asarray(ground_fn(all_xy[:, 0], all_xy[:, 1]), dtype=np.float64)
    out_pipes = []
    off = 0
    for i, q in enumerate(geoms):
        n = counts[i]
        gg = all_g[off:off + n].copy()
        off += n
        a, b = ends[i]
        gg[0] = g[a]
        gg[-1] = g[b]
        seg = np.hypot(*np.diff(q, axis=0).T)
        cum = np.concatenate([[0.0], np.cumsum(seg)])
        t = cum / cum[-1] if cum[-1] > 0 else np.linspace(0, 1, n)
        ii = inv[a] + (inv[b] - inv[a]) * t
        out_pipes.append({
            "a": int(a), "b": int(b),
            "pts": np.column_stack([q[:, 0], q[:, 1], gg, ii]),
            "cycle": i in dropped,
        })

    return {
        "nodes": {"x": node_xy[:, 0], "y": node_xy[:, 1], "g": g, "inv": inv,
                  "deg": deg, "flags": flags},
        "pipes": out_pipes,
        "stats": {"capped_nodes": int((flags & FLAG_CAPPED).sum()),
                  "cycle_edges_dropped": len(dropped)},
    }
