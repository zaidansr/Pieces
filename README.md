# Pieces

Pieces is version history for physical spaces. Record a tabletop, room, or object, reconstruct it as an interactive 3D scan, and compare what moved between captures.

![Pieces desktop inspector showing a tabletop scan and revision history](Preview.png)

## Try the demo

The browser viewer includes two captured **Tabletop** revisions with an aligned change overlay. It runs locally without a Gemini key, COLMAP, or a Node build. From the repository root, start a static server with Python and open `http://127.0.0.1:8080`.

```powershell
python -m http.server 8080 --bind 127.0.0.1 --directory site
```

1. Open **Tabletop** to orbit a reconstructed scene. Open **Capture evidence** to see a source frame from the recording.
2. Select **Before**, **After**, or **Changes**. Toggle **Added** and **Removed** to inspect the two change layers independently.
3. Use **Present** for a larger viewport and press <kbd>Esc</kbd> to leave it.

## Run the Windows desktop app

Install Node.js 24 and pnpm, then run these commands from the repository root.

```powershell
pnpm install --frozen-lockfile
pnpm run build
pnpm start
```

Use the desktop app to import new scans, align revisions, and save edits to the layout. To reconstruct your own clips, also install Python 3.11–3.13, FFmpeg and FFprobe, and a CUDA-enabled build of COLMAP. The project was developed with COLMAP 4.2.1 on Windows.

```powershell
python -m pip install -r requirements.txt
```

| Environment variable | When to set it                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| `PIECES_PYTHON`      | Choose the Python executable if `python` points to a different installation.                      |
| `COLMAP_PATH`        | Set the full path to `colmap.exe` if COLMAP is missing from `PATH`.                               |
| `FFMPEG_PATH`        | Set the full path to `ffmpeg.exe` if FFmpeg is missing from `PATH`. Keep `ffprobe.exe` beside it. |
| `GEMINI_API_KEY`     | Enable optional Gemini features without entering the key in the desktop dialog.                   |

## Capture and compare

1. Record a slow arc around the scene, keeping the subject still and showing it from several angles. Keep stationary landmarks visible in both clips.
2. Choose **New scan**, select an MP4 or MOV, and add a scene name and commit message. Use the same scene name for subsequent revisions.
3. Open the new revision and choose **Align revisions**. Pick four stationary landmarks on the older mesh, then pick the same four on the newer mesh in the same order. Three landmarks establish the alignment and the fourth checks the fit.
4. Review the **Changes** layers alongside the source images. Sparse coverage and reflective surfaces can leave gaps. Pieces requires evidence from multiple views before marking a change.

The desktop app can separate geometry into movable parts, enhance tabletop scans, and save layout edits. Reconstruction runs locally. Optional Gemini capture notes send an imported clip of up to 14 MiB to Google. Optional AI part detection and texture enhancement send still images. Keys entered in the app last for the current session.

## Repository map

| Path                                                                                                           | Contents                                                                               |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| [`main/`](main)                                                                                                | Electron main process, preload bridge, and optional Gemini integration                 |
| [`renderer/`](renderer)                                                                                        | TypeScript source for the Three.js viewer                                              |
| [`site/`](site)                                                                                                | Static viewer, built JavaScript, sample meshes, source frames, and comparison overlays |
| [`scanner.py`](scanner.py), [`compare.py`](compare.py), [`enhance.py`](enhance.py), [`segment.py`](segment.py) | Python tools for reconstruction, comparison, mesh enhancement, and part separation     |
| [`test/`](test)                                                                                                | Gemini request fixtures and geometry tests                                             |

Generated meshes and preview frames live under `site/`. Review new captures there before committing or deploying them. The original videos, reconstruction intermediates, and local notes should stay outside the published viewer. The repository ignores `private/` and local environment files.

## Run the tests

```powershell
pnpm run build
node --test test/gemini.cjs
python test/test_diff.py
python test/test_level.py
```

The leveling test checks the bundled scans and writes side-view diagnostic images under `private/`.
