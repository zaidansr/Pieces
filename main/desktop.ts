import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  protocol,
  net,
  session,
} from "electron";
import { readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  analyzeSceneWithAI,
  enhanceTextureWithNanoBanana,
  summarizeVideo,
} from "./gemini";

const root = path.resolve(__dirname, ".."),
  site = path.join(root, "site");
const home = "pieces://app/index.html";
protocol.registerSchemesAsPrivileged([
  {
    scheme: "pieces",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);
let win: BrowserWindow | null = null;
let fileToken: { token: string; file: string } | null = null;
let job = { state: "idle", message: "" };
let comparing = false;
let segmenting = false;
let geminiKey = process.env.GEMINI_API_KEY?.trim();

function notePath(captureId: string) {
  return path.join(root, "private", id(captureId), "gemini-note.json");
}

function text(value: unknown, maximum: number) {
  if (typeof value !== "string" || !value.trim() || value.length > maximum)
    throw new Error("Enter a shorter nonempty name or message.");
  return value.trim();
}
function id(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{32}$/.test(value))
    throw new Error("Select a saved revision.");
  return value;
}
async function fromSite(url: URL) {
  if (url.hostname !== "app") throw new Error("Unknown application host");
  const part = decodeURIComponent(url.pathname).slice(1);
  if (part.includes("\\") || part.includes(":"))
    throw new Error("Invalid path");
  const base = await realpath(site),
    file = await realpath(path.resolve(base, part || "index.html"));
  const relative = path.relative(base, file);
  if (relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error("Outside site");
  return file;
}
function worker(
  script: string,
  args: string[],
  input?: unknown,
  onLine?: (line: string) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, PYTHONIOENCODING: "utf-8" };
    Reflect.deleteProperty(env, "GEMINI_API_KEY");
    Reflect.deleteProperty(env, "GOOGLE_API_KEY");
    const child = spawn(
      process.env.PIECES_PYTHON || "python",
      ["-u", path.join(root, script), ...args],
      { cwd: root, env, windowsHide: true, shell: false },
    );
    let output = "",
      pending = "",
      errors = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (s: string) => {
      output = (output + s).slice(-65536);
      const lines = (pending + s).split(/\r?\n/);
      pending = lines.pop()!.slice(-1024);
      for (const line of lines)
        if (line.trim()) onLine?.(line.trim().slice(0, 180));
    });
    child.stderr.on("data", (s: string) => {
      errors = (errors + s).slice(-2048);
    });
    child.on("error", () =>
      reject(
        new Error(
          "Could not launch Python. Set PIECES_PYTHON to the Python executable.",
        ),
      ),
    );
    child.on("close", (code) =>
      code === 0
        ? resolve(output)
        : reject(
            new Error(
              errors.trim().split(/\r?\n/).at(-1) ||
                "The reconstruction worker failed.",
            ),
          ),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input === undefined ? "" : JSON.stringify(input));
  });
}
function register(name: string, fn: (arg: any) => unknown) {
  ipcMain.handle("pieces:" + name, (event, arg) => {
    if (
      !win ||
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      event.senderFrame.url.split("?")[0].split("#")[0] !== home
    )
      throw new Error("Untrusted window");
    return fn(arg);
  });
}
async function enhanceAndSegment(
  captureId: string,
  useAi: boolean,
  key?: string,
  onStage?: (msg: string) => void,
  useNanoBanana = false,
) {
  onStage?.("Rendering top-down view for AI analysis…");
  const renderOut = JSON.parse(
    await worker("segment.py", ["render", captureId]),
  ) as { image: string };
  let boxes: unknown[] = [];
  let surface: unknown = undefined;
  let texturePath = "";
  let source = "geometry";
  let warning = "";
  const sourceImg = path.join(site, "scans", captureId, "source.jpg");
  let hasSource = false;
  try {
    await stat(sourceImg);
    hasSource = true;
  } catch {
    /* optional */
  }
  if (useAi && key) {
    onStage?.("Analyzing 3D scene & parts with Gemini AI…");
    try {
      const analysis = await analyzeSceneWithAI(
        renderOut.image,
        hasSource ? sourceImg : undefined,
        fetch,
        key,
      );
      boxes = analysis.objects;
      surface = analysis.surface;
      source = boxes.length ? "gemini" : "geometry";
      if (!boxes.length)
        warning =
          "Gemini returned no object boxes; used 3D clustering instead.";
    } catch (err) {
      const detail =
        err instanceof Error && /^Gemini returned HTTP \d+\./.test(err.message)
          ? err.message
          : "Gemini unavailable.";
      warning = detail + " Used 3D clustering instead.";
    }
  }
  if (useNanoBanana && key) {
    onStage?.("Generating high-res texture with Nano Banana…");
    try {
      const tex = await enhanceTextureWithNanoBanana(
        renderOut.image,
        hasSource ? sourceImg : undefined,
        fetch,
        key,
      );
      const ext =
        tex.mimeType.includes("jpeg") || tex.mimeType.includes("jpg")
          ? ".jpg"
          : ".png";
      const outPath = path.join(
        root,
        "private",
        captureId,
        "topdown_nano_banana" + ext,
      );
      await writeFile(outPath, tex.data);
      texturePath = outPath;
    } catch (err) {
      const detail =
        err instanceof Error &&
        /^Nano Banana returned HTTP \d+\./.test(err.message)
          ? err.message
          : "Nano Banana texture unavailable.";
      warning = warning ? warning + " " + detail : detail;
    }
  }
  onStage?.("Enhancing 3D mesh & projecting texture…");
  const enhanceInput: Record<string, unknown> = {};
  if (surface) enhanceInput.surface = surface;
  if (texturePath) enhanceInput.texturePath = texturePath;
  const enhanced = JSON.parse(
    await worker(
      "enhance.py",
      [captureId],
      Object.keys(enhanceInput).length ? enhanceInput : undefined,
    ),
  );
  onStage?.("Separating 3D scan into movable parts…");
  if (!texturePath) await worker("segment.py", ["render", captureId]);
  const manifest = JSON.parse(
    await worker("segment.py", ["split", captureId], {
      boxes,
      source,
      surface,
    }),
  );
  return { manifest, enhanced, warning };
}
async function boot() {
  await protocol.handle("pieces", async (request) => {
    if (request.method !== "GET") return new Response(null, { status: 405 });
    try {
      const file = await fromSite(new URL(request.url));
      const response = await net.fetch(pathToFileURL(file).href);
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store");
      return new Response(response.body, { status: response.status, headers });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
  register("status", () => job);
  register("gemini-ready", () => Boolean(geminiKey));
  register("gemini-note", async (arg) => {
    try {
      return JSON.parse(await readFile(notePath(arg?.id), "utf8")) as {
        text: string;
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  });
  register("choose", async () => {
    const choice = await dialog.showOpenDialog(win!, {
      title: "Import a scan video",
      properties: ["openFile"],
      filters: [{ name: "Phone video", extensions: ["mp4", "mov"] }],
    });
    if (choice.canceled || !choice.filePaths[0]) return null;
    const file = choice.filePaths[0];
    if (![".mov", ".mp4"].includes(path.extname(file).toLowerCase()))
      throw new Error("Select an MP4 or MOV.");
    fileToken = { file, token: randomUUID() };
    return { token: fileToken.token, name: path.basename(file) };
  });
  register("scan", async (arg) => {
    if (job.state === "running") throw new Error("A scan is already running.");
    const scene = text(arg?.scene, 100),
      message = text(arg?.message, 160);
    if (!fileToken || arg?.token !== fileToken.token)
      throw new Error("Choose the video again.");
    const file = fileToken.file;
    const analyze = arg?.gemini === true;
    const key = analyze && (arg?.apiKey ? text(arg.apiKey, 512) : geminiKey);
    if (analyze && !key) throw new Error("Enter your Gemini API key.");
    if (analyze) {
      if ((await stat(file)).size > 14 * 1024 * 1024)
        throw new Error(
          "Gemini notes support up to 14 MiB. Uncheck Gemini to reconstruct this video locally.",
        );
      if (job.state === "running" || arg.token !== fileToken?.token)
        throw new Error("The import changed. Choose the video again.");
    }
    if (key) geminiKey = key;
    fileToken = null;
    job = { state: "running", message: "Starting scan" };
    void worker(
      "scanner.py",
      [file, "--scene", scene, "--message", message],
      undefined,
      (line) => {
        if (!line.startsWith("{") && !line.startsWith('"')) job.message = line;
      },
    ).then(
      async (output) => {
        let message = "Commit saved";
        let captureId = "";
        try {
          const capture = JSON.parse(
            output.slice(output.lastIndexOf("\n{") + 1),
          ) as { id: string };
          captureId = capture.id;
        } catch {
          /* fallback below */
        }
        if (captureId) {
          const aiKey = key || geminiKey;
          try {
            const res = await enhanceAndSegment(
              captureId,
              Boolean(aiKey),
              aiKey,
              (stage) => {
                job.message = stage;
              },
            );
            const count = Array.isArray(res.manifest?.parts)
              ? res.manifest.parts.length
              : 0;
            message = count
              ? `Commit saved · enhanced & separated into ${count} ${count === 1 ? "part" : "parts"}`
              : "Commit saved & enhanced";
          } catch {
            /* Keep saved scan even if enhancement/segmentation fails. */
          }
        }
        if (key && captureId) {
          job.message = "Scan saved. Generating a Gemini note…";
          try {
            const note = await summarizeVideo(file, fetch, undefined, key);
            await writeFile(
              notePath(captureId),
              JSON.stringify({ text: note }),
              { encoding: "utf8", flag: "wx" },
            );
            message += " with Gemini note";
          } catch (err) {
            const detail =
              err instanceof Error &&
              /^Gemini returned HTTP \d+\./.test(err.message)
                ? err.message
                : "Gemini could not add a note.";
            message += ". " + detail;
          }
        }
        job = { state: "done", message };
      },
      (err) => {
        job = { state: "error", message: String(err.message) };
      },
    );
  });
  register("compare", async (arg) => {
    if (comparing) throw new Error("Another comparison is running.");
    const before = id(arg?.before),
      after = id(arg?.after);
    const points = (p: unknown) =>
      Array.isArray(p) &&
      p.length === 4 &&
      p.every(
        (a) =>
          Array.isArray(a) &&
          a.length === 3 &&
          a.every((n) => typeof n === "number" && Number.isFinite(n)),
      );
    if (!points(arg.beforePoints) || !points(arg.afterPoints))
      throw new Error("Pick four landmarks in each mesh.");
    comparing = true;
    try {
      return JSON.parse(
        await worker("compare.py", [], {
          before,
          after,
          beforePoints: arg.beforePoints,
          afterPoints: arg.afterPoints,
        }),
      );
    } finally {
      comparing = false;
    }
  });
  register("segment", async (arg) => {
    if (segmenting) throw new Error("Part separation is already running.");
    const captureId = id(arg?.id);
    const useAi = arg?.useAi !== false;
    const key = useAi
      ? arg?.apiKey
        ? text(arg.apiKey, 512)
        : geminiKey
      : undefined;
    if (key) geminiKey = key;
    segmenting = true;
    try {
      return await enhanceAndSegment(captureId, useAi, key);
    } finally {
      segmenting = false;
    }
  });
  register("save-layout", async (arg) => {
    const captureId = id(arg?.id);
    if (!Array.isArray(arg?.transforms))
      throw new Error("Invalid part layout.");
    const manifestFile = path.join(
      site,
      "scans",
      captureId,
      "parts",
      "manifest.json",
    );
    const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as {
      parts: {
        id: string;
        position: [number, number, number];
        rotationY: number;
      }[];
    };
    const byId = new Map<
      string,
      { position: [number, number, number]; rotationY: number }
    >();
    for (const t of arg.transforms) {
      if (!t || typeof t !== "object") continue;
      const rec = t as Record<string, unknown>;
      if (
        typeof rec.id !== "string" ||
        !Array.isArray(rec.position) ||
        rec.position.length !== 3
      )
        continue;
      const pos = rec.position.map(Number);
      const rot = Number(rec.rotationY);
      if (pos.some((n) => !Number.isFinite(n)) || !Number.isFinite(rot))
        continue;
      byId.set(rec.id, {
        position: pos.map((n) => Math.round(n * 10000) / 10000) as [
          number,
          number,
          number,
        ],
        rotationY: Math.round(rot * 10000) / 10000,
      });
    }
    for (const part of manifest.parts) {
      const next = byId.get(part.id);
      if (next) {
        part.position = next.position;
        part.rotationY = next.rotationY;
      }
    }
    const tmp = manifestFile + ".tmp";
    await writeFile(tmp, JSON.stringify(manifest, null, 2), "utf8");
    await rename(tmp, manifestFile);
    return manifest;
  });
  register("enhance", async (arg) => {
    if (segmenting)
      throw new Error("Wait for the current mesh operation to finish.");
    const captureId = id(arg?.id);
    const useNanoBanana = arg?.useNanoBanana !== false;
    const key = arg?.apiKey ? text(arg.apiKey, 512) : geminiKey;
    if (key) geminiKey = key;
    segmenting = true;
    try {
      const res = await enhanceAndSegment(
        captureId,
        Boolean(key),
        key,
        undefined,
        useNanoBanana,
      );
      return { ...res.enhanced, manifest: res.manifest, warning: res.warning };
    } finally {
      segmenting = false;
    }
  });
  session.defaultSession.setPermissionRequestHandler((_w, _p, reply) =>
    reply(false),
  );
  win = new BrowserWindow({
    width: 1366,
    height: 880,
    minWidth: 780,
    minHeight: 560,
    title: "Pieces",
    autoHideMenuBar: true,
    backgroundColor: "#f6f6f6",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e, url) => {
    if (url !== home) e.preventDefault();
  });
  win.on("close", (e) => {
    if (job.state === "running" || comparing || segmenting) {
      e.preventDefault();
      void dialog.showMessageBox(win!, {
        message:
          "A scan, comparison, or part separation is running. Close Pieces when it finishes.",
      });
    }
  });
  await win.loadURL(home);
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.setName("Pieces");
  app.on("second-instance", () => {
    win?.restore();
    win?.focus();
  });
  app
    .whenReady()
    .then(boot)
    .catch((err) => {
      dialog.showErrorBox("Pieces", String(err.message));
      app.quit();
    });
  app.on("window-all-closed", () => app.quit());
}
