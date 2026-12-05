"""Compute a visibility-checked mesh diff. Input is one JSON request on stdin."""

import json
import re
import sys
from uuid import uuid4
import numpy as np

from scanner import PRIVATE, SITE, json_write, library
import trimesh


def alignment(before, after, span):
    """Fit three point pairs, then check the fourth without including it in the fit."""
    before, after = np.asarray(before, dtype=float), np.asarray(after, dtype=float)
    for p in (before, after):
        if p.shape != (4, 3) or not np.isfinite(p).all():
            raise ValueError(
                "Pick exactly four corresponding fixed landmarks on each mesh."
            )
        edges = p[1:3] - p[0]
        longest = max(np.linalg.norm(edges, axis=1))
        if longest < 1e-7 or np.linalg.norm(np.cross(*edges)) < longest**2 * 0.06:
            raise ValueError(
                "Spread the first three landmarks across the scene, away from a straight line."
            )
        if np.min(np.linalg.norm(p[:3] - p[3], axis=1)) < longest * 0.04:
            raise ValueError(
                "Choose a fourth check point separate from the first three."
            )
    x, y = after[:3], before[:3]
    xc, yc = x - x.mean(axis=0), y - y.mean(axis=0)
    u, singular, vt = np.linalg.svd(yc.T @ xc)
    sign = np.array([1.0, 1.0, np.linalg.det(u @ vt)])
    rot = (u * sign) @ vt
    scale = np.dot(singular, sign) / np.sum(xc * xc)
    m = np.eye(4)
    m[:3, :3] = scale * rot
    m[:3, 3] = y.mean(axis=0) - scale * rot @ x.mean(axis=0)
    residuals = np.linalg.norm(apply(after, m) - before, axis=1)
    if max(residuals) > 0.028 * span:
        raise ValueError(
            "The landmarks disagree. Pick the same stationary features in the same order."
        )
    return m


def apply(points, matrix):
    return points @ matrix[:3, :3].T + matrix[:3, 3]


def evidence(points, samples):
    """Count measured surfaces at, and confirmed free views through, each position."""
    world = apply(points, np.linalg.inv(samples["transform"]))
    same = np.zeros(len(points), dtype=np.uint16)
    clear = np.zeros_like(same)
    seen = 0
    while "d" + str(seen) in samples:
        i = str(seen)
        r, t, k = (samples[p + i] for p in ("r", "t", "k"))
        depth = samples["d" + i]
        original_h, original_w = samples["shape" + i]
        step = float(samples["step" + i])
        w, h, fx, fy, cx, cy = k
        view = world @ r.T + t
        front = view[:, 2] > 0.0001
        z = np.maximum(0.0001, view[:, 2])
        px = ((view[:, 0] / z * fx + cx) * original_w / w) / step
        py = ((view[:, 1] / z * fy + cy) * original_h / h) / step
        visible = (
            front
            & (px >= 0)
            & (py >= 0)
            & (px < depth.shape[1] - 0.5)
            & (py < depth.shape[0] - 0.5)
        )
        ids = np.flatnonzero(visible)
        measured = depth[np.rint(py[ids]).astype(int), np.rint(px[ids]).astype(int)]
        valid = np.isfinite(measured) & (measured > 0)
        delta = measured - z[ids]
        tol = z[ids] * 0.025
        same[ids] += valid & (abs(delta) <= tol)
        clear[ids] += valid & (delta > tol * 1.5)
        seen += 1
    if seen < 2:
        raise ValueError(
            "This revision has insufficient depth coverage for a comparison."
        )
    return same, clear


def changes(mesh, own, opposite, to_opposite):
    own_hits, _ = evidence(mesh.vertices, own)
    hits, free = evidence(apply(mesh.vertices, to_opposite), opposite)
    return (own_hits >= 2) & (hits == 0) & (free >= 2)


def overlay(mesh, mask, transform, color, destination):
    triangles = mask[np.asarray(mesh.faces)].all(axis=1)
    if not triangles.any():
        return ""
    layer = mesh.copy()
    layer.update_faces(triangles)
    layer.remove_unreferenced_vertices()
    layer.apply_transform(transform)
    layer.visual = trimesh.visual.ColorVisuals(
        layer, vertex_colors=np.tile(color, (len(layer.vertices), 1))
    )
    layer.export(destination)
    return destination.relative_to(SITE).as_posix()


def compare(request):
    before, after = request["before"], request["after"]
    if (
        not all(
            isinstance(x, str) and re.fullmatch("[a-f0-9]{32}", x)
            for x in (before, after)
        )
        or before == after
    ):
        raise ValueError("Select two distinct saved revisions.")
    entries = {s["id"]: s for s in library()}
    if (
        before not in entries
        or after not in entries
        or entries[before]["scene"] != entries[after]["scene"]
    ):
        raise ValueError("Both revisions must belong to the same saved scene.")
    if entries[before]["revision"] >= entries[after]["revision"]:
        raise ValueError("Choose an older revision followed by a newer revision.")
    meshes = [
        trimesh.load(SITE / "scans" / key / "scan.glb", force="mesh", process=False)
        for key in (before, after)
    ]
    span = max(meshes[0].extents)
    matrix = alignment(request["beforePoints"], request["afterPoints"], span)
    with (
        np.load(PRIVATE / before / "visibility.npz", allow_pickle=False) as old,
        np.load(PRIVATE / after / "visibility.npz", allow_pickle=False) as new,
    ):
        plus = changes(meshes[1], new, old, matrix)
        minus = changes(meshes[0], old, new, np.linalg.inv(matrix))
    folder = SITE / "comparisons" / (before + "-" + after)
    subset = folder / uuid4().hex
    subset.mkdir(parents=True)
    result = {
        "matrix": matrix.flatten().tolist(),
        "added": overlay(
            meshes[1], plus, matrix, [164, 226, 99, 255], subset / "added.glb"
        ),
        "removed": overlay(
            meshes[0], minus, np.eye(4), [252, 130, 106, 255], subset / "removed.glb"
        ),
    }
    json_write(folder / "index.json", result)
    return result


if __name__ == "__main__":
    try:
        print(json.dumps(compare(json.load(sys.stdin))))
    except (ValueError, KeyError, FileNotFoundError) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
