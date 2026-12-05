"""Separate a reconstructed 3D scan into movable parts and a fixed base surface."""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
from pathlib import Path

import numpy as np
from PIL import Image

from scanner import PRIVATE, SITE, json_write, library
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree
import trimesh

BASE_KEYWORDS = (
    "table",
    "tabletop",
    "desk",
    "surface",
    "floor",
    "ground",
    "counter",
    "countertop",
    "bench",
    "background",
    "wall",
    "room",
)


def valid_id(capture_id: str) -> str:
    if not isinstance(capture_id, str) or not re.fullmatch(r"[a-f0-9]{32}", capture_id):
        raise ValueError("Select a saved scan revision.")
    return capture_id


def load_mesh(capture_id: str) -> trimesh.Trimesh:
    path = SITE / "scans" / capture_id / "scan.glb"
    if not path.is_file():
        raise ValueError("Scan mesh file not found.")
    mesh = trimesh.load(path, force="mesh", process=False)
    if not isinstance(mesh, trimesh.Trimesh) or len(mesh.faces) == 0:
        raise ValueError("Scan mesh has no triangles.")
    return mesh


def estimate_support_plane(mesh: trimesh.Trimesh) -> float:
    """Find the dominant horizontal support surface (tabletop or floor) height Y."""
    verts = np.asarray(mesh.vertices, dtype=float)
    normals = np.asarray(mesh.face_normals, dtype=float)
    centroids = np.asarray(mesh.triangles_center, dtype=float)
    areas = np.asarray(mesh.area_faces, dtype=float)

    # Prefer faces pointing mostly upward (|ny| > 0.75)
    flat = np.abs(normals[:, 1]) > 0.75
    if np.count_nonzero(flat) > max(50, int(len(centroids) * 0.05)):
        ys = centroids[flat, 1]
        weights = areas[flat]
    else:
        ys = verts[:, 1]
        weights = None

    lo, hi = np.percentile(ys, [2, 95])
    if hi - lo < 1e-5:
        return float(np.median(ys))

    # Histogram over the lower 70% of height range to lock onto the table/floor, not tall ceilings
    upper_search = lo + 0.70 * (hi - lo)
    bins = 64
    hist, edges = np.histogram(ys, bins=bins, range=(lo, upper_search), weights=weights)
    peak = int(np.argmax(hist))
    band_lo = edges[max(0, peak - 1)]
    band_hi = edges[min(bins, peak + 2)]
    in_band = (ys >= band_lo) & (ys <= band_hi)
    if np.any(in_band):
        return float(np.median(ys[in_band]))
    return float((edges[peak] + edges[peak + 1]) * 0.5)


def render_topdown(capture_id: str, size: int = 768) -> dict:
    """Render a colored orthographic top-down view of the scan with exact world bounds."""
    mesh = load_mesh(capture_id)
    plane_y = estimate_support_plane(mesh)

    verts = np.asarray(mesh.vertices, dtype=float)
    xs, ys, zs = verts[:, 0], verts[:, 1], verts[:, 2]

    # Use 1st-99th percentile with small padding so outliers don't shrink the scene
    x0, x1 = np.percentile(xs, [0.5, 99.5])
    z0, z1 = np.percentile(zs, [0.5, 99.5])
    pad_x = max((x1 - x0) * 0.04, 1e-4)
    pad_z = max((z1 - z0) * 0.04, 1e-4)
    x0, x1 = float(x0 - pad_x), float(x1 + pad_x)
    z0, z1 = float(z0 - pad_z), float(z1 + pad_z)

    # Keep square aspect ratio so objects aren't stretched
    span = max(x1 - x0, z1 - z0, 1e-4)
    cx, cz = (x0 + x1) * 0.5, (z0 + z1) * 0.5
    x0, x1 = cx - span * 0.5, cx + span * 0.5
    z0, z1 = cz - span * 0.5, cz + span * 0.5

    # Vertex colors (fallback to light gray)
    if (
        hasattr(mesh.visual, "vertex_colors")
        and mesh.visual.vertex_colors is not None
        and len(mesh.visual.vertex_colors) == len(verts)
    ):
        rgb = np.asarray(mesh.visual.vertex_colors[:, :3], dtype=np.uint8)
    else:
        rgb = np.full((len(verts), 3), 185, dtype=np.uint8)

    # Also sample face centroids to make the top-down render dense
    centroids = np.asarray(mesh.triangles_center, dtype=float)
    face_rgb = rgb[mesh.faces[:, 0]]
    pts = np.vstack([verts, centroids])
    cols = np.vstack([rgb, face_rgb])

    px = np.clip(((pts[:, 0] - x0) / span * (size - 1)).astype(np.int32), 0, size - 1)
    pz = np.clip(((pts[:, 2] - z0) / span * (size - 1)).astype(np.int32), 0, size - 1)
    py = pts[:, 1]

    # Sort ascending by Y so highest surfaces overwrite lower ones (top-down z-buffer)
    order = np.argsort(py)
    px, pz, cols = px[order], pz[order], cols[order]

    img = np.full((size, size, 3), 21, dtype=np.uint8)
    filled = np.zeros((size, size), dtype=bool)
    img[pz, px] = cols
    filled[pz, px] = True

    # 1-pixel hole fill from neighbors for cleaner visual recognition
    for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
        shifted_fill = np.roll(np.roll(filled, dy, axis=0), dx, axis=1)
        mask = (~filled) & shifted_fill
        if np.any(mask):
            shifted_img = np.roll(np.roll(img, dy, axis=0), dx, axis=1)
            img[mask] = shifted_img[mask]
            filled[mask] = True

    out_dir = PRIVATE / capture_id
    out_dir.mkdir(parents=True, exist_ok=True)
    img_path = out_dir / "topdown.png"
    Image.fromarray(img).save(img_path)

    meta = {
        "image": str(img_path),
        "size": size,
        "bounds": {"x0": x0, "x1": x1, "z0": z0, "z1": z1},
        "planeY": plane_y,
    }
    json_write(out_dir / "topdown.json", meta)
    return meta


