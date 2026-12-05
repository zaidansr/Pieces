"""Reconstruct a video using the installed COLMAP command-line tools."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from uuid import uuid4

import numpy as np

ROOT = Path(__file__).resolve().parent
_WORK_CANDIDATES = [
    os.environ.get("PIECES_WORK"),
    ROOT.parent.parent / "work",
    Path.home() / "Documents/Codex/2026-12-05/new-chat-4/work",
]
WORK = next(
    (Path(p) for p in _WORK_CANDIDATES if p and Path(p).is_dir()),
    ROOT.parent.parent / "work",
)
SITE = ROOT / "site"
LIBRARY = SITE / "captures.json"
PRIVATE = ROOT / "private"
if (WORK / "mesh-libs").is_dir():
    sys.path.append(str(WORK / "mesh-libs"))


def executable(name):
    choices = [os.environ.get(name.upper() + "_PATH"), shutil.which(name)]
    if name == "colmap":
        choices += [WORK / "colmap-kit/bin/colmap.exe"]
    else:
        choices += [Path("C:/Program Files/Kite/resources/binaries/ffmpeg/ffmpeg.exe")]
    for path in choices:
        if path and Path(path).is_file():
            return str(Path(path).resolve())
    raise RuntimeError(f"Set {name.upper()}_PATH to the {name} executable.")


def run(args, log, notify=None):
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    with (
        log.open("a", encoding="utf-8") as out,
        subprocess.Popen(
            list(map(str, args)),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors="replace",
            creationflags=flags,
        ) as process,
    ):
        for line in process.stdout:
            out.write(line)
            if notify and "===" in line:
                msg = line.split("===")[1].strip()
                if msg:
                    notify(msg)
        if process.wait():
            raise RuntimeError(f"{Path(args[0]).stem} failed. See {log}")


def rotation(q):
    w, x, y, z = q
    return np.array(
        [
            [1 - 2 * y * y - 2 * z * z, 2 * x * y - 2 * z * w, 2 * x * z + 2 * y * w],
            [2 * x * y + 2 * z * w, 1 - 2 * x * x - 2 * z * z, 2 * y * z - 2 * x * w],
            [2 * x * z - 2 * y * w, 2 * y * z + 2 * x * w, 1 - 2 * x * x - 2 * y * y],
        ]
    )


def read_views(folder):
    cams = {}
    for line in (folder / "cameras.txt").read_text().splitlines():
        if line.startswith("#") or not line.strip():
            continue
        key, model, w, h, *params = line.split()
        if model != "PINHOLE":
            raise ValueError("Expected undistorted PINHOLE camera.")
        cams[key] = [int(w), int(h), *map(float, params)]
    views = {}
    with (folder / "images.txt").open() as f:
        for line in f:
            if line.startswith("#") or not line.strip():
                continue
            fields = line.split()
            views[fields[9]] = (
                rotation(list(map(float, fields[1:5]))),
                np.array(fields[5:8], dtype=float),
                cams[fields[8]],
            )
            next(f, None)
    return views


def unit(v):
    return v / np.linalg.norm(v)


def intersection(views, pixels):
    system, target = np.zeros((3, 3)), np.zeros(3)
    for frame, uv in pixels.items():
        r, t, (_, _, fx, fy, cx, cy) = views[frame]
        ray = unit(r.T @ np.array([(uv[0] - cx) / fx, (uv[1] - cy) / fy, 1]))
        a = np.eye(3) - np.outer(ray, ray)
        system += a
        target += a @ (-r.T @ t)
    return np.linalg.solve(system, target)


def coordinates(verts, views, corners=None):
    ref = sorted(views)[int(len(views) * 0.75)]
    r, t, _ = views[ref]
    camera = -r.T @ t
    if corners:
        a, b, c = [intersection(views, marks) for marks in corners]
        x_axis = unit(c - a)
        up = unit(np.cross(c - a, b - a))
        if (camera - a) @ up < 0:
            up *= -1
        axes = np.stack([x_axis, up, np.cross(x_axis, up)])
        origin = (b + c) / 2
        scale = 4.8 / np.linalg.norm(c - a)
        width = abs((b - a) @ axes[2]) * scale
        v = ((verts - origin) @ axes.T) * scale
        keep = (
            (abs(v[:, 0]) < 2.48)
            & (abs(v[:, 2]) < width / 2 + 0.075)
            & (v[:, 1] > -0.19)
            & (v[:, 1] < 1.43)
        )
    else:
        axes = np.stack([r[0], -r[1], -r[2]])
        origin = np.median(verts, axis=0)
        d = (verts - origin) @ axes.T
        lo, hi = np.percentile(d, [1, 99], axis=0)
        scale = 5 / max(float(max(hi - lo)), 1e-6)
        v = d * scale
        keep = ((d >= lo - 0.10 * (hi - lo)) & (d <= hi + 0.10 * (hi - lo))).all(axis=1)
    transform = np.eye(4)
    transform[:3, :3] = axes * scale
    transform[:3, 3] = -axes @ origin * scale
    return v, keep, transform, camera


def read_depth(path):
    with path.open("rb") as f:
        header = bytearray()
        while header.count(b"&") < 3:
            char = f.read(1)
            if not char or len(header) > 64:
                raise ValueError("Invalid COLMAP depth header")
            header.extend(char)
        w, h, channels = map(int, header[:-1].split(b"&"))
        return np.fromfile(f, "<f4").reshape(h, w, channels)[:, :, 0]


def color_surface(mesh, dense, views, transform):
    """Blend visible video samples on the display mesh, then encode linear glTF colors."""
    from PIL import Image
    import trimesh

    inverse = np.linalg.inv(transform)
    world = mesh.vertices @ inverse[:3, :3].T + inverse[:3, 3]
    rgb = mesh.visual.vertex_colors[:, :3].astype(float)
    summed = np.zeros_like(rgb)
    weights = np.zeros(len(world))
    fb_sum = np.zeros_like(rgb)
    fb_w = np.zeros(len(world))
    for name in sorted(views)[:: max(1, len(views) // 56)]:
        depthfile = dense / "stereo/depth_maps" / (name + ".geometric.bin")
        if not depthfile.exists():
            depthfile = dense / "stereo/depth_maps" / (name + ".photometric.bin")
        if not depthfile.exists():
            continue
        depth = read_depth(depthfile)
        r, t, (w, h, fx, fy, cx, cy) = views[name]
        view = world @ r.T + t
        z = np.maximum(view[:, 2], 1e-6)
        u = fx * view[:, 0] / z + cx
        v = fy * view[:, 1] / z + cy
        ids = np.flatnonzero(
            (view[:, 2] > 0) & (u > 2) & (u < w - 3) & (v > 2) & (v < h - 3)
        )
        if not len(ids):
            continue
        observed = depth[
            np.floor(v[ids] * depth.shape[0] / h).astype(int),
            np.floor(u[ids] * depth.shape[1] / w).astype(int),
        ]
        strict = ids[(observed > 0) & (abs(observed - z[ids]) < z[ids] * 0.018)]
        unobstructed = ids[(observed <= 0) | (observed >= z[ids] * 0.975)]
        if not len(strict) and not len(unobstructed):
            continue
        cam = (transform @ np.r_[-r.T @ t, 1])[:3]
        with Image.open(dense / "images" / name) as image:
            arr = np.asarray(image.convert("RGB"))
        if len(strict):
            direction = cam - mesh.vertices[strict]
            direction /= np.maximum(
                np.linalg.norm(direction, axis=1, keepdims=True), 1e-7
            )
            weight = (
                abs((mesh.vertex_normals[strict] * direction).sum(axis=1)) ** 4
                / z[strict] ** 2
            )
            sample = arr[np.rint(v[strict]).astype(int), np.rint(u[strict]).astype(int)]
            weights[strict] += weight
            summed[strict] += weight[:, None] * sample
        if len(unobstructed):
            direction = cam - mesh.vertices[unobstructed]
            direction /= np.maximum(
                np.linalg.norm(direction, axis=1, keepdims=True), 1e-7
            )
            cos_a = np.maximum(
                0.0, (mesh.vertex_normals[unobstructed] * direction).sum(axis=1)
            )
            weight = (cos_a**3) / z[unobstructed] ** 2
            sample = arr[
                np.rint(v[unobstructed]).astype(int),
                np.rint(u[unobstructed]).astype(int),
            ]
            fb_w[unobstructed] += weight
            fb_sum[unobstructed] += weight[:, None] * sample
    mask = weights > 1e-8
    rgb[mask] = summed[mask] / weights[mask, None]
    fb_mask = (~mask) & (fb_w > 1e-8)
    rgb[fb_mask] = fb_sum[fb_mask] / fb_w[fb_mask, None]
    rgb = np.clip(rgb / 255, 0, 1)
    linear = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
    mesh.visual = trimesh.visual.ColorVisuals(
        mesh, vertex_colors=np.round(linear * 255).astype(np.uint8)
    )


def json_write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".tmp-" + uuid4().hex)
    temp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    temp.replace(path)


def library():
    return (
        json.loads(LIBRARY.read_text(encoding="utf-8-sig")) if LIBRARY.exists() else []
    )


def import_video(video, scene, message, notify=print, existing=None, corners=None):
    from PIL import Image
    import trimesh

    started = time.monotonic()
    ident = uuid4().hex
    job = Path(existing) if existing else WORK / "scan-jobs" / ident
    job.mkdir(parents=True, exist_ok=True)
    frames, log = job / "frames", job / "scanner.log"
    colmap = executable("colmap")
    if not existing:
        notify("Extracting overlapping frames")
        frames.mkdir()
        # Limit a long recording to 120 evenly spaced frames across its duration.
        ffmpeg = executable("ffmpeg")
        probe = Path(ffmpeg).with_name("ffprobe" + Path(ffmpeg).suffix)
        probe = str(probe) if probe.exists() else shutil.which("ffprobe")
        fps = 4.0
        if probe:
            dur = subprocess.check_output(
                [
                    probe,
                    "-v",
                    "error",
                    "-show_entries",
                    "format=duration",
                    "-of",
                    "csv=p=0",
                    str(video),
                ],
                text=True,
            )
            fps = min(fps, 80 / max(float(dur), 0.1))
        run(
            [
                ffmpeg,
                "-v",
                "error",
                "-i",
                video,
                "-an",
                "-vf",
                f"fps={fps}",
                "-q:v",
                "2",
                frames / "%04d.jpg",
            ],
            log,
        )
        notify("Matching camera views")
        run(
            [
                colmap,
                "automatic_reconstructor",
                "--workspace_path",
                job,
                "--image_path",
                frames,
                "--quality",
                "medium",
                "--data_type",
                "individual",
                "--single_camera",
                "1",
                "--num_threads",
                "8",
                "--use_gpu",
                "1",
                "--log_target",
                "stderr",
            ],
            log,
            notify,
        )
    models = list((job / "dense").glob("*/meshed-poisson.ply"))
    if not models:
        raise RuntimeError(
            "COLMAP did not produce a surface. Try a slower sideways capture with more overlap."
        )
    dense = max(models, key=lambda p: p.stat().st_size).parent
    hi_mesh = dense / "meshed-poisson-d11-t6.ply"
    if (dense / "fused.ply").is_file() and not hi_mesh.is_file():
        notify("Reconstructing high-coverage surface")
        run(
            [
                colmap,
                "poisson_mesher",
                "--input_path",
                dense / "fused.ply",
                "--output_path",
                hi_mesh,
                "--PoissonMeshing.depth",
                "11",
                "--PoissonMeshing.trim",
                "6",
                "--PoissonMeshing.num_threads",
                "8",
            ],
            log,
        )
    mesh_file = hi_mesh if hi_mesh.is_file() else dense / "meshed-poisson.ply"
    poses = job / "poses"
    poses.mkdir(exist_ok=True)
    run(
        [
            colmap,
            "model_converter",
            "--input_path",
            dense / "sparse",
            "--output_path",
            poses,
            "--output_type",
            "TXT",
        ],
        log,
    )
    views = read_views(poses)
    notify("Preparing the orbitable mesh")
    source = trimesh.load(mesh_file, process=False)
    vertices, keep, transform, camera = coordinates(source.vertices, views, corners)
    source.vertices = vertices
    source.update_faces(keep[np.asarray(source.faces)].all(axis=1))
    source.remove_unreferenced_vertices()
    if not len(source.faces):
        raise RuntimeError("No supported surface remained in the selected area.")
    if len(source.faces) > 260000:
        notify("Optimizing scene for the viewer")
        from scipy.spatial import cKDTree

        cropped, display = job / "cropped.ply", job / "display.ply"
        source.export(cropped)
        run(
            [
                colmap,
                "mesh_simplifier",
                "--input_path",
                cropped,
                "--output_path",
                display,
                "--MeshSimplification.target_face_ratio",
                str(240000 / len(source.faces)),
                "--MeshSimplification.num_threads",
                "6",
            ],
            log,
        )
        reduced = trimesh.load(display, process=False)
        closest = cKDTree(source.vertices).query(reduced.vertices, workers=4)[1]
        reduced.visual = trimesh.visual.ColorVisuals(
            reduced, vertex_colors=source.visual.vertex_colors[closest]
        )
        source = reduced
    asset = SITE / "scans" / ident
    asset.mkdir(parents=True)
    color_surface(source, dense, views, transform)
    private = PRIVATE / ident
    private.mkdir(parents=True)
    source.export(private / "scan.raw.glb")
    try:
        from enhance import enhance_mesh

        source, level_m, _ = enhance_mesh(source, iterations=1)
        transform = level_m @ transform
    except Exception:
        pass
    source.export(asset / "scan.glb")
    # Preserve the poses and depth samples to check visibility during a later diff.
    samples = []
    for name in sorted(views)[:: max(1, len(views) // 20)]:
        depthfile = dense / "stereo/depth_maps" / (name + ".geometric.bin")
        if not depthfile.exists():
            depthfile = dense / "stereo/depth_maps" / (name + ".photometric.bin")
        if not depthfile.exists():
            continue
        r, t, k = views[name]
        d = read_depth(depthfile)
        step = max(1, d.shape[1] // 230)
        samples.append((r, t, k, d.shape[:2], step, d[::step, ::step]))
    np.savez_compressed(
        private / "visibility.npz",
        transform=transform,
        **{
            f"{key}{i}": value
            for i, s in enumerate(samples)
            for key, value in zip(("r", "t", "k", "shape", "step", "d"), s)
        },
    )
    json_write(
        private / "source.json",
        {"video": str(Path(video).resolve()), "job": str(job.resolve())},
    )
    ref = sorted(views)[int(len(views) * 0.64)]
    with Image.open(dense / "images" / ref) as img:
        img.thumbnail((800, 520))
        img.convert("RGB").save(asset / "source.jpg", quality=88)
    low, high = source.bounds
    center = (low + high) / 2
    ray = unit(transform[:3, :3] @ camera + transform[:3, 3] - center)
    all_scans = library()
    prior = [s for s in all_scans if s["scene"] == scene]
    entry = {
        "id": ident,
        "scene": scene,
        "message": message,
        "parent": prior[-1]["id"] if prior else None,
        "date": datetime.now(timezone.utc).isoformat(),
        "revision": len(prior) + 1,
        "views": len(views),
        "frames": len(list(frames.glob("*.jpg"))),
        "faces": len(source.faces),
        "vertices": len(source.vertices),
        "center": center.tolist(),
        "span": float(max(high - low) * 1.36),
        "theta": float(np.arctan2(ray[0], ray[2])),
        "phi": float(np.arccos(np.clip(ray[1], -1, 1))),
        "asset": f"scans/{ident}/scan.glb",
        "preview": f"scans/{ident}/source.jpg",
        "seconds": round(time.monotonic() - started, 1),
    }
    if existing:
        entry.pop("seconds")
    all_scans.append(entry)
    json_write(LIBRARY, all_scans)
    return entry


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("video", type=Path)
    p.add_argument("--scene", default="Hackathon table")
    p.add_argument("--message", default="Initial layout")
    p.add_argument("--existing", type=Path)
    p.add_argument("--corners", type=Path)
    args = p.parse_args()
    marks = json.loads(args.corners.read_text()) if args.corners else None
    print(
        json.dumps(
            import_video(
                args.video,
                args.scene,
                args.message,
                existing=args.existing,
                corners=marks,
            ),
            indent=2,
        )
    )
