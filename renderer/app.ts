import {
  Box3,
  BoxHelper,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Matrix4,
  Object3D,
  OrthographicCamera,
  Plane,
  Raycaster,
  Vector2,
  Vector3,
  DoubleSide,
} from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

type Mode = "before" | "diff" | "after";
type Shading = "lit" | "flat" | "wire";
type Point = [number, number, number];
type Capture = {
  id: string;
  scene: string;
  revision: number;
  message: string;
  date: string;
  faces: number;
  views: number;
  frames: number;
  center: Point;
  span: number;
  theta: number;
  phi: number;
  preview: string;
  asset: string;
};
type Diff = { matrix: number[]; added: string; removed: string };
type MatHint = { roughness: number; metalness: number };
type PartInfo = {
  id: string;
  label: string;
  asset: string;
  origin: Point;
  size: Point;
  position: Point;
  rotationY: number;
  faces: number;
  material?: MatHint;
};
type PartsManifest = {
  version: number;
  source: string;
  base: string;
  baseMaterial?: MatHint;
  planeY: number;
  parts: PartInfo[];
};
type Example = {
  id: string;
  name: string;
  title: string;
  note: string;
  revisions: { id: string; name: string; detail: string }[];
};
type Geometry = {
  root: Group;
  objects: Record<string, Object3D>;
  center: Point;
  span: number;
  theta: number;
  phi: number;
  groundY?: number;
};
type Item = { id: string; title: string; preview?: string; model?: Geometry };
type Viewer = {
  interactive: boolean;
  active?: Geometry;
  camera: OrthographicCamera;
  scenes: Map<string, Geometry>;
  canvas: HTMLCanvasElement;
  shouldOrbit?: (e: PointerEvent) => boolean;
  draw(): void;
  reset(): void;
  load(item: Item): void;
  update(mode: Mode, added: boolean, removed: boolean): void;
};
type Desktop = {
  chooseVideo(): Promise<{ token: string; name: string } | null>;
  startScan(x: {
    token: string;
    scene: string;
    message: string;
    gemini: boolean;
    apiKey?: string;
  }): Promise<void>;
  status(): Promise<{ state: string; message: string }>;
  geminiReady(): Promise<boolean>;
  geminiNote(id: string): Promise<{ text: string } | null>;
  compare(x: {
    before: string;
    after: string;
    beforePoints: Point[];
    afterPoints: Point[];
  }): Promise<Diff>;
  segmentParts(x: {
    id: string;
    useAi: boolean;
    apiKey?: string;
  }): Promise<{ manifest: PartsManifest; warning?: string }>;
  saveLayout(x: {
    id: string;
    transforms: { id: string; position: Point; rotationY: number }[];
  }): Promise<PartsManifest>;
  enhanceScan(x: {
    id: string;
    useNanoBanana: boolean;
    apiKey?: string;
  }): Promise<{
    beforeFaces: number;
    afterFaces: number;
    removedFaces: number;
    nanoBanana?: boolean;
    manifest?: PartsManifest;
    warning?: string;
  }>;
};
declare global {
  interface Window {
    pieces?: Desktop;
    MatterViewer: new () => Viewer;
    matterCollection: Example[];
    matterReconstruction: (g: Geometry) => Geometry;
  }
}
const el = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const button = (id: string) => el<HTMLButtonElement>(id);
const show = (id: string, yes: boolean) => {
  el(id).hidden = !yes;
};
const write = (id: string, value: string) => {
  el(id).textContent = value;
};
const desk = window.pieces,
  examples = window.matterCollection,
  loader = new GLTFLoader();
window.matterReconstruction = (g) => g;
const viewer = new window.MatterViewer();
let list: Capture[] = [],
  scene = "",
  current: Capture | undefined,
  previous: Capture | undefined,
  example: Example | undefined;
let mode: Mode = "after",
  shading: Shading = "lit",
  plus = true,
  minus = true,
  version = 0,
  diff: Diff | null = null;
let setup: { old: Point[]; new: Point[] } | null = null,
  fileToken = "",
  busy = false;
let manifest: PartsManifest | null = null,
  editMode = false,
  selectedPartId = "",
  dirtyLayout = false,
  segmenting = false;
const partNodes = new Map<string, Group>();
let selectionBox: BoxHelper | null = null;
let drag: {
  pointerId: number;
  part: PartInfo;
  group: Group;
  plane: Plane;
  offset: Vector3;
  startY: number;
  startClientY: number;
} | null = null;
const changeBar = el("compare-id"),
  note = () => el("comparison-note");