def is_base_label(label: str) -> bool:
    low = label.strip().lower()
    if not low:
        return True
    words = set(re.findall(r"[a-z]+", low))
    return bool(words) and words.issubset(set(BASE_KEYWORDS))


def sanitize_label(label: str, fallback: str) -> str:
    clean = re.sub(r"\s+", " ", str(label or "")).strip()[:60]
    return clean or fallback


def cluster_faces(
    centroids_xz: np.ndarray, radius: float, min_faces: int, max_parts: int = 10
) -> list[np.ndarray]:
    """Cluster 2D (x, z) face centroids via O(N) 2D grid-cell connected components."""
    n = len(centroids_xz)
    if n < min_faces:
        return []
    cell_size = max(radius * 0.65, 1e-4)
    grid_ij = np.floor(centroids_xz / cell_size).astype(np.int64)
    uniq_cells, inv = np.unique(grid_ij, axis=0, return_inverse=True)
    m = len(uniq_cells)
    if m == 0:
        return []

    cell_to_id = {(int(c[0]), int(c[1])): i for i, c in enumerate(uniq_cells)}
    rows: list[int] = []
    cols: list[int] = []
    for i, c in enumerate(uniq_cells):
        ci, cj = int(c[0]), int(c[1])
        for di, dj in ((1, 0), (0, 1), (1, 1), (1, -1)):
            nbr = cell_to_id.get((ci + di, cj + dj))
            if nbr is not None:
                rows.extend((i, nbr))
                cols.extend((nbr, i))

    if rows:
        graph = csr_matrix(
            (np.ones(len(rows), dtype=np.int8), (rows, cols)), shape=(m, m)
        )
        n_comp, cell_labels = connected_components(graph, directed=False)
    else:
        n_comp, cell_labels = m, np.arange(m, dtype=np.int32)

    face_labels = cell_labels[inv]
    groups: list[tuple[int, np.ndarray]] = []
    for cid in range(n_comp):
        idx = np.flatnonzero(face_labels == cid)
        if len(idx) >= min_faces:
            groups.append((len(idx), idx))
    groups.sort(key=lambda item: item[0], reverse=True)
    kept = [idx for _, idx in groups[:max_parts]]
    kept.sort(key=lambda idx: float(np.mean(centroids_xz[idx, 0])))
    return kept


def export_submesh(
    mesh: trimesh.Trimesh, face_mask: np.ndarray, shift: np.ndarray, destination: Path
) -> int:
    sub = mesh.copy()
    sub.update_faces(face_mask)
    sub.remove_unreferenced_vertices()
    if len(sub.faces) == 0:
        return 0
    if np.any(shift != 0):
        sub.apply_translation(shift)
    sub.export(destination)
    return int(len(sub.faces))


