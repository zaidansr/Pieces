"use strict";
window.MatterViewer = class MatterViewer {
  constructor(onFallback) {
    this.canvas = document.querySelector("#model");
    this.stage = document.querySelector("#stage");
    this.fallback = document.querySelector("#fallback");
    this.status = document.querySelector("#status");
    this.mode = "diff";
    this.added = true;
    this.removed = true;
    this.scenes = new Map();
    this.onFallback = onFallback;
    this.interactive = false;
    try {
      const T = THREE;
      this.renderer = new T.WebGLRenderer({
        canvas: this.canvas,
        antialias: true,
        alpha: true,
        preserveDrawingBuffer: true,
      });
      this.renderer.setPixelRatio(Math.min(2, devicePixelRatio || 1));
      this.renderer.shadowMap.enabled = true;
      this.renderer.shadowMap.type = T.PCFSoftShadowMap;
      this.renderer.outputColorSpace = T.SRGBColorSpace;
      this.renderer.toneMapping = T.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = 1.08;
      this.scene = new T.Scene();
      this.camera = new T.OrthographicCamera(-4, 4, 3, -3, 0.1, 85);
      this.scene.add(new T.HemisphereLight(0xffffff, 0x3a3a3a, 1.38));
      const key = new T.DirectionalLight(0xfffbf4, 1.65);
      key.position.set(-4, 9, 5);
      key.castShadow = true;
      key.shadow.mapSize.set(2048, 2048);
      Object.assign(key.shadow.camera, {
        left: -6.5,
        right: 6.5,
        top: 6.5,
        bottom: -6.5,
        near: 0.5,
        far: 24,
      });
      key.shadow.bias = -0.0005;
      key.shadow.normalBias = 0.018;
      this.scene.add(key);
      const rim = new T.DirectionalLight(0xe6eeff, 0.72);
      rim.position.set(5, 5, -5);
      this.scene.add(rim);
      const fill = new T.DirectionalLight(0xf5f5f5, 0.32);
      fill.position.set(0, 2.5, 6);
      this.scene.add(fill);
      const plane = new T.Mesh(
        new T.PlaneGeometry(55, 55),
        new T.ShadowMaterial({ color: 0x000000, opacity: 0.42 }),
      );
      plane.rotation.x = -Math.PI / 2;
      plane.position.y = -0.085;
      plane.receiveShadow = true;
      this.scene.add(plane);
      this.groundPlane = plane;
      const grid = new T.GridHelper(12, 24, 0x3a3a3a, 0x252525);
      grid.position.y = -0.084;
      for (const mat of Array.isArray(grid.material)
        ? grid.material
        : [grid.material]) {
        mat.transparent = true;
        mat.opacity = 0.45;
      }
      grid.visible = false;
      this.scene.add(grid);
      this.groundGrid = grid;
      this.interactive = true;
      this._anim = 0;
      this.bindCamera();
      this.canvas.addEventListener("webglcontextlost", (event) => {
        event.preventDefault();
        this.useFallback();
      });
      this.resizeObserver = new ResizeObserver(() => this.draw());
      this.resizeObserver.observe(this.stage);
    } catch (error) {
      console.info("Prepared views enabled.", error.message);
      this.useFallback();
    }
  }
  load(item) {
    this.item = item;
    if (!this.interactive) {
      this.showPoster();
      return;
    }
    if (this.active) this.scene.remove(this.active.root);
    if (!this.scenes.has(item.id))
      this.scenes.set(
        item.id,
        item.model
          ? window.matterReconstruction(item.model)
          : window.matterScenes.make(item.id),
      );
    this.active = this.scenes.get(item.id);
    this.scene.add(this.active.root);
    const gy =
      typeof this.active.groundY === "number" ? this.active.groundY : -0.085;
    if (this.groundPlane) this.groundPlane.position.y = gy;
    if (this.groundGrid) {
      this.groundGrid.position.set(
        this.active.center[0],
        gy + 0.002,
        this.active.center[2],
      );
      this.groundGrid.visible = Boolean(item.model);
    }
    this.reset(true);
    this.update(this.mode, this.added, this.removed);
    this.status.hidden = true;
  }
  useFallback() {
    this.interactive = false;
    this.canvas.hidden = true;
    this.fallback.hidden = false;
    document.querySelector("#reset").disabled = true;
    document.querySelector("#render-label").textContent = "PREPARED VIEW";
    document.querySelector("#camera-hint").textContent = "Fixed camera preview";
    document.querySelector(".pins").hidden = true;
    this.fallback.onerror = () => {
      this.status.hidden = false;
      this.status.textContent =
        "Preview unavailable. Select another scene or revision.";
    };
    this.fallback.onload = () => {
      this.status.hidden = true;
    };
    if (this.item) this.showPoster();
  }
  showPoster() {
    if (!this.item) return;
    let view = this.mode;
    if (view === "diff")
      view = this.added
        ? this.removed
          ? "diff"
          : "added"
        : this.removed
          ? "removed"
          : "neutral";
    const src =
      this.item.preview || "assets/" + this.item.id + "-" + view + ".jpg";
    if (this.fallback.getAttribute("src") !== src) this.fallback.src = src;
    this.fallback.alt = this.item.title + ", " + view + " view";
  }
  reset(immediate = false) {
    if (!this.active) return;
    this.targetTheta = this.active.theta;
    this.targetPhi = this.active.phi;
    this.targetZoom = 1;
    if (immediate) {
      this.theta = this.targetTheta;
      this.phi = this.targetPhi;
      this.zoom = this.targetZoom;
      this.draw();
    } else {
      this.kick();
    }
  }
  kick() {
    if (this._anim) return;
    const step = () => {
      this._anim = 0;
      if (!this.active || !this.interactive) return;
      const k = 0.24;
      const dt = (this.targetTheta ?? this.theta) - this.theta;
      const dp = (this.targetPhi ?? this.phi) - this.phi;
      const dz = (this.targetZoom ?? this.zoom) - this.zoom;
      if (
        Math.abs(dt) < 0.0005 &&
        Math.abs(dp) < 0.0005 &&
        Math.abs(dz) < 0.0005
      ) {
        this.theta = this.targetTheta ?? this.theta;
        this.phi = this.targetPhi ?? this.phi;
        this.zoom = this.targetZoom ?? this.zoom;
        this.draw();
        return;
      }
      this.theta += dt * k;
      this.phi += dp * k;
      this.zoom += dz * k;
      this.draw();
      this._anim = requestAnimationFrame(step);
    };
    this._anim = requestAnimationFrame(step);
  }
  update(mode, added, removed) {
    this.mode = mode;
    this.added = added;
    this.removed = removed;
    if (!this.interactive) {
      this.showPoster();
      return;
    }
    if (!this.active) return;
    const o = this.active.objects;
    o.before.visible = mode === "before";
    o.after.visible = mode === "after";
    o.added.visible = mode === "diff" && added;
    o.removed.visible = mode === "diff" && removed;
    if (o.context) o.context.visible = mode === "diff";
    this.draw();
  }
  draw() {
    if (!this.active || !this.interactive) return;
    const width = this.stage.clientWidth,
      height = this.stage.clientHeight;
    if (!width || !height) return;
    const ratio = width / height;
    const span = (this.active.span * Math.max(0.62, 1.07 / ratio)) / this.zoom;
    const cam = this.camera;
    cam.left = (-span * ratio) / 2;
    cam.right = -cam.left;
    cam.top = span / 2;
    cam.bottom = -cam.top;
    cam.updateProjectionMatrix();
    const c = this.active.center,
      rad = 12 * (this.active.radius || 1),
      s = Math.sin(this.phi);
    cam.position.set(
      c[0] + rad * s * Math.sin(this.theta),
      c[1] + rad * Math.cos(this.phi),
      c[2] + rad * s * Math.cos(this.theta),
    );
    cam.lookAt(...c);
    if (
      this.canvas.clientWidth !== this.sizeX ||
      this.canvas.clientHeight !== this.sizeY
    ) {
      this.renderer.setSize(width, height, false);
      this.sizeX = width;
      this.sizeY = height;
    }
    this.renderer.render(this.scene, cam);
    for (const [id, pt, visible] of [
      ["old", this.active.oldPin, this.removed],
      ["new", this.active.newPin, this.added],
    ]) {
      const pin = document.querySelector("#pin-" + id);
      if (!pt || this.mode !== "diff" || !visible) {
        pin.style.opacity = 0;
        continue;
      }
      const projected = new THREE.Vector3(...pt).project(cam);
      const x = (projected.x * 0.5 + 0.5) * width,
        y = (-projected.y * 0.5 + 0.5) * height;
      const shift = id === "old" ? -pin.offsetWidth : 0;
      pin.style.left = Math.round(x + shift) + "px";
      pin.style.top = Math.round(y - 18) + "px";
      pin.style.opacity =
        x + shift < 4 ||
        x + shift + pin.offsetWidth > width - 4 ||
        y < 76 ||
        y > height - 66
          ? 0
          : 1;
    }
  }
  bindCamera() {
    const canvas = this.canvas,
      pointers = new Map();
    let lastDistance = 0;
    const pinchDistance = () => {
      const [a, b] = [...pointers.values()];
      return Math.hypot(a.x - b.x, a.y - b.y);
    };
    const zoom = (factor) => {
      this.targetZoom = Math.max(
        0.55,
        Math.min(3.5, (this.targetZoom ?? this.zoom) * factor),
      );
      this.kick();
    };
    const orbit = (dx, dy) => {
      this.targetTheta = (this.targetTheta ?? this.theta) - dx * 0.008;
      this.targetPhi = Math.max(
        0.23,
        Math.min(1.48, (this.targetPhi ?? this.phi) - dy * 0.006),
      );
      this.kick();
    };
    canvas.addEventListener("pointerdown", (event) => {
      if (!this.active || event.button !== 0) return;
      if (this.shouldOrbit && !this.shouldOrbit(event)) return;
      canvas.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 2) lastDistance = pinchDistance();
    });
    canvas.addEventListener("pointermove", (event) => {
      if (!pointers.has(event.pointerId)) return;
      const prev = pointers.get(event.pointerId);
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 2) {
        const d = pinchDistance();
        if (lastDistance > 0 && d > 0) zoom(d / lastDistance);
        lastDistance = d;
      } else orbit(event.clientX - prev.x, event.clientY - prev.y);
    });
    for (const event of ["pointerup", "pointercancel", "lostpointercapture"])
      canvas.addEventListener(event, (e) => pointers.delete(e.pointerId));
    canvas.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        zoom(Math.exp(-Math.max(-150, Math.min(150, event.deltaY)) * 0.0018));
      },
      { passive: false },
    );
    canvas.addEventListener("keydown", (event) => {
      const actions = {
        ArrowLeft: () => orbit(10, 0),
        ArrowRight: () => orbit(-10, 0),
        ArrowUp: () => orbit(0, 8),
        ArrowDown: () => orbit(0, -8),
        "+": () => zoom(1.12),
        "=": () => zoom(1.12),
        "-": () => zoom(1 / 1.12),
        Home: () => this.reset(),
      };
      if (actions[event.key]) {
        event.preventDefault();
        actions[event.key]();
      }
    });
  }
};