const caches = new Map<string, Promise<Group>>();
async function geometry(path: string, bust = false): Promise<Group> {
  if (bust) caches.delete(path);
  let promise = caches.get(path);
  if (!promise) {
    promise = loader
      .loadAsync(bust ? path + "?v=" + Date.now() : path)
      .then((x) => x.scene);
    caches.set(path, promise);
    promise.catch(() => caches.delete(path));
  }
  return (await promise).clone(true);
}
async function json<T>(url: string): Promise<T | null> {
  const r = await fetch(url, { cache: "no-store" });
  if (r.status === 404) return null;
  if (!r.ok) throw Error("Cannot open " + url);
  return r.json();
}
function btn(label: string, fn: () => void, cls = "sub-button") {
  const b = document.createElement("button");
  b.type = "button";
  b.className = cls;
  b.textContent = label;
  b.onclick = fn;
  return b;
}
function summary(txt: string) {
  write("job", txt);
}
function sidebar() {
  const sceneBar = el("scene-switch");
  sceneBar.replaceChildren();
  const names = [...new Set(list.map((x) => x.scene))];
  for (const [key, label] of [
    ...names.map((s) => ["scan:" + s, s]),
    ...examples.map((e) => [e.id, e.name + " demo"]),
  ]) {
    const b = btn(label, () => selectScene(key), "");
    b.setAttribute("aria-pressed", String(key === scene));
    sceneBar.append(b);
  }
  const rows = el("revisions");
  rows.replaceChildren();
  const revisions = example
    ? example.revisions.map((r, i) => ({
        id: r.id,
        name: r.name,
        detail: r.detail,
        preview:
          "assets/" + example!.id + "-" + (i ? "after" : "before") + ".jpg",
        active: mode === (i ? "after" : "before"),
        pick: () => switchMode(i ? "after" : "before"),
      }))
    : list
        .filter((x) => "scan:" + x.scene === scene)
        .map((s) => ({
          id: "r" + String(s.revision).padStart(2, "0"),
          name: s.message,
          detail: new Date(s.date).toLocaleDateString(undefined, {
            day: "numeric",
            month: "short",
            year: "numeric",
          }),
          preview: s.preview,
          active: s.id === current?.id,
          pick: () => selectScene(scene, s.id),
        }));
  write(
    "count",
    revisions.length + (revisions.length === 1 ? " commit" : " commits"),
  );
  for (const rev of revisions.reverse()) {
    const b = btn("", rev.pick, "revision");
    b.setAttribute("aria-pressed", String(rev.active));
    const img = new Image();
    img.className = "thumb";
    img.alt = "";
    img.src = rev.preview;
    const copy = document.createElement("span");
    for (const [cls, txt] of [
      ["rev-id", rev.id],
      ["rev-name", rev.name],
      ["rev-detail", rev.detail],
    ]) {
      const s = document.createElement("span");
      s.className = cls;
      s.textContent = txt;
      copy.append(s);
    }
    b.append(img, copy);
    rows.append(b);
  }
}
function paint() {
  const enabled = Boolean(diff || example);
  document.querySelector<HTMLElement>(".view-chooser")!.hidden =
    !enabled && !setup;
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-mode]")) {
    b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
    b.disabled = Boolean(setup);
  }
  document.querySelector<HTMLElement>(".layers")!.hidden = !enabled;
  button("added").setAttribute("aria-checked", String(plus));
  button("removed").setAttribute("aria-checked", String(minus));
  viewer.update(mode, plus, minus);
  if (selectionBox)
    selectionBox.visible = Boolean(
      editMode && selectedPartId && mode === "after",
    );
  viewer.draw();
  sidebar();
}
function switchMode(next: Mode) {
  if (setup) return;
  if (next !== "after" && editMode) setEditMode(false);
  mode = next;
  paint();
}
function isPartMoved(p: PartInfo) {
  return (
    Math.hypot(p.position[0], p.position[1], p.position[2]) > 0.002 ||
    Math.abs(p.rotationY) > 0.002
  );
}
function syncSelectionBox() {
  if (selectionBox && selectionBox.parent)
    selectionBox.parent.remove(selectionBox);
  selectionBox = null;
  if (!editMode || !selectedPartId || !viewer.active) return;
  const grp = partNodes.get(selectedPartId);
  if (!grp) return;
  selectionBox = new BoxHelper(grp, 0xffffff);
  viewer.active.root.add(selectionBox);
  viewer.draw();
}
function renderPartsUI() {
  const hasReal = Boolean(current && !example && viewer.interactive);
  show("parts-panel", hasReal);
  show("shading-toggle", hasReal);
  show("enhance-scan", Boolean(hasReal && desk));
  button("shading-toggle").textContent =
    shading === "lit" ? "☀ Lit" : shading === "flat" ? "◐ Flat" : "◇ Wire";
  button("enhance-scan").disabled = segmenting;
  const hasParts = Boolean(hasReal && manifest && manifest.parts.length > 0);
  show("edit-toggle", hasParts);
  show("parts-edit-toggle", hasParts);
  show("layout-actions", hasParts);
  button("edit-toggle").setAttribute("aria-pressed", String(editMode));
  button("parts-edit-toggle").setAttribute("aria-pressed", String(editMode));
  show("separate-parts", Boolean(desk));
  show("save-layout", Boolean(desk));
  button("separate-parts").disabled = segmenting || !desk;
  button("separate-parts").textContent = segmenting
    ? "Separating…"
    : hasParts
      ? "✦ Re-separate (AI)"
      : "✦ Separate parts (AI)";
  write(
    "parts-badge",
    hasParts
      ? manifest!.parts.length +
          (manifest!.parts.length === 1 ? " part" : " parts") +
          (manifest!.source === "gemini" ? " · AI" : " · 3D")
      : "Not separated",
  );
  const listEl = el("parts-list");
  listEl.replaceChildren();
  if (hasParts) {
    for (const part of manifest!.parts) {
      const row = btn(
        "",
        () => {
          if (!editMode) setEditMode(true);
          selectPart(part.id);
        },
        "part-row",
      );
      row.setAttribute(
        "aria-pressed",
        String(editMode && part.id === selectedPartId),
      );
      const title = document.createElement("span");
      title.textContent = part.label;
      const meta = document.createElement("span");
      meta.className = "part-meta";
      if (isPartMoved(part)) {
        const badge = document.createElement("span");
        badge.className = "part-moved";
        badge.textContent = "Moved";
        meta.append(badge);
      }
      const fc = document.createElement("span");
      fc.textContent =
        (part.faces >= 1000
          ? (part.faces / 1000).toFixed(1) + "k"
          : String(part.faces)) + " tri";
      meta.append(fc);
      row.append(title, meta);
      listEl.append(row);
    }
  }
  const activePart = editMode
    ? manifest?.parts.find((p) => p.id === selectedPartId)
    : undefined;
  show("part-controls", Boolean(activePart));
  if (activePart) write("selected-part-name", "Selected: " + activePart.label);
  button("save-layout").disabled = !dirtyLayout || !desk;
  const hint = el("camera-hint");
  if (editMode && hasParts) {
    hint.textContent =
      "Drag a part to move · Shift+drag to lift · Drag background to orbit · Q/E rotate";
  } else if (viewer.interactive) {
    hint.innerHTML =
      '<i data-icon="orbit"></i> Drag to orbit <b>·</b> Scroll to zoom';
  }
}
function selectPart(partId: string) {
  selectedPartId = partId;
  syncSelectionBox();
  renderPartsUI();
}
function setEditMode(on: boolean) {
  if (on && (!manifest || !manifest.parts.length || setup)) return;
  const hadDiff = Boolean(diff);
  editMode = on;
  if (on) {
    if (mode !== "after") mode = "after";
    if (!selectedPartId && manifest?.parts.length)
      selectedPartId = manifest.parts[0].id;
  } else {
    drag = null;
    viewer.canvas.classList.remove("editing-hover", "editing-drag");
  }
  syncSelectionBox();
  renderPartsUI();
  if (hadDiff) void guardedLoad();
  else paint();
}
function applyPartTransform(part: PartInfo) {
  const grp = partNodes.get(part.id);
  if (!grp) return;
  grp.position.set(
    part.origin[0] + part.position[0],
    part.origin[1] + part.position[1],
    part.origin[2] + part.position[2],
  );
  grp.rotation.y = part.rotationY;
  grp.updateMatrixWorld(true);
  if (selectionBox && selectedPartId === part.id) selectionBox.update();
  viewer.draw();
}
function rotateSelected(deltaRad: number) {
  if (!editMode || !manifest || !selectedPartId) return;
  const part = manifest.parts.find((p) => p.id === selectedPartId);
  if (!part) return;
  part.rotationY += deltaRad;
  dirtyLayout = true;
  applyPartTransform(part);
  renderPartsUI();
}
function resetSelectedPart() {
  if (!editMode || !manifest || !selectedPartId) return;
  const part = manifest.parts.find((p) => p.id === selectedPartId);
  if (!part) return;
  part.position = [0, 0, 0];
  part.rotationY = 0;
  dirtyLayout = true;
  applyPartTransform(part);
  renderPartsUI();
}
function resetAllParts() {
  if (!manifest) return;
  for (const p of manifest.parts) {
    p.position = [0, 0, 0];
    p.rotationY = 0;
    applyPartTransform(p);
  }
  dirtyLayout = true;
  renderPartsUI();
}
function simplifyMaterial(
  group: Group,
  overlay?: "added" | "removed",
  matHint?: MatHint,
) {
  group.traverse((obj) => {
    if (!(obj as Mesh).isMesh) return;
    const m = obj as Mesh;
    const hasColor = Boolean(m.geometry.getAttribute("color"));
    if (overlay) {
      m.castShadow = false;
      m.receiveShadow = false;
      m.material = new MeshBasicMaterial({
        vertexColors: false,
        color: overlay === "removed" ? 0xc7c7c7 : 0xffffff,
        side: DoubleSide,
        toneMapped: false,
        fog: false,
        transparent: overlay === "removed",
        opacity: overlay === "removed" ? 0.48 : 1,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });
      return;
    }
    if (matHint) m.userData.matHint = matHint;
    const prevMat = m.material as
      MeshStandardMaterial | MeshBasicMaterial | undefined;
    if (prevMat && "map" in prevMat && prevMat.map && !m.userData.texMap)
      m.userData.texMap = prevMat.map;
    const texMap = m.userData.texMap || null;
    const hint = (matHint || m.userData.matHint) as MatHint | undefined;
    m.geometry.computeVertexNormals();
    if (shading === "wire") {
      m.castShadow = false;
      m.receiveShadow = false;
      m.material = new MeshStandardMaterial({
        color: 0xe0e0e0,
        wireframe: true,
        roughness: 0.65,
        metalness: 0.05,
      });
    } else if (shading === "flat") {
      m.castShadow = true;
      m.receiveShadow = false;
      m.material = new MeshBasicMaterial({
        map: texMap,
        vertexColors: !texMap && hasColor,
        color: 0xffffff,
        side: DoubleSide,
        toneMapped: false,
        fog: false,
      });
    } else {
      m.castShadow = true;
      m.receiveShadow = true;
      m.material = new MeshStandardMaterial({
        map: texMap,
        vertexColors: !texMap && hasColor,
        color: 0xffffff,
        roughness: hint?.roughness ?? 0.78,
        metalness: hint?.metalness ?? 0.05,
        side: DoubleSide,
      });
    }
  });
}
function loadActive(item: Item, resetCamera = true) {
  const v = viewer as Viewer & {
    zoom: number;
    theta: number;
    phi: number;
    targetZoom?: number;
    targetTheta?: number;
    targetPhi?: number;
  };
  const old = {
    zoom: v.zoom,
    theta: v.theta,
    phi: v.phi,
    targetZoom: v.targetZoom ?? v.zoom,
    targetTheta: v.targetTheta ?? v.theta,
    targetPhi: v.targetPhi ?? v.phi,
  };
  viewer.load(item);
  if (!resetCamera) Object.assign(v, old);
  if (viewer.interactive) el("status").hidden = true;
  paint();
}
async function loadReal(generation: number, bustParts = false) {
  if (!current) return;
  const c = current,
    p = previous,
    comparison = diff,
    picking = Boolean(setup);
  const inOld = picking && setup!.old.length < 4;
  const frame = (comparison || inOld) && p ? p : c;
  if (!viewer.interactive) {
    loadActive({ id: c.id, title: c.scene, preview: frame.preview });
    return;
  }
  partNodes.clear();
  selectionBox = null;
  drag = null;
  const root = new Group(),
    objects: Record<string, Object3D> = {};
  for (const k of ["before", "after", "added", "removed", "context"]) {
    objects[k] = new Group();
    root.add(objects[k]);
  }
  const useParts = Boolean(
    manifest &&
    manifest.parts.length > 0 &&
    !picking &&
    (!comparison || editMode),
  );
  if (useParts && manifest) {
    if (manifest.base) {
      const baseMesh = await geometry(manifest.base, bustParts);
      simplifyMaterial(baseMesh, undefined, manifest.baseMaterial);
      objects.after.add(baseMesh);
    }
    for (const part of manifest.parts) {
      const mesh = await geometry(part.asset, bustParts);
      simplifyMaterial(mesh, undefined, part.material);
      const grp = new Group();
      grp.userData.partId = part.id;
      grp.position.set(
        part.origin[0] + part.position[0],
        part.origin[1] + part.position[1],
        part.origin[2] + part.position[2],
      );
      grp.rotation.y = part.rotationY;
      grp.add(mesh);
      objects.after.add(grp);
      partNodes.set(part.id, grp);
    }
  } else {
    const afterMesh = await geometry(c.asset);
    simplifyMaterial(afterMesh);
    objects.after.add(afterMesh);
    if (comparison) {
      const matrix = new Matrix4().set(
        ...(comparison.matrix as Parameters<Matrix4["set"]>),
      );
      afterMesh.applyMatrix4(matrix);
      objects.context.add(afterMesh.clone(true));
      for (const k of ["added", "removed"] as const)
        if (comparison[k]) {
          const mesh = await geometry(comparison[k]);
          simplifyMaterial(mesh, k);
          objects[k].add(mesh);
        }
    }
  }
  if (p && (comparison || picking)) {
    const beforeMesh = await geometry(p.asset);
    simplifyMaterial(beforeMesh);
    objects.before.add(beforeMesh);
  }
  if (generation !== version) return;
  const bbox = new Box3().setFromObject(objects.after);
  const groundY = Number.isFinite(bbox.min.y) ? bbox.min.y - 0.03 : -0.085;
  const key = "capture-" + c.id;
  viewer.scenes.delete(key);
  loadActive(
    {
      id: key,
      title: c.scene,
      preview: frame.preview,
      model: {
        root,
        objects,
        center: frame.center,
        span: frame.span,
        theta: frame.theta,
        phi: frame.phi,
        groundY,
      },
    },
    !bustParts,
  );
  syncSelectionBox();
  renderPartsUI();
}
function comparePanel() {
  changeBar.replaceChildren();
  if (example) {
    note().textContent = example.note;
    changeBar.textContent = "r01  →  r02";
    return;
  }
  if (!current) return;
  if (!previous) {
    note().textContent =
      "Baseline saved. Import the same scene after a change to compare revisions.";
    return;
  }
  if (setup) {
    const newer = setup.old.length === 4,
      idx = (newer ? setup.new : setup.old).length + 1;
    note().textContent =
      idx <= 4
        ? "Pick landmark " +
          idx +
          " of 4 on the " +
          (newer ? "newer" : "older") +
          " mesh. Use the same four stationary points in order."
        : "Checking alignment and visible changes…";
    changeBar.append(btn("Cancel", () => selectScene(scene, current?.id)));
    return;
  }
  note().textContent = diff
    ? diff.added || diff.removed
      ? "Changes supported by at least two views."
      : "No changes met the visibility threshold."
    : "Align four stationary landmarks to compare this commit with its parent.";
  if (desk && viewer.interactive)
    changeBar.append(btn(diff ? "Realign" : "Align revisions", beginAlignment));
}
async function beginAlignment() {
  if (!current || !previous) return;
  setEditMode(false);
  setup = { old: [], new: [] };
  diff = null;
  mode = "before";
  comparePanel();
  await guardedLoad();
}
function raycastPart(
  e: PointerEvent,
): { part: PartInfo; group: Group; point: Vector3 } | null {
  if (!editMode || !manifest || mode !== "after" || !partNodes.size)
    return null;
  const rect = viewer.canvas.getBoundingClientRect();
  const ray = new Raycaster();
  ray.setFromCamera(
    new Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      1 - ((e.clientY - rect.top) / rect.height) * 2,
    ),
    viewer.camera,
  );
  const hits = ray.intersectObjects([...partNodes.values()], true);
  if (!hits.length) return null;
  let obj: Object3D | null = hits[0].object;
  while (obj && !obj.userData?.partId) obj = obj.parent;
  const partId = obj?.userData?.partId as string | undefined;
  if (!partId) return null;
  const part = manifest.parts.find((p) => p.id === partId);
  const group = partNodes.get(partId);
  return part && group ? { part, group, point: hits[0].point } : null;
}
viewer.shouldOrbit = (e: PointerEvent) => {
  if (!editMode || mode !== "after" || !manifest) return true;
  const hit = raycastPart(e);
  if (!hit) return true;
  selectPart(hit.part.id);
  const planeY = hit.group.position.y;
  const plane = new Plane(new Vector3(0, 1, 0), -planeY);
  const rect = viewer.canvas.getBoundingClientRect();
  const ray = new Raycaster();
  ray.setFromCamera(
    new Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      1 - ((e.clientY - rect.top) / rect.height) * 2,
    ),
    viewer.camera,
  );
  const planeHit = new Vector3();
  const ok = ray.ray.intersectPlane(plane, planeHit);
  const offset = ok ? hit.group.position.clone().sub(planeHit) : new Vector3();
  drag = {
    pointerId: e.pointerId,
    part: hit.part,
    group: hit.group,
    plane,
    offset,
    startY: hit.part.position[1],
    startClientY: e.clientY,
  };
  viewer.canvas.setPointerCapture(e.pointerId);
  viewer.canvas.classList.add("editing-drag");
  return false;
};
let down = [0, 0];
viewer.canvas.addEventListener("pointerdown", (e) => {
  down = [e.clientX, e.clientY];
});
viewer.canvas.addEventListener("pointermove", (e) => {
  if (drag && e.pointerId === drag.pointerId) {
    if (e.shiftKey) {
      const dy =
        (drag.startClientY - e.clientY) *
        ((viewer.active?.span || 6) /
          Math.max(viewer.canvas.clientHeight, 300));
      drag.part.position[1] = drag.startY + dy;
    } else {
      const rect = viewer.canvas.getBoundingClientRect();
      const ray = new Raycaster();
      ray.setFromCamera(
        new Vector2(
          ((e.clientX - rect.left) / rect.width) * 2 - 1,
          1 - ((e.clientY - rect.top) / rect.height) * 2,
        ),
        viewer.camera,
      );
      const pt = new Vector3();
      if (ray.ray.intersectPlane(drag.plane, pt)) {
        pt.add(drag.offset);
        drag.part.position[0] = pt.x - drag.part.origin[0];
        drag.part.position[2] = pt.z - drag.part.origin[2];
      }
      drag.startY = drag.part.position[1];
      drag.startClientY = e.clientY;
    }
    dirtyLayout = true;
    applyPartTransform(drag.part);
    return;
  }
  if (editMode && mode === "after") {
    viewer.canvas.classList.toggle("editing-hover", Boolean(raycastPart(e)));
  } else {
    viewer.canvas.classList.remove("editing-hover");
  }
});
function endDrag(e: PointerEvent) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  try {
    viewer.canvas.releasePointerCapture(e.pointerId);
  } catch {
    /* ignored */
  }
  drag = null;
  viewer.canvas.classList.remove("editing-drag");
  renderPartsUI();
}
viewer.canvas.addEventListener("pointerup", endDrag);
viewer.canvas.addEventListener("pointercancel", endDrag);
viewer.canvas.addEventListener("pointerup", async (e) => {
  if (
    !setup ||
    !current ||
    !previous ||
    !viewer.active ||
    Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5
  )
    return;
  const state = setup,
    old = state.old.length < 4,
    group = viewer.active.objects[old ? "before" : "after"];
  const rect = viewer.canvas.getBoundingClientRect(),
    ray = new Raycaster();
  ray.setFromCamera(
    new Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      1 - ((e.clientY - rect.top) / rect.height) * 2,
    ),
    viewer.camera,
  );
  const hit = ray.intersectObject(group, true)[0];
  if (!hit) return;
  const points = old ? state.old : state.new;
  if (points.length >= 4) return;
  points.push(hit.point.toArray() as Point);
  comparePanel();
  if (old && points.length === 4) {
    mode = "after";
    await guardedLoad();
  }
  if (!old && points.length === 4) {
    const rev = current,
      base = previous;
    try {
      const result = await desk!.compare({
        before: base.id,
        after: rev.id,
        beforePoints: state.old,
        afterPoints: state.new,
      });
      if (setup !== state) return;
      diff = result;
      setup = null;
      mode = "diff";
      await guardedLoad();
      comparePanel();
    } catch (err) {
      if (setup !== state) return;
      setup = null;
      mode = "after";
      await guardedLoad();
      comparePanel();
      summary(String(err));
    }
  }
});
async function guardedLoad(bustParts = false) {
  const generation = ++version;
  try {
    await loadReal(generation, bustParts);
  } catch (err) {
    if (version !== generation) return;
    el("status").hidden = false;
    write(
      "status",
      "Could not display this mesh. Select another revision to retry.",
    );
    summary(String(err));
  }
}
async function selectScene(key: string, revisionId?: string) {
  const generation = ++version;
  scene = key;
  example = examples.find((x) => x.id === key);
  setup = null;
  diff = null;
  plus = true;
  minus = true;
  manifest = null;
  editMode = false;
  selectedPartId = "";
  dirtyLayout = false;
  partNodes.clear();
  selectionBox = null;
  drag = null;
  const entries = list.filter((x) => "scan:" + x.scene === key);
  current = entries.find((x) => x.id === revisionId) || entries.at(-1);
  previous = entries.find((x) => x.revision === (current?.revision || 0) - 1);
  summary("");
  show("evidence", !!current);
  write("gemini-note", "");
  const title = example?.title || current?.scene || "Capture";
  write("scene-title", title);
  write("origin", example ? "Illustrative 3D scene" : "COLMAP reconstruction");
  document.querySelector(".strip-label")!.textContent =
    example || previous ? "COMPARISON NOTE" : "BASELINE";
  if (example) {
    mode = "diff";
    viewer.load({ id: example.id, title: example.title });
    comparePanel();
    renderPartsUI();
    paint();
    return;
  }
  if (!current) return;
  const c = current;
  mode = "after";
  el<HTMLImageElement>("source-photo").src = c.preview;
  write(
    "stats",
    c.views +
      " / " +
      c.frames +
      " registered views · " +
      c.faces.toLocaleString() +
      " triangles",
  );
  if (previous) {
    const saved = await json<Diff>(
      "comparisons/" + previous.id + "-" + c.id + "/index.json",
    );
    if (version !== generation) return;
    if (saved) {
      diff = saved;
      mode = "diff";
    }
  }
  manifest = await json<PartsManifest>(
    "scans/" + c.id + "/parts/manifest.json",
  );
  if (version !== generation) return;
  comparePanel();
  renderPartsUI();
  paint();
  if (viewer.interactive) {
    el("status").hidden = false;
    write("status", "Loading scan…");
  }
  await guardedLoad();
  try {
    const saved = await desk?.geminiNote(c.id);
    if (current === c && saved)
      write("gemini-note", "Gemini note · " + saved.text);
  } catch {
    /* Capture remains available offline. */
  }
}
for (const b of document.querySelectorAll<HTMLButtonElement>("[data-mode]"))
  b.onclick = () => switchMode(b.dataset.mode as Mode);
