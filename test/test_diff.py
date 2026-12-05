import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import numpy as np
from compare import alignment, apply, evidence, compare
import tempfile
import json
from unittest.mock import patch
import trimesh


class ChangeEvidence(unittest.TestCase):
    def test_scale_and_independent_landmark(self):
        p = np.array([[0, 0, 0], [1, 0, 0], [0, 0, 1], [1, 0, 1.0]])
        q = p * 2 + [2, 5, 1]
        np.testing.assert_allclose(apply(q, alignment(p, q, 2)), p, atol=1e-12)
        q[3] += 1
        with self.assertRaisesRegex(ValueError, "disagree"):
            alignment(p, q, 2)

    def test_degenerate_landmarks(self):
        p = np.zeros((4, 3))
        with self.assertRaisesRegex(ValueError, "straight line"):
            alignment(p, p, 1)

    def test_observed_free_space_vs_hidden(self):
        samples = {"transform": np.eye(4)}
        for i in range(2):
            for key, v in dict(
                r=np.eye(3),
                t=np.zeros(3),
                k=[9, 9, 2, 2, 4, 4],
                shape=[9, 9],
                step=1,
                d=np.full((9, 9), 3.0),
            ).items():
                samples[key + str(i)] = np.array(v)
        hit, free = evidence(
            np.array([[0, 0, 3], [0, 0, 2], [0, 0, 4], [40, 0, 3], [0, 0, -1]]), samples
        )
        np.testing.assert_equal(hit, [2, 0, 0, 0, 0])
        np.testing.assert_equal(free, [0, 2, 0, 0, 0])

    def test_moved_patch_exports_red_and_green_overlays(self):
        before, after = "a" * 32, "b" * 32
        landmarks = [[0, 0, 0], [2, 0, 0], [0, 1, 0], [1, 0.5, 0]]
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            commits = []
            for rev, (key, x) in enumerate([(before, -0.8), (after, 0.8)], 1):
                dest = base / "scans" / key
                dest.mkdir(parents=True)
                mesh = trimesh.Trimesh(
                    vertices=[[x - 0.12, -0.12, 2], [x + 0.12, -0.12, 2], [x, 0.12, 2]],
                    faces=[[0, 1, 2]],
                    process=False,
                )
                mesh.export(dest / "scan.glb")
                samples = {"transform": np.eye(4)}
                for i in range(2):
                    d = np.full((51, 51), 5.0)
                    shift = i * 0.1
                    center = round(25 + 20 * (x + shift) / 2)
                    d[21:30, center - 3 : center + 4] = 2
                    for k, v in dict(
                        r=np.eye(3),
                        t=[shift, 0, 0],
                        k=[51, 51, 20, 20, 25, 25],
                        shape=[51, 51],
                        step=1,
                        d=d,
                    ).items():
                        samples[k + str(i)] = np.array(v)
                private = base / "private" / key
                private.mkdir(parents=True)
                np.savez(private / "visibility.npz", **samples)
                commits.append(dict(id=key, scene="Fixture", revision=rev))
            with (
                patch("compare.SITE", base),
                patch("compare.PRIVATE", base / "private"),
                patch("compare.library", return_value=commits),
            ):
                result = compare(
                    dict(
                        before=before,
                        after=after,
                        beforePoints=landmarks,
                        afterPoints=landmarks,
                    )
                )
            for k in ("added", "removed"):
                out = trimesh.load(base / result[k], force="mesh", process=False)
                self.assertEqual(len(out.faces), 1)
            self.assertEqual(
                json.loads(
                    (
                        base / "comparisons" / (before + "-" + after) / "index.json"
                    ).read_text()
                ),
                result,
            )


if __name__ == "__main__":
    unittest.main()
