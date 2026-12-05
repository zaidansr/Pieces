"""Non-destructive 3D scan cleanup, Taubin surface smoothing, and vertex color denoising."""

from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
from pathlib import Path

import numpy as np

from PIL import Image
from scanner import LIBRARY, PRIVATE, SITE, json_write, library
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import ConvexHull
import trimesh


def valid_id(capture_id: str) -> str:
    if not isinstance(capture_id, str) or not re.fullmatch(r"[a-f0-9]{32}", capture_id):
        raise ValueError("Select a saved scan revision.")
    return capture_id


def build_adjacency(
    num_verts: int, faces: np.ndarray
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Return (row_idx, col_idx, degree) for symmetric vertex adjacency."""
    e01 = faces[:, [0, 1]]
    e12 = faces[:, [1, 2]]
    e20 = faces[:, [2, 0]]
    edges = np.vstack([e01, e12, e20])
    rows = np.concatenate([edges[:, 0], edges[:, 1]])
    cols = np.concatenate([edges[:, 1], edges[:, 0]])
    # Deduplicate edges
    pair_keys = rows.astype(np.int64) * num_verts + cols.astype(np.int64)
    _, uniq = np.unique(pair_keys, return_index=True)
    rows, cols = rows[uniq], cols[uniq]
    deg = np.bincount(rows, minlength=num_verts).astype(np.float64)
    return rows, cols, deg


def taubin_smooth(
    verts: np.ndarray,
    faces: np.ndarray,
    iterations: int = 4,
    lam: float = 0.42,
    mu: float = -0.45,
) -> np.ndarray:
    """Volume-preserving Taubin smoothing (alternating shrink/inflate Laplacian steps)."""
    n = len(verts)
    rows, cols, deg = build_adjacency(n, faces)
    safe_deg = np.maximum(deg, 1.0)[:, None]
    out = verts.astype(np.float64, copy=True)

    for _ in range(iterations):
        for factor in (lam, mu):
            avg = np.zeros_like(out)
            np.add.at(avg, rows, out[cols])
            avg /= safe_deg
            mask = deg > 0
            out[mask] += factor * (avg[mask] - out[mask])
    return out


def denoise_colors(
    colors_rgba: np.ndarray, faces: np.ndarray, strength: float = 0.35
) -> np.ndarray:
    """Edge-preserving bilateral 1-ring vertex color denoise to remove speckled noise."""
    n = len(colors_rgba)
    rows, cols, deg = build_adjacency(n, faces)
    rgb = colors_rgba[:, :3].astype(np.float64)

    # Bilateral weight: blend neighbors with similar color, preserve sharp object edges
    diff = np.linalg.norm(rgb[cols] - rgb[rows], axis=1)
    weights = np.exp(-((diff / 42.0) ** 2))

    w_sum = np.zeros(n, dtype=np.float64)
    c_sum = np.zeros_like(rgb)
    np.add.at(w_sum, rows, weights)
    np.add.at(c_sum, rows, rgb[cols] * weights[:, None])

    has_nbr = w_sum > 1e-6
    blended = rgb.copy()
    blended[has_nbr] = (1.0 - strength) * rgb[has_nbr] + strength * (
        c_sum[has_nbr] / w_sum[has_nbr, None]
    )

    # Gentle studio contrast/clarity lift (in linear space, keep highlights safe)
    norm = np.clip(blended / 255.0, 0.0, 1.0)
    # Subtle S-curve around midpoint to reduce washed-out look
    lifted = np.clip(norm * 1.04 - 0.015, 0.0, 1.0)
    out = colors_rgba.copy()
    out[:, :3] = np.round(lifted * 255.0).astype(np.uint8)
    return out


def remove_stretched_and_islands(mesh: trimesh.Trimesh) -> trimesh.Trimesh:
    """Remove stretched webbing triangles and tiny disconnected floating islands."""
    verts = np.asarray(mesh.vertices, dtype=np.float64)
    faces = np.asarray(mesh.faces, dtype=np.int64)
    if len(faces) < 100:
        return mesh

    # 1. Compute edge lengths per triangle and drop extreme stretched webbing triangles
    v0, v1, v2 = verts[faces[:, 0]], verts[faces[:, 1]], verts[faces[:, 2]]
    e0 = np.linalg.norm(v1 - v0, axis=1)
    e1 = np.linalg.norm(v2 - v1, axis=1)
    e2 = np.linalg.norm(v0 - v2, axis=1)
    max_e = np.maximum(np.maximum(e0, e1), e2)
    min_e = np.maximum(np.minimum(np.minimum(e0, e1), e2), 1e-8)
    med_e = float(np.median(max_e))

    # Drop triangles that are both abnormally long (> 4.5x median) or extreme slivers (> 3.2x median & aspect > 7)
    aspect = max_e / min_e
    good = (max_e < med_e * 4.8) & ~((max_e > med_e * 3.0) & (aspect > 7.5))
    if np.count_nonzero(good) > len(faces) * 0.6:
        mesh = mesh.copy()
        mesh.update_faces(good)
        mesh.remove_unreferenced_vertices()

    # 2. Remove tiny floating disconnected components (< 0.4% of faces)
    faces = np.asarray(mesh.faces, dtype=np.int64)
    n_verts = len(mesh.vertices)
    if len(faces) > 500:
        rows = np.concatenate(
            [
                faces[:, 0],
                faces[:, 1],
                faces[:, 2],
                faces[:, 1],
                faces[:, 2],
                faces[:, 0],
            ]
        )
        cols = np.concatenate(
            [
                faces[:, 1],
                faces[:, 2],
                faces[:, 0],
                faces[:, 0],
                faces[:, 1],
                faces[:, 2],
            ]
        )
        graph = csr_matrix(
            (np.ones(len(rows), dtype=np.int8), (rows, cols)), shape=(n_verts, n_verts)
        )
        n_comp, v_labels = connected_components(graph, directed=False)
        if n_comp > 1:
            f_labels = v_labels[faces[:, 0]]
            counts = np.bincount(f_labels, minlength=n_comp)
            min_keep = max(80, int(len(faces) * 0.004))
            keep_comps = counts >= min_keep
            # Always keep the largest component
            keep_comps[int(np.argmax(counts))] = True
            keep_faces = keep_comps[f_labels]
            if np.count_nonzero(keep_faces) > len(faces) * 0.5:
                mesh = mesh.copy()
                mesh.update_faces(keep_faces)
                mesh.remove_unreferenced_vertices()
    return mesh


def rotation_between(v_from: np.ndarray, v_to: np.ndarray) -> np.ndarray:
    """3x3 Rodrigues rotation matrix mapping unit vector v_from to unit vector v_to."""
    a = v_from / max(float(np.linalg.norm(v_from)), 1e-12)
    b = v_to / max(float(np.linalg.norm(v_to)), 1e-12)
    c = float(np.clip(np.dot(a, b), -1.0, 1.0))
    if c > 1.0 - 1e-9:
        return np.eye(3)
    if c < -1.0 + 1e-9:
        axis = np.cross(a, np.array([1.0, 0.0, 0.0]))
        if np.linalg.norm(axis) < 1e-6:
            axis = np.cross(a, np.array([0.0, 0.0, 1.0]))
        axis /= np.linalg.norm(axis)
        return -np.eye(3) + 2.0 * np.outer(axis, axis)
    v = np.cross(a, b)
    s = float(np.linalg.norm(v))
    vx = np.array([[0.0, -v[2], v[1]], [v[2], 0.0, -v[0]], [-v[1], v[0], 0.0]])
    return np.eye(3) + vx + (vx @ vx) * ((1.0 - c) / (s * s))


def min_area_rect_angle(pts_2d: np.ndarray) -> float:
    """Return yaw angle (radians) that aligns the minimum-area bounding rectangle of pts_2d with X/Z."""
    if len(pts_2d) < 4:
        return 0.0
    try:
        hull = ConvexHull(pts_2d)
        hp = pts_2d[hull.vertices]
    except Exception:
        return 0.0
    best_area = float("inf")
    best_angle = 0.0
    for i in range(len(hp)):
        edge = hp[(i + 1) % len(hp)] - hp[i]
        if np.linalg.norm(edge) < 1e-8:
            continue
        ang = float(np.arctan2(edge[1], edge[0]))
        ca, sa = np.cos(-ang), np.sin(-ang)
        rot = np.array([[ca, -sa], [sa, ca]])
        proj = hp @ rot.T
        spans = proj.max(axis=0) - proj.min(axis=0)
        area = float(spans[0] * spans[1])
        if area < best_area:
            best_area = area
            # Ensure long axis aligns with X
            best_angle = ang if spans[0] >= spans[1] else ang + np.pi * 0.5
    return best_angle


def fit_tabletop_plane(mesh: trimesh.Trimesh) -> tuple[np.ndarray, float, np.ndarray]:
    """Fit the dominant tabletop 3D plane via area-weighted RANSAC + SVD refinement.
    Returns (unit_normal_up, plane_offset_d, inlier_face_mask) where n . p + d = 0."""
    centroids = np.asarray(mesh.triangles_center, dtype=np.float64)
    normals = np.asarray(mesh.face_normals, dtype=np.float64)
    areas = np.maximum(np.asarray(mesh.area_faces, dtype=np.float64), 1e-12)
    extents = np.asarray(mesh.extents, dtype=np.float64)
    span = max(float(np.max(extents)), 1e-4)
    tol = max(0.016 * span, 0.03)

    # Subsample up to 4500 faces weighted by area for fast deterministic RANSAC
    rng = np.random.default_rng(42)
    n_faces = len(centroids)
    if n_faces > 4500:
        probs = areas / areas.sum()
        idx = rng.choice(n_faces, size=4500, replace=False, p=probs)
        s_pts, s_nrm, s_area = centroids[idx], normals[idx], areas[idx]
    else:
        s_pts, s_nrm, s_area = centroids, normals, areas

    # Prefer roughly upward-facing candidate faces (within 70 deg of current Y)
    up_mask = np.abs(s_nrm[:, 1]) > 0.30
    cand_idx = (
        np.flatnonzero(up_mask)
        if np.count_nonzero(up_mask) >= 60
        else np.arange(len(s_pts))
    )

    best_score = -1.0
    best_n = np.array([0.0, 1.0, 0.0])
    best_d = 0.0

    for _ in range(700):
        tri = rng.choice(cand_idx, size=3, replace=False)
        p0, p1, p2 = s_pts[tri[0]], s_pts[tri[1]], s_pts[tri[2]]
        n = np.cross(p1 - p0, p2 - p0)
        norm = float(np.linalg.norm(n))
        if norm < 1e-7:
            continue
        n /= norm
        if n[1] < 0:
            n = -n
        # Reject near-vertical walls (>68 deg from Y)
        if n[1] < 0.37:
            continue
        d = -float(np.dot(n, p0))
        dist = np.abs(s_pts @ n + d)
        align = np.abs(s_nrm @ n)
        inliers = (dist < tol) & (align > 0.78)
        score = float(s_area[inliers].sum())
        if score > best_score:
            best_score = score
            best_n = n
            best_d = d

    # Refine normal & offset on all mesh inliers via SVD
    dist_all = np.abs(centroids @ best_n + best_d)
    align_all = np.abs(normals @ best_n)
    inlier_mask = (dist_all < tol * 1.25) & (align_all > 0.72)
    if np.count_nonzero(inlier_mask) >= 30:
        pts_in = centroids[inlier_mask]
        mean = pts_in.mean(axis=0)
        _, _, vt = np.linalg.svd(pts_in - mean, full_matrices=False)
        refined = vt[-1]
        if np.dot(refined, best_n) < 0:
            refined = -refined
        best_n = refined / max(float(np.linalg.norm(refined)), 1e-12)
        best_d = -float(np.dot(best_n, mean))
        dist_all = np.abs(centroids @ best_n + best_d)
        align_all = np.abs(normals @ best_n)
        inlier_mask = (dist_all < tol * 1.25) & (align_all > 0.72)

    return best_n, best_d, inlier_mask


def level_tabletop_mesh(
    mesh: trimesh.Trimesh,
) -> tuple[trimesh.Trimesh, np.ndarray, float]:
    """Rotate and translate mesh so the tabletop is dead-flat horizontal at y=0 and aligned to X/Z.
    Returns (leveled_mesh, transform_4x4, original_tilt_degrees)."""
    n, d, inliers = fit_tabletop_plane(mesh)
    tilt_deg = float(np.degrees(np.arccos(np.clip(n[1], -1.0, 1.0))))
    r_level = rotation_between(n, np.array([0.0, 1.0, 0.0]))

    leveled = mesh.copy()
    m1 = np.eye(4)
    m1[:3, :3] = r_level
    leveled.apply_transform(m1)

    # Compute tabletop y and align rectangle with X/Z
    centroids = np.asarray(leveled.triangles_center, dtype=np.float64)
    in_pts = centroids[inliers] if np.count_nonzero(inliers) >= 30 else centroids
    plane_y = float(np.median(in_pts[:, 1]))

    yaw = min_area_rect_angle(in_pts[:, [0, 2]])
    cy, sy = float(np.cos(-yaw)), float(np.sin(-yaw))
    r_yaw = np.array([[cy, 0.0, -sy], [0.0, 1.0, 0.0], [sy, 0.0, cy]])

    m2 = np.eye(4)
    m2[:3, :3] = r_yaw
    m2[1, 3] = -plane_y
    leveled.apply_transform(m2)

    # Center X and Z on the tabletop inliers
    centroids2 = np.asarray(leveled.triangles_center, dtype=np.float64)
    in_pts2 = centroids2[inliers] if np.count_nonzero(inliers) >= 30 else centroids2
    x0, x1 = np.percentile(in_pts2[:, 0], [2, 98])
    z0, z1 = np.percentile(in_pts2[:, 2], [2, 98])
    cx, cz = float((x0 + x1) * 0.5), float((z0 + z1) * 0.5)

    m3 = np.eye(4)
    m3[0, 3] = -cx
    m3[2, 3] = -cz
    leveled.apply_transform(m3)

    total_m = m3 @ m2 @ m1
    return leveled, total_m, tilt_deg


def estimate_plane_y(mesh: trimesh.Trimesh) -> float:
    verts = np.asarray(mesh.vertices, dtype=np.float64)
    normals = np.asarray(mesh.face_normals, dtype=np.float64)
    centroids = np.asarray(mesh.triangles_center, dtype=np.float64)
    areas = np.asarray(mesh.area_faces, dtype=np.float64)
    flat = np.abs(normals[:, 1]) > 0.75
    if np.count_nonzero(flat) > max(50, int(len(centroids) * 0.05)):
        ys, weights = centroids[flat, 1], areas[flat]
    else:
        ys, weights = verts[:, 1], None
    lo, hi = np.percentile(ys, [2, 95])
    if hi - lo < 1e-5:
        return float(np.median(ys))
    upper = lo + 0.70 * (hi - lo)
    hist, edges = np.histogram(ys, bins=64, range=(lo, upper), weights=weights)
    peak = int(np.argmax(hist))
    band = (ys >= edges[max(0, peak - 1)]) & (ys <= edges[min(64, peak + 2)])
    return (
        float(np.median(ys[band]))
        if np.any(band)
        else float((edges[peak] + edges[peak + 1]) * 0.5)
    )


def srgb_to_linear_u8(rgb: list[int] | np.ndarray) -> np.ndarray:
    arr = np.clip(np.asarray(rgb, dtype=np.float64) / 255.0, 0.0, 1.0)
    lin = np.where(arr <= 0.04045, arr / 12.92, ((arr + 0.055) / 1.055) ** 2.4)
    return np.round(lin * 255.0).astype(np.uint8)


def build_support_slab(
    mesh: trimesh.Trimesh, plane_y: float, surface_hint: dict | None = None
) -> trimesh.Trimesh | None:
    """Synthesize a clean solid tabletop/floor slab right beneath plane_y to close COLMAP holes."""
    if surface_hint and surface_hint.get("fill_holes") is False:
        return None
    verts = np.asarray(mesh.vertices, dtype=np.float64)
    normals = np.asarray(mesh.vertex_normals, dtype=np.float64)
    near = (np.abs(verts[:, 1] - plane_y) < 0.075) & (np.abs(normals[:, 1]) > 0.65)
    if np.count_nonzero(near) < 150:
        near = np.abs(verts[:, 1] - plane_y) < 0.085
    if np.count_nonzero(near) < 150:
        return None
    pts = verts[near]
    # Fit oriented rectangle in XZ so the white tabletop slab sits flush with the table edges
    ang = min_area_rect_angle(pts[:, [0, 2]])
    ca, sa = float(np.cos(-ang)), float(np.sin(-ang))
    rot2 = np.array([[ca, -sa], [sa, ca]])
    local_xz = pts[:, [0, 2]] @ rot2.T
    x0, x1 = np.percentile(local_xz[:, 0], [2.5, 97.5])
    z0, z1 = np.percentile(local_xz[:, 1], [2.5, 97.5])
    sx, sz = float(x1 - x0), float(z1 - z0)
    if sx < 0.3 or sz < 0.3:
        return None

    # Determine slab color: AI surface hint if provided, else bright 75th-percentile of near-plane vertices
    if (
        surface_hint
        and isinstance(surface_hint.get("color_rgb"), list)
        and len(surface_hint["color_rgb"]) == 3
    ):
        lin_rgb = srgb_to_linear_u8(surface_hint["color_rgb"])
    elif (
        hasattr(mesh.visual, "vertex_colors")
        and mesh.visual.vertex_colors is not None
        and len(mesh.visual.vertex_colors) == len(verts)
    ):
        vc = np.asarray(mesh.visual.vertex_colors[near, :3], dtype=np.float64)
        lin_rgb = np.clip(np.percentile(vc, 72, axis=0), 30, 238).astype(np.uint8)
    else:
        lin_rgb = np.array([210, 210, 206], dtype=np.uint8)

    thickness = max(0.032, min(sx, sz) * 0.018)
    slab = trimesh.creation.box(extents=[sx, thickness, sz])
    # Rotate slab back into world XZ and place top face just below plane_y
    local_center = np.array([(x0 + x1) * 0.5, (z0 + z1) * 0.5])
    world_center = local_center @ rot2
    m_slab = np.eye(4)
    m_slab[0, 0], m_slab[0, 2] = ca, sa
    m_slab[2, 0], m_slab[2, 2] = -sa, ca
    m_slab[0, 3] = world_center[0]
    m_slab[1, 3] = plane_y - 0.022 - thickness * 0.5
    m_slab[2, 3] = world_center[1]
    slab.apply_transform(m_slab)
    rgba = np.array([lin_rgb[0], lin_rgb[1], lin_rgb[2], 255], dtype=np.uint8)
    slab.visual = trimesh.visual.ColorVisuals(
        slab, vertex_colors=np.tile(rgba, (len(slab.vertices), 1))
    )
    return slab


def camera_focus_point(
    vis_path: Path, extra_transform: np.ndarray | None = None
) -> np.ndarray | None:
    """Compute the 3D point where the calibrated camera optical axes converge (the orbited subject)."""
    if not vis_path.is_file():
        return None
    try:
        with np.load(vis_path, allow_pickle=False) as samples:
            base_t = np.asarray(samples["transform"], dtype=np.float64)
            t_all = (
                (extra_transform @ base_t) if extra_transform is not None else base_t
            )
            inv_rot = t_all[:3, :3]
            system = np.zeros((3, 3), dtype=np.float64)
            target = np.zeros(3, dtype=np.float64)
            i = 0
            while f"r{i}" in samples:
                r = np.asarray(samples[f"r{i}"], dtype=np.float64)
                t = np.asarray(samples[f"t{i}"], dtype=np.float64)
                cam_world = -r.T @ t
                dir_world = r[2]
                cam = (t_all @ np.r_[cam_world, 1.0])[:3]
                ray = inv_rot @ dir_world
                ray /= max(float(np.linalg.norm(ray)), 1e-12)
                a = np.eye(3) - np.outer(ray, ray)
                system += a
                target += a @ cam
                i += 1
            if i < 3:
                return None
            return np.linalg.solve(system, target)
    except Exception:
        return None


def crop_to_tabletop_subject(
    mesh: trimesh.Trimesh, focus_pt: np.ndarray | None = None
) -> tuple[trimesh.Trimesh, np.ndarray]:
    """Isolate the orbited tabletop + objects on top from surrounding room floor/walls.
    Assumes mesh is already roughly leveled (Y-up). Returns (cropped_mesh, shift_transform_4x4)."""
    centroids = np.asarray(mesh.triangles_center, dtype=np.float64)
    normals = np.asarray(mesh.face_normals, dtype=np.float64)
    areas = np.maximum(np.asarray(mesh.area_faces, dtype=np.float64), 1e-12)
    verts = np.asarray(mesh.vertices, dtype=np.float64)
    span_xz = max(float(np.ptp(verts[:, 0])), float(np.ptp(verts[:, 2])), 1e-4)

    # 1. Determine horizontal focus (fx, fz): camera convergence point or densest face cell
    if focus_pt is not None and np.isfinite(focus_pt).all():
        fx, fz = float(focus_pt[0]), float(focus_pt[2])
    else:
        cell = max(span_xz * 0.08, 0.15)
        ij = np.floor(centroids[:, [0, 2]] / cell).astype(np.int64)
        uniq, counts = np.unique(ij, axis=0, return_counts=True)
        best = uniq[int(np.argmax(counts))]
        fx, fz = float((best[0] + 0.5) * cell), float((best[1] + 0.5) * cell)

    # 2. Find the tabletop elevation table_y near (fx, fz) (flat upward faces within focus radius)
    dist_xz = np.hypot(centroids[:, 0] - fx, centroids[:, 2] - fz)
    near_r = max(span_xz * 0.24, 0.9)
    near_flat = (dist_xz < near_r) & (np.abs(normals[:, 1]) > 0.78)
    if np.count_nonzero(near_flat) < 150:
        near_flat = (dist_xz < near_r * 1.6) & (np.abs(normals[:, 1]) > 0.65)
    if np.count_nonzero(near_flat) < 80:
        return mesh, np.eye(4)

    ys = centroids[near_flat, 1]
    ws = areas[near_flat]
    ylo, yhi = np.percentile(ys, [2, 98])
    if yhi - ylo < 1e-4:
        table_y = float(np.median(ys))
    else:
        hist, edges = np.histogram(ys, bins=48, range=(ylo, yhi), weights=ws)
        peak = int(np.argmax(hist))
        band = (ys >= edges[max(0, peak - 1)]) & (ys <= edges[min(48, peak + 2)])
        table_y = (
            float(np.median(ys[band]))
            if np.any(band)
            else float((edges[peak] + edges[peak + 1]) * 0.5)
        )

    # 3. Keep faces at or above the tabletop rim (drops room floor below table_y - 0.085)
    #    and keep the connected component closest to (fx, fz) (drops distant walls/chairs)
    y_span = max(
        float(np.percentile(verts[:, 1], 99) - np.percentile(verts[:, 1], 1)), 0.5
    )
    rim_below = max(0.065, min(0.11, y_span * 0.10))
    above_floor = centroids[:, 1] >= (table_y - rim_below)
    if np.count_nonzero(above_floor) < 500:
        return mesh, np.eye(4)

    sub_idx = np.flatnonzero(above_floor)
    sub_xz = centroids[sub_idx][:, [0, 2]]

    # Fast 2D grid connected components around the focus tabletop
    cell = max(span_xz * 0.015, 0.05)
    grid_ij = np.floor(sub_xz / cell).astype(np.int64)
    uniq_cells, inv = np.unique(grid_ij, axis=0, return_inverse=True)
    m = len(uniq_cells)
    cell_to_id = {(int(c[0]), int(c[1])): idx for idx, c in enumerate(uniq_cells)}
    rows, cols = [], []
    for idx, c in enumerate(uniq_cells):
        ci, cj = int(c[0]), int(c[1])
        for di, dj in ((1, 0), (0, 1), (1, 1), (1, -1)):
            nbr = cell_to_id.get((ci + di, cj + dj))
            if nbr is not None:
                rows.extend((idx, nbr))
                cols.extend((nbr, idx))
    if rows:
        graph = csr_matrix(
            (np.ones(len(rows), dtype=np.int8), (rows, cols)), shape=(m, m)
        )
        n_comp, cell_labels = connected_components(graph, directed=False)
    else:
        n_comp, cell_labels = m, np.arange(m, dtype=np.int32)

    face_comp = cell_labels[inv]
    # Score each component by how many faces sit near (fx, fz)
    best_cid = -1
    best_score = -1.0
    for cid in range(n_comp):
        cmask = face_comp == cid
        if np.count_nonzero(cmask) < 400:
            continue
        c_pts = sub_xz[cmask]
        # Prefer components containing points very close to (fx, fz)
        near_focus = np.count_nonzero(
            np.hypot(c_pts[:, 0] - fx, c_pts[:, 1] - fz) < near_r
        )
        if near_focus > best_score:
            best_score = float(near_focus)
            best_cid = cid

    if best_cid < 0:
        return mesh, np.eye(4)

    keep_faces = np.zeros(len(mesh.faces), dtype=bool)
    keep_faces[sub_idx[face_comp == best_cid]] = True
    cropped = mesh.copy()
    cropped.update_faces(keep_faces)
    cropped.remove_unreferenced_vertices()

    # Re-level precisely on the isolated tabletop so tabletop = y=0, squared to X/Z, centered at (0,0)
    leveled, m_relevel, _ = level_tabletop_mesh(cropped)
    return leveled, m_relevel


def enhance_mesh(
    mesh: trimesh.Trimesh,
    iterations: int = 1,
    surface_hint: dict | None = None,
    focus_pt: np.ndarray | None = None,
) -> tuple[trimesh.Trimesh, np.ndarray, float]:
    """Level scene, isolate the orbited tabletop, clean islands/slivers, Taubin smooth, and denoise colors."""
    cleaned = remove_stretched_and_islands(mesh)
    cleaned, level_m, tilt_deg = level_tabletop_mesh(cleaned)

    # Transform focus point into leveled coordinates and isolate just the tabletop subject
    leveled_focus = (
        (level_m @ np.r_[focus_pt, 1.0])[:3] if focus_pt is not None else None
    )
    cleaned, crop_m = crop_to_tabletop_subject(cleaned, leveled_focus)
    total_m = crop_m @ level_m

    # Trim any remaining tiny clutter far below the tabletop (y < -0.14)
    c_verts = np.asarray(cleaned.vertices, dtype=np.float64)
    above_floor = c_verts[:, 1] > -0.14
    keep_f = above_floor[np.asarray(cleaned.faces)].all(axis=1)
    if np.count_nonzero(keep_f) > len(cleaned.faces) * 0.70:
        cleaned = cleaned.copy()
        cleaned.update_faces(keep_f)
        cleaned.remove_unreferenced_vertices()

    cleaned.vertices = taubin_smooth(
        np.asarray(cleaned.vertices), np.asarray(cleaned.faces), iterations=iterations
    )

    # Gently flatten minor micro-noise on the tabletop plane (y = 0)
    plane_y = 0.0
    verts = np.asarray(cleaned.vertices, dtype=np.float64).copy()
    on_plane = np.abs(verts[:, 1] - plane_y) < 0.022
    if np.count_nonzero(on_plane) > 150:
        verts[on_plane, 1] = verts[on_plane, 1] * 0.55 + plane_y * 0.45
        cleaned.vertices = verts

    if (
        hasattr(cleaned.visual, "vertex_colors")
        and cleaned.visual.vertex_colors is not None
        and len(cleaned.visual.vertex_colors) == len(cleaned.vertices)
    ):
        vc = np.asarray(cleaned.visual.vertex_colors, dtype=np.uint8)
        cleaned.visual = trimesh.visual.ColorVisuals(
            cleaned,
            vertex_colors=denoise_colors(vc, np.asarray(cleaned.faces), strength=0.25),
        )

    return cleaned, total_m, tilt_deg


def apply_nano_banana_texture(
    mesh: trimesh.Trimesh, texture_path: Path, bounds: dict
) -> trimesh.Trimesh:
    """Project a Nano Banana top-down orthographic image onto the 3D mesh via planar UV mapping."""
    x0, x1 = float(bounds["x0"]), float(bounds["x1"])
    z0, z1 = float(bounds["z0"]), float(bounds["z1"])
    span_x = max(x1 - x0, 1e-5)
    span_z = max(z1 - z0, 1e-5)

    verts = np.asarray(mesh.vertices, dtype=np.float64)
    # In topdown.png: px = (x - x0)/span -> u in [0,1]; pz = (z - z0)/span -> top-to-bottom row
    # In glTF UV: v=0 is bottom of image, v=1 is top of image (PIL row 0 -> v=1)
    u = np.clip((verts[:, 0] - x0) / span_x, 0.001, 0.999)
    v = np.clip(1.0 - (verts[:, 2] - z0) / span_z, 0.001, 0.999)
    uv = np.column_stack([u, v]).astype(np.float32)

    img = Image.open(texture_path).convert("RGB")
    if max(img.size) > 1024:
        img.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
    mat = trimesh.visual.material.PBRMaterial(
        baseColorTexture=img,
        roughnessFactor=0.78,
        metallicFactor=0.05,
    )
    mesh.visual = trimesh.visual.TextureVisuals(uv=uv, material=mat)
    return mesh


def enhance_capture(
    capture_id: str,
    restore: bool = False,
    surface_hint: dict | None = None,
    texture_path: str | None = None,
) -> dict:
    scan_path = SITE / "scans" / capture_id / "scan.glb"
    if not scan_path.is_file():
        raise ValueError("Scan mesh not found.")
    backup_dir = PRIVATE / capture_id
    backup_dir.mkdir(parents=True, exist_ok=True)
    raw_backup = backup_dir / "scan.raw.glb"

    if restore:
        if not raw_backup.is_file():
            raise ValueError("No raw backup exists for this scan.")
        shutil.copy2(raw_backup, scan_path)
        mesh = trimesh.load(scan_path, force="mesh", process=False)
        return {"id": capture_id, "restored": True, "faces": int(len(mesh.faces))}

    if not raw_backup.is_file():
        shutil.copy2(scan_path, raw_backup)

    # Always enhance from the raw backup so repeated runs never over-smooth
    mesh = trimesh.load(raw_backup, force="mesh", process=False)
    before_faces = int(len(mesh.faces))
    raw_vis = backup_dir / "visibility.raw.npz"
    vis_path = backup_dir / "visibility.npz"
    if vis_path.is_file() and not raw_vis.is_file():
        shutil.copy2(vis_path, raw_vis)
    focus_pt = camera_focus_point(raw_vis if raw_vis.is_file() else vis_path)
    improved, level_m, tilt_deg = enhance_mesh(
        mesh, iterations=1, surface_hint=surface_hint, focus_pt=focus_pt
    )

    textured = False
    if texture_path and Path(texture_path).is_file():
        meta_path = backup_dir / "topdown.json"
        if meta_path.is_file():
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            improved = apply_nano_banana_texture(
                improved, Path(texture_path), meta["bounds"]
            )
            textured = True

    improved.export(scan_path)

    # Keep captures.json camera framing (center, span, theta, phi) aligned with the leveled tabletop
    all_scans = library()
    for entry in all_scans:
        if entry["id"] == capture_id:
            low, high = improved.bounds
            center = (low + high) * 0.5
            entry["center"] = [float(v) for v in center]
            entry["span"] = float(max(high - low) * 1.28)
            entry["theta"] = -0.38
            entry["phi"] = 1.02
            entry["faces"] = int(len(improved.faces))
            entry["vertices"] = int(len(improved.vertices))
            break
    json_write(LIBRARY, all_scans)

    # Update visibility.npz transform if present so diff alignment stays accurate
    if vis_path.is_file() and raw_vis.is_file():
        with np.load(raw_vis, allow_pickle=False) as src_vis:
            data = {k: src_vis[k] for k in src_vis.files}
        data["transform"] = level_m @ data["transform"]
        np.savez_compressed(vis_path, **data)

    # Verify final residual tilt
    n_after, _, _ = fit_tabletop_plane(improved)
    residual_tilt = float(np.degrees(np.arccos(np.clip(n_after[1], -1.0, 1.0))))

    return {
        "id": capture_id,
        "enhanced": True,
        "nanoBanana": textured,
        "holeFilled": surface_hint is None
        or surface_hint.get("fill_holes") is not False,
        "originalTiltDeg": round(tilt_deg, 2),
        "residualTiltDeg": round(residual_tilt, 2),
        "beforeFaces": before_faces,
        "afterFaces": int(len(improved.faces)),
        "removedFaces": max(0, before_faces - int(len(improved.faces))),
    }


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Enhance a reconstructed 3D scan mesh."
    )
    parser.add_argument("id")
    parser.add_argument("--restore", action="store_true")
    args = parser.parse_args()

    capture_id = valid_id(args.id)
    entries = {s["id"]: s for s in library()}
    if capture_id not in entries:
        raise ValueError("Scan revision not found in library.")
    surface_hint = None
    texture_path = None
    if not sys.stdin.isatty():
        raw = sys.stdin.read().strip()
        if raw:
            payload = json.loads(raw)
            if isinstance(payload, dict):
                if isinstance(payload.get("surface"), dict):
                    surface_hint = payload["surface"]
                if isinstance(payload.get("texturePath"), str):
                    texture_path = payload["texturePath"]
    result = enhance_capture(
        capture_id,
        restore=args.restore,
        surface_hint=surface_hint,
        texture_path=texture_path,
    )
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