button("added").onclick = () => {
  plus = !plus;
  switchMode("diff");
};
button("removed").onclick = () => {
  minus = !minus;
  switchMode("diff");
};
button("reset").onclick = () => viewer.reset();
let previousFocus: HTMLElement | null = null;
function present(on: boolean) {
  if (on) previousFocus = document.activeElement as HTMLElement;
  document.body.classList.toggle("presenting", on);
  for (const e of document.querySelectorAll<HTMLElement>(
    ".mast,.crumb,.page-head,.inspector,.comparison-strip,.stage-foot",
  ))
    e.inert = on;
  show("leave", on);
  if (on) button("leave").focus();
  else previousFocus?.focus();
  requestAnimationFrame(() => viewer.draw());
}
button("present").onclick = button("expand").onclick = () => present(true);
button("leave").onclick = () => present(false);
window.addEventListener("keydown", (e) => {
  if (
    e.target instanceof HTMLInputElement ||
    e.target instanceof HTMLTextAreaElement
  )
    return;
  if (e.key === "Escape") {
    if (document.body.classList.contains("presenting")) present(false);
    else if (editMode) setEditMode(false);
  }
  if (!editMode) return;
  if (e.key === "q" || e.key === "Q") rotateSelected(-Math.PI / 12);
  else if (e.key === "e" || e.key === "E") rotateSelected(Math.PI / 12);
  else if (e.key === "r" || e.key === "R") resetSelectedPart();
});
button("edit-toggle").onclick = button("parts-edit-toggle").onclick = () =>
  setEditMode(!editMode);