def split_mesh(
    capture_id: str, boxes: list[dict], source: str, surface: dict | None = None
) -> dict:
    """Split scan.glb into movable part GLBs + fixed base GLB and write manifest.json."""
    mesh = load_mesh(capture_id)
    meta_path = PRIVATE / capture_id / "topdown.json"
    if meta_path.is_file():
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        plane_y = float(meta["planeY"])
        bounds = meta["bounds"]
    else:
        meta = render_topdown(capture_id)
        plane_y = float(meta["planeY"])
        bounds = meta["bounds"]

    x0, x1 = float(bounds["x0"]), float(bounds["x1"])
    z0, z1 = float(bounds["z0"]), float(bounds["z1"])
    span_xz = max(x1 - x0, z1 - z0, 1e-4)

    centroids = np.asarray(mesh.triangles_center, dtype=float)
    verts = np.asarray(mesh.vertices, dtype=float)
    y_lo, y_hi = np.percentile(verts[:, 1], [5, 98])
    y_span = max(float(y_hi - y_lo), 0.1)

    # Vertices clearly above the support plane belong to movable objects
    above_margin = max(0.032 * y_span, 0.035)
    above_mask = centroids[:, 1] > (plane_y + above_margin)
    min_part_faces = max(160, int(len(mesh.faces) * 0.003))

    face_part = np.full(len(mesh.faces), -1, dtype=np.int32)
    part_labels: list[str] = []
    part_meta: list[dict] = []
    used_source = "geometry"

    # Try Gemini 2D boxes projected onto the top-down (x, z) grid
    parsed_boxes: list[tuple[float, str, float, float, float, float, dict]] = []
    for item in boxes or []:
        if not isinstance(item, dict):
            continue
        label = sanitize_label(item.get("label", ""), "")
        box = item.get("box_2d")
        if (
            not label
            or is_base_label(label)
            or not isinstance(box, list)
            or len(box) != 4
        ):
            continue
        try:
            ymin, xmin, ymax, xmax = [float(v) for v in box]
        except (TypeError, ValueError):
            continue
        if not all(math.isfinite(v) for v in (ymin, xmin, ymax, xmax)):
            continue
        ymin, ymax = sorted((max(0.0, min(1000.0, ymin)), max(0.0, min(1000.0, ymax))))
        xmin, xmax = sorted((max(0.0, min(1000.0, xmin)), max(0.0, min(1000.0, xmax))))
        if (ymax - ymin) < 12 or (xmax - xmin) < 12:
            continue
        # Ignore boxes covering almost the entire scene (>75% area)
        area = ((ymax - ymin) / 1000.0) * ((xmax - xmin) / 1000.0)
        if area > 0.75:
            continue
        bx0 = x0 + (xmin / 1000.0) * (x1 - x0)
        bx1 = x0 + (xmax / 1000.0) * (x1 - x0)
        bz0 = z0 + (ymin / 1000.0) * (z1 - z0)
        bz1 = z0 + (ymax / 1000.0) * (z1 - z0)
        pmeta = {
            "category": str(item.get("category") or "object"),
            "roughness": float(item["roughness"])
            if isinstance(item.get("roughness"), (int, float))
            else 0.72,
            "metalness": float(item["metalness"])
            if isinstance(item.get("metalness"), (int, float))
            else 0.08,
            "smooth_level": str(item.get("smooth_level") or "medium"),
        }
        parsed_boxes.append((area, label, bx0, bx1, bz0, bz1, pmeta))

    if parsed_boxes:
        # Assign smallest-area boxes first so smaller items aren't swallowed by larger boxes
        parsed_boxes.sort(key=lambda item: item[0])
        for _, label, bx0, bx1, bz0, bz1, pmeta in parsed_boxes:
            in_box = (
                above_mask
                & (face_part < 0)
                & (centroids[:, 0] >= bx0)
                & (centroids[:, 0] <= bx1)
                & (centroids[:, 2] >= bz0)
                & (centroids[:, 2] <= bz1)
            )
            if int(np.count_nonzero(in_box)) >= min_part_faces:
                part_idx = len(part_labels)
                face_part[in_box] = part_idx
                part_labels.append(label)
                part_meta.append(pmeta)
        if part_labels:
            used_source = source if source == "gemini" else "gemini"

    # Geometric clustering fallback if no AI boxes produced usable parts:
    # 1) Find distinct raised object cores well above tabletop noise
    # 2) Grow each core down to above_margin within a tight horizontal radius
    if not part_labels:
        seed_margin = max(0.11 * y_span, 0.09)
        seed_mask = centroids[:, 1] > (plane_y + seed_margin)
        seed_ids = np.flatnonzero(seed_mask)
        radius = max(0.020 * span_xz, 0.045)
        min_seed = max(120, int(min_part_faces * 0.5))
        clusters = cluster_faces(
            centroids[seed_ids][:, [0, 2]],
            radius=radius,
            min_faces=min_seed,
            max_parts=10,
        )
        if len(clusters) <= 1 and len(seed_ids) > min_seed * 4:
            tighter = cluster_faces(
                centroids[seed_ids][:, [0, 2]],
                radius=radius * 0.55,
                min_faces=min_seed,
                max_parts=10,
            )
            if len(tighter) > len(clusters):
                clusters = tighter
        if clusters:
            seed_pts = np.vstack([centroids[seed_ids[c]][:, [0, 2]] for c in clusters])
            seed_labels = np.concatenate(
                [np.full(len(c), idx, dtype=np.int32) for idx, c in enumerate(clusters)]
            )
            above_ids = np.flatnonzero(above_mask)
            tree = cKDTree(seed_pts)
            dists, nearest = tree.query(
                centroids[above_ids][:, [0, 2]], distance_upper_bound=radius * 1.6
            )
            valid = np.isfinite(dists)
            for idx in range(len(clusters)):
                member = above_ids[
                    valid
                    & (seed_labels[np.minimum(nearest, len(seed_labels) - 1)] == idx)
                ]
                if len(member) >= min_part_faces:
                    part_idx = len(part_labels)
                    face_part[member] = part_idx
                    part_labels.append(f"Object {part_idx + 1}")
                    part_meta.append(
                        {
                            "category": "object",
                            "roughness": 0.74,
                            "metalness": 0.06,
                            "smooth_level": "medium",
                        }
                    )
        used_source = "geometry"

    # Deduplicate identical labels (e.g., "Laptop" -> "Laptop 1", "Laptop 2")
    counts: dict[str, int] = {}
    for lbl in part_labels:
        counts[lbl] = counts.get(lbl, 0) + 1
    seen: dict[str, int] = {}
    final_labels: list[str] = []
    for lbl in part_labels:
        if counts[lbl] > 1:
            seen[lbl] = seen.get(lbl, 0) + 1
            final_labels.append(f"{lbl} {seen[lbl]}")
        else:
            final_labels.append(lbl)

    parts_dir = SITE / "scans" / capture_id / "parts"
    parts_dir.mkdir(parents=True, exist_ok=True)
    for stale in parts_dir.glob("*.glb"):
        stale.unlink(missing_ok=True)

    exported_parts: list[dict] = []
    assigned_mask = np.zeros(len(mesh.faces), dtype=bool)
    for idx, label in enumerate(final_labels):
        mask = face_part == idx
        if not np.any(mask):
            continue
        sub_verts = verts[np.unique(mesh.faces[mask])]
        lo = sub_verts.min(axis=0)
        hi = sub_verts.max(axis=0)
        cx = float((lo[0] + hi[0]) * 0.5)
        cz = float((lo[2] + hi[2]) * 0.5)
        origin = np.array([cx, plane_y, cz], dtype=float)
        part_id = f"part-{len(exported_parts) + 1}"
        dest = parts_dir / f"{part_id}.glb"
        face_count = export_submesh(mesh, mask, -origin, dest)
        if face_count == 0:
            continue
        assigned_mask |= mask
        pm = (
            part_meta[idx]
            if idx < len(part_meta)
            else {"roughness": 0.74, "metalness": 0.06}
        )
        exported_parts.append(
            {
                "id": part_id,
                "label": label,
                "asset": dest.relative_to(SITE).as_posix(),
                "origin": [round(float(v), 5) for v in origin],
                "size": [round(float(v), 5) for v in (hi - lo)],
                "position": [0.0, 0.0, 0.0],
                "rotationY": 0.0,
                "faces": face_count,
                "material": {
                    "roughness": round(float(pm.get("roughness", 0.74)), 3),
                    "metalness": round(float(pm.get("metalness", 0.06)), 3),
                },
            }
        )

    base_mask = ~assigned_mask
    base_dest = parts_dir / "base.glb"
    base_faces = export_submesh(mesh, base_mask, np.zeros(3), base_dest)
    base_rough = (
        float(surface["roughness"])
        if isinstance(surface, dict)
        and isinstance(surface.get("roughness"), (int, float))
        else 0.85
    )

    manifest = {
        "version": 1,
        "source": used_source,
        "base": base_dest.relative_to(SITE).as_posix() if base_faces > 0 else "",
        "baseMaterial": {"roughness": round(base_rough, 3), "metalness": 0.02},
        "planeY": round(float(plane_y), 5),
        "parts": exported_parts,
    }
    json_write(parts_dir / "manifest.json", manifest)
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Separate a 3D scan into draggable parts."
    )
    sub = parser.add_subparsers(dest="cmd", required=True)
    p_render = sub.add_parser("render")
    p_render.add_argument("id")
    p_split = sub.add_parser("split")
    p_split.add_argument("id")
    args = parser.parse_args()

    capture_id = valid_id(args.id)
    entries = {s["id"]: s for s in library()}
    if capture_id not in entries:
        raise ValueError("Scan revision not found in library.")

    if args.cmd == "render":
        result = render_topdown(capture_id)
    else:
        raw = sys.stdin.read().strip()
        payload = json.loads(raw) if raw else {}
        boxes = payload.get("boxes", [])
        source = str(payload.get("source", "geometry"))
        surface = (
            payload.get("surface") if isinstance(payload.get("surface"), dict) else None
        )
        result = split_mesh(capture_id, boxes, source, surface)
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
