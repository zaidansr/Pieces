"""Verify that leveled 3D scans have a flat horizontal tabletop (< 1.5 deg tilt) and render visual QA views."""

import sys
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from enhance import fit_tabletop_plane, level_tabletop_mesh
from scanner import PRIVATE, SITE, library
import trimesh


def render_side_profile(mesh: trimesh.Trimesh, out_path: Path, size: int = 512) -> None:
    """Render an orthographic side elevation (X vs Y) with a red horizontal y=0 reference line."""
    verts = np.asarray(mesh.vertices, dtype=float)
    x0, x1 = np.percentile(verts[:, 0], [1, 99])
    y0, y1 = np.percentile(verts[:, 1], [1, 99])
    span = max(x1 - x0, y1 - y0, 1e-4) * 1.15
    cx, cy = (x0 + x1) * 0.5, (y0 + y1) * 0.5
    px = np.clip(
        ((verts[:, 0] - (cx - span * 0.5)) / span * (size - 1)).astype(np.int32),
        0,
        size - 1,
    )
    py = np.clip(
        (1.0 - (verts[:, 1] - (cy - span * 0.5)) / span) * (size - 1), 0, size - 1
    ).astype(np.int32)
    img = np.full((size, size, 3), 21, dtype=np.uint8)
    if (
        hasattr(mesh.visual, "vertex_colors")
        and mesh.visual.vertex_colors is not None
        and len(mesh.visual.vertex_colors) == len(verts)
    ):
        cols = np.asarray(mesh.visual.vertex_colors[:, :3], dtype=np.uint8)
    else:
        cols = np.full((len(verts), 3), 220, dtype=np.uint8)
    order = np.argsort(verts[:, 2])
    img[py[order], px[order]] = cols[order]
    # Draw horizontal reference line at y = 0
    y_zero_row = int(
        np.clip((1.0 - (0.0 - (cy - span * 0.5)) / span) * (size - 1), 0, size - 1)
    )
    img[max(0, y_zero_row - 1) : min(size, y_zero_row + 1), :] = [80, 220, 120]
    out_path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(img).save(out_path)


class LevelingTests(unittest.TestCase):
    def test_synthetic_slanted_table_is_leveled_flat(self):
        # Create a tilted table (38 degrees around X, 15 around Z) with a box on top
        table = trimesh.creation.box(extents=[4.0, 0.04, 2.2])
        box = trimesh.creation.box(extents=[0.7, 0.5, 0.5])
        box.apply_translation([0.5, 0.27, 0.1])
        combined = trimesh.util.concatenate([table, box])
        rx = trimesh.transformations.rotation_matrix(np.radians(38), [1, 0, 0])
        rz = trimesh.transformations.rotation_matrix(np.radians(15), [0, 0, 1])
        combined.apply_transform(rx @ rz)

        leveled, _, orig_tilt = level_tabletop_mesh(combined)
        self.assertGreater(orig_tilt, 35.0)
        n_after, _, _ = fit_tabletop_plane(leveled)
        residual_tilt = float(np.degrees(np.arccos(np.clip(n_after[1], -1.0, 1.0))))
        self.assertLess(residual_tilt, 1.0)

    def test_saved_scans_are_flat_and_not_slanted(self):
        scans = library()
        self.assertGreater(
            len(scans), 0, "Expected at least one saved scan in captures.json"
        )
        for entry in scans:
            scan_path = SITE / entry["asset"]
            self.assertTrue(scan_path.is_file(), f"Missing {scan_path}")
            mesh = trimesh.load(scan_path, force="mesh", process=False)
            n, _, _ = fit_tabletop_plane(mesh)
            tilt = float(np.degrees(np.arccos(np.clip(n[1], -1.0, 1.0))))
            render_side_profile(mesh, PRIVATE / entry["id"] / "side_profile.png")
            self.assertLess(
                tilt,
                1.5,
                f"Scan {entry['id']} ({entry['message']}) is still slanted by {tilt:.2f} deg",
            )


if __name__ == "__main__":
    unittest.main()