button("shading-toggle").onclick = () => {
  shading = shading === "lit" ? "flat" : shading === "flat" ? "wire" : "lit";
  if (viewer.active && current && !example) {
    for (const k of ["before", "after", "context"])
      if (viewer.active.objects[k])
        simplifyMaterial(viewer.active.objects[k] as Group);
    viewer.draw();
  }
  renderPartsUI();
};
const enhDialog = el<HTMLDialogElement>("enhance-dialog");
const enhUseNano = el<HTMLInputElement>("enh-use-nano"),
  enhKeyInput = el<HTMLInputElement>("enh-gemini-key");
function syncEnhKeyInput() {
  show("enh-key-label", enhUseNano.checked);
  enhKeyInput.placeholder = geminiReady
    ? "Stored for this session"
    : "Enter your Gemini API key (or leave blank for offline)";
}
enhUseNano.onchange = syncEnhKeyInput;
enhDialog.addEventListener("close", () => {
  enhKeyInput.value = "";
});
button("enh-dismiss").onclick = () => enhDialog.close();
button("enhance-scan").onclick = async () => {
  if (!desk || !current || segmenting) return;
  geminiReady = await desk.geminiReady();
  enhUseNano.checked = true;
  syncEnhKeyInput();
  enhDialog.showModal();
};
el<HTMLFormElement>("enhance-form").onsubmit = async (e) => {
  e.preventDefault();
  if (!desk || !current || segmenting) return;
  const rev = current;
  const useNanoBanana = enhUseNano.checked;
  const key =
    useNanoBanana && enhKeyInput.value.trim()
      ? enhKeyInput.value.trim()
      : undefined;
  enhDialog.close();
  segmenting = true;
  renderPartsUI();
  summary(
    useNanoBanana
      ? "Enhancing 3D scan with Nano Banana & updating parts…"
      : "Enhancing 3D scan, filling tabletop holes & updating parts…",
  );
  try {
    const res = await desk.enhanceScan({
      id: rev.id,
      useNanoBanana,
      apiKey: key,
    });
    if (current !== rev) return;
    caches.delete(rev.asset);
    if (res.manifest) {
      manifest = res.manifest;
      dirtyLayout = false;
      if (!manifest.parts.some((p) => p.id === selectedPartId))
        selectedPartId = manifest.parts[0]?.id || "";
    }
    await guardedLoad(true);
    const count = manifest?.parts.length || 0;
    const modeNote = res.nanoBanana
      ? "Nano Banana texture projected"
      : "tabletop holes filled & smoothed";
    const note = `Mesh enhanced (${modeNote}, ${count} movable ${count === 1 ? "part" : "parts"} ready).`;
    summary(res.warning ? note + " " + res.warning : note);
  } catch (err) {
    summary("Enhancement failed: " + String(err));
  } finally {
    segmenting = false;
    renderPartsUI();
  }
};
button("rot-left").onclick = () => rotateSelected(-Math.PI / 12);
button("rot-right").onclick = () => rotateSelected(Math.PI / 12);
button("reset-part").onclick = resetSelectedPart;
button("reset-layout").onclick = resetAllParts;
button("save-layout").onclick = async () => {
  if (!desk || !current || !manifest) return;
  button("save-layout").disabled = true;
  try {
    manifest = await desk.saveLayout({
      id: current.id,
      transforms: manifest.parts.map((p) => ({
        id: p.id,
        position: p.position,
        rotationY: p.rotationY,
      })),
    });
    dirtyLayout = false;
    summary("Saved part layout.");
    renderPartsUI();
  } catch (err) {
    summary(String(err));
    button("save-layout").disabled = false;
  }
};
const segDialog = el<HTMLDialogElement>("segment-dialog");
const segUseGemini = el<HTMLInputElement>("seg-use-gemini"),
  segKeyInput = el<HTMLInputElement>("seg-gemini-key");
function syncSegKeyInput() {
  show("seg-key-label", segUseGemini.checked);
  segKeyInput.placeholder = geminiReady
    ? "Stored for this session"
    : "Optional — leave blank for offline 3D clustering";
}
segUseGemini.onchange = syncSegKeyInput;
segDialog.addEventListener("close", () => {
  segKeyInput.value = "";
});
button("separate-parts").onclick = async () => {
  if (!desk || !current || segmenting) return;
  write("seg-error", "");
  geminiReady = await desk.geminiReady();
  segUseGemini.checked = true;
  syncSegKeyInput();
  segDialog.showModal();
};
button("seg-dismiss").onclick = () => segDialog.close();
el<HTMLFormElement>("segment-form").onsubmit = async (e) => {
  e.preventDefault();
  if (!desk || !current || segmenting) return;
  const rev = current;
  const useAi = segUseGemini.checked;
  const key =
    useAi && segKeyInput.value.trim() ? segKeyInput.value.trim() : undefined;
  segDialog.close();
  segmenting = true;
  renderPartsUI();
  summary(
    useAi
      ? "Separating 3D scan into parts with AI…"
      : "Separating 3D scan into parts…",
  );
  try {
    const res = await desk.segmentParts({ id: rev.id, useAi, apiKey: key });
    if (current !== rev) return;
    manifest = res.manifest;
    dirtyLayout = false;
    selectedPartId = manifest.parts[0]?.id || "";
    if (manifest.parts.length > 0) {
      editMode = true;
      mode = "after";
    }
    await guardedLoad(true);
    const count = manifest.parts.length;
    const msg = count
      ? `Separated ${count} movable ${count === 1 ? "part" : "parts"} (${manifest.source === "gemini" ? "Gemini AI" : "3D clustering"}). Edit mode is active.`
      : "No separate movable objects were detected above the surface.";
    summary(res.warning ? msg + " " + res.warning : msg);
  } catch (err) {
    summary("Part separation failed: " + String(err));
  } finally {
    segmenting = false;
    renderPartsUI();
  }
};
button("source").onclick = () => {
  if (current) {
    el<HTMLImageElement>("large-source").src = current.preview;
    el<HTMLDialogElement>("source-dialog").showModal();
  }
};
button("close-source").onclick = () =>
  el<HTMLDialogElement>("source-dialog").close();
const dialog = el<HTMLDialogElement>("import-dialog");
const useGemini = el<HTMLInputElement>("use-gemini"),
  apiKey = el<HTMLInputElement>("gemini-key");
let geminiReady = false;
function showKeyInput() {
  show("gemini-key-label", useGemini.checked);
  apiKey.required = useGemini.checked && !geminiReady;
  apiKey.placeholder = geminiReady
    ? "Stored for this session"
    : "Enter your API key";
}
useGemini.onchange = showKeyInput;
dialog.addEventListener("close", () => {
  apiKey.value = "";
});
button("new").onclick = async () => {
  fileToken = "";
  button("import-submit").disabled = true;
  write("import-error", "");
  write("selection", "");
  geminiReady = (await desk?.geminiReady()) ?? false;
  useGemini.checked = false;
  showKeyInput();
  el<HTMLInputElement>("message").value = "";
  el<HTMLInputElement>("scene-name").value = current?.scene || "";
  const names = el("scene-names");
  names.replaceChildren();
  for (const name of new Set(list.map((x) => x.scene))) {
    const opt = document.createElement("option");
    opt.value = name;
    names.append(opt);
  }
  dialog.showModal();
};
button("dismiss").onclick = () => dialog.close();
button("choose-file").onclick = async () => {
  try {
    const f = await desk?.chooseVideo();
    if (f) {
      fileToken = f.token;
      write("selection", f.name);
      button("import-submit").disabled = false;
    }
  } catch (err) {
    write("import-error", String(err));
  }
};
el<HTMLFormElement>("import-form").onsubmit = async (e) => {
  e.preventDefault();
  if (!desk || !fileToken) return;
  const name = el<HTMLInputElement>("scene-name").value.trim();
  button("import-submit").disabled = true;
  try {
    await desk.startScan({
      token: fileToken,
      scene: name,
      message: el<HTMLInputElement>("message").value.trim(),
      gemini: useGemini.checked,
      apiKey: useGemini.checked ? apiKey.value : undefined,
    });
    busy = true;
    button("new").disabled = true;
    dialog.close();
    summary("Starting reconstruction…");
    void monitor(name);
  } catch (err) {
    write("import-error", String(err));
    button("import-submit").disabled = false;
  }
};
async function monitor(name: string) {
  try {
    const s = await desk!.status();
    summary(s.message);
    if (s.state === "running") {
      setTimeout(() => void monitor(name), 1200);
      return;
    }
    if (s.state === "done") {
      list = (await json<Capture[]>("captures.json")) || [];
      const latest = list.at(-1);
      await selectScene("scan:" + (name || latest?.scene), latest?.id);
      summary(s.message);
    }
  } catch (err) {
    summary(String(err));
  }
  busy = false;
  button("new").disabled = false;
}
async function init() {
  if (desk) show("new", true);
  list = (await json<Capture[]>("captures.json")) || [];
  if (list.length) await selectScene("scan:" + list[0].scene);
  else if (examples.length) await selectScene(examples[0].id);
  else {
    write("status", "No scans yet. Click ＋ New scan to import a video.");
    renderPartsUI();
  }
  if (desk && !busy && (await desk.status()).state === "running") {
    busy = true;
    button("new").disabled = true;
    void monitor("");
  }
}
init().catch((err) => {
  write("status", "Could not open the capture library.");
  summary(String(err));
});
