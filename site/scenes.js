"use strict";
// All example geometry is authored in local coordinates, with Y up.
window.matterScenes = (() => {
  const T = window.THREE;
  if (!T) return {};
  const tau = Math.PI * 2;
  const v = (x, y, z) => new T.Vector3(x, y, z);
  const cache = new Map();
  function mat(color, roughness = 0.72, metalness = 0) {
    const key = [color, roughness, metalness].join("/");
    if (!cache.has(key))
      cache.set(
        key,
        new T.MeshStandardMaterial({ color, roughness, metalness }),
      );
    return cache.get(key);
  }
  function group(parent, x = 0, y = 0, z = 0) {
    const g = new T.Group();
    g.position.set(x, y, z);
    parent.add(g);
    return g;
  }
  function mesh(parent, geometry, material, x, y, z) {
    const obj = new T.Mesh(geometry, material);
    obj.position.set(x, y, z);
    obj.castShadow = true;
    obj.receiveShadow = true;
    parent.add(obj);
    return obj;
  }
  function box(p, x, y, z, w, h, d, m) {
    return mesh(p, new T.BoxGeometry(w, h, d), m, x, y, z);
  }
  function cyl(p, x, y, z, rt, rb, h, m, n = 32) {
    return mesh(p, new T.CylinderGeometry(rt, rb, h, n), m, x, y, z);
  }
  function rod(p, a, b, r, m) {
    const delta = b.clone().sub(a);
    const mid = a.clone().add(b).multiplyScalar(0.5);
    const obj = cyl(p, mid.x, mid.y, mid.z, r, r, delta.length(), m, 12);
    obj.quaternion.setFromUnitVectors(v(0, 1, 0), delta.normalize());
    return obj;
  }
  function roundedBox(p, x, y, z, w, h, d, r, m) {
    const s = new T.Shape(),
      a = w / 2 - r,
      b = d / 2 - r;
    s.moveTo(-a, -d / 2);
    s.lineTo(a, -d / 2);
    s.quadraticCurveTo(w / 2, -d / 2, w / 2, -b);
    s.lineTo(w / 2, b);
    s.quadraticCurveTo(w / 2, d / 2, a, d / 2);
    s.lineTo(-a, d / 2);
    s.quadraticCurveTo(-w / 2, d / 2, -w / 2, b);
    s.lineTo(-w / 2, -b);
    s.quadraticCurveTo(-w / 2, -d / 2, -a, -d / 2);
    const bevel = Math.min(0.025, h * 0.17, r * 0.35);
    const g = new T.ExtrudeGeometry(s, {
      depth: Math.max(0.005, h - bevel * 2),
      bevelEnabled: true,
      bevelSegments: 2,
      steps: 1,
      bevelThickness: bevel,
      bevelSize: bevel,
      curveSegments: 5,
    });
    g.rotateX(-Math.PI / 2);
    g.center();
    return mesh(p, g, m, x, y, z);
  }
  function texture(w, h, draw) {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    draw(c.getContext("2d"), w, h);
    const t = new T.CanvasTexture(c);
    t.colorSpace = T.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  }
  function random(seed) {
    return () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
  }
  function wood() {
    if (cache.has("wood")) return cache.get("wood");
    const rand = random(28);
    const t = texture(1024, 512, (c, w, h) => {
      c.fillStyle = "#bb9265";
      c.fillRect(0, 0, w, h);
      for (let row = 0; row < 8; row++) {
        c.fillStyle =
          "rgba(" +
          [
            row % 2 ? 251 : 116,
            row % 2 ? 218 : 75,
            row % 2 ? 168 : 43,
            0.08 + rand() * 0.08,
          ].join(",") +
          ")";
        c.fillRect(0, row * 64, w, 64);
        c.fillStyle = "#866849";
        c.fillRect(0, row * 64, w, 1);
      }
      for (let n = 0; n < 1700; n++) {
        const y = rand() * h,
          x = rand() * w,
          len = 24 + rand() * 450,
          amp = rand() * 3;
        c.strokeStyle =
          rand() > 0.45 ? "rgba(255,230,185,.23)" : "rgba(86,56,33,.16)";
        c.lineWidth = 0.3 + rand() * 0.9;
        c.beginPath();
        c.moveTo(x, y);
        c.bezierCurveTo(
          x + len * 0.35,
          y + amp,
          x + len * 0.6,
          y - amp,
          x + len,
          y + rand(),
        );
        c.stroke();
      }
    });
    const m = new T.MeshStandardMaterial({ map: t, roughness: 0.78 });
    cache.set("wood", m);
    return m;
  }
  const metal = mat(0x364640, 0.57, 0.25),
    black = mat(0x27362f),
    cream = mat(0xece7c9),
    brass = mat(0xc6a46d, 0.42, 0.35);
  function book(p, x, y, z, w, d, h, color, angle = 0) {
    const b = group(p, x, y, z);
    b.rotation.y = angle;
    roundedBox(
      b,
      0,
      h * 0.48,
      0,
      w * 0.985,
      h * 0.72,
      d * 0.965,
      0.025,
      mat(0xe5dec6),
    );
    for (const yy of [0.04, 0.94])
      roundedBox(b, 0, h * yy, 0, w, 0.023, d, 0.025, mat(color));
    box(b, -w * 0.485, h * 0.52, 0, 0.045, h, d, mat(color));
    return b;
  }
  function lamp(p, x, y, z) {
    const l = group(p, x, y, z),
      sage = mat(0x7e9b8a, 0.55, 0.16);
    cyl(l, 0, 0.06, 0, 0.34, 0.37, 0.12, sage);
    cyl(l, 0, 0.14, 0, 0.23, 0.29, 0.06, sage);
    const a = v(0, 0.17, 0),
      b = v(-0.34, 1.04, -0.02),
      e = v(0.37, 1.71, 0.02);
    for (const off of [-0.047, 0.047]) {
      rod(
        l,
        a.clone().add(v(0, 0, off)),
        b.clone().add(v(0, 0, off)),
        0.022,
        sage,
      );
      rod(
        l,
        b.clone().add(v(0, 0, off)),
        e.clone().add(v(0, 0, off)),
        0.024,
        sage,
      );
    }
    for (const pt of [a, b, e]) {
      const joint = cyl(l, pt.x, pt.y, pt.z, 0.074, 0.074, 0.15, brass);
      joint.rotation.x = Math.PI / 2;
    }
    const shade = group(l, e.x + 0.08, e.y + 0.01, e.z + 0.06);
    shade.rotation.z = 0.7;
    shade.rotation.x = -0.55;
    cyl(shade, 0, 0.01, 0, 0.088, 0.14, 0.16, sage);
    cyl(shade, 0, -0.22, 0, 0.15, 0.345, 0.34, sage);
    cyl(shade, 0, -0.398, 0, 0.339, 0.333, 0.015, cream);
    cyl(shade, 0, -0.41, 0, 0.1, 0.09, 0.025, mat(0xf4dca0));
  }
  function radio(p, x, y, z) {
    const r = group(p, x, y, z);
    r.rotation.y = -0.12;
    const veneer = mat(0x8f5538),
      face = mat(0xc2ae82);
    roundedBox(r, 0, 0.46, 0, 1.34, 0.87, 0.53, 0.07, veneer);
    roundedBox(r, 0, 0.47, 0.245, 1.24, 0.73, 0.075, 0.03, face);
    const grillTex = texture(256, 128, (c, w, h) => {
      c.fillStyle = "#c2ac7e";
      c.fillRect(0, 0, w, h);
      for (let j = 0; j < h; j += 6)
        for (let i = 0; i < w; i += 6) {
          c.fillStyle = "#5e553e";
          c.fillRect(i + (j % 12 ? 2 : 0), j, 3, 3);
        }
    });
    box(
      r,
      -0.19,
      0.49,
      0.292,
      0.74,
      0.51,
      0.015,
      new T.MeshStandardMaterial({ map: grillTex, roughness: 0.95 }),
    );
    box(r, 0.39, 0.52, 0.302, 0.21, 0.52, 0.035, black);
    for (const yy of [0.37, 0.64]) {
      const n = cyl(r, 0.39, yy, 0.337, 0.074, 0.07, 0.048, brass);
      n.rotation.x = Math.PI / 2;
    }
    for (const xx of [-0.42, 0.42])
      box(r, xx, 0.96, 0, 0.055, 0.15, 0.06, black);
    roundedBox(r, 0, 1.038, 0, 0.9, 0.065, 0.085, 0.02, black);
  }
  function pencilCup(p, x, y, z) {
    const g = group(p, x, y, z);
    cyl(g, 0, 0.17, 0, 0.14, 0.115, 0.34, mat(0x8b9b8e));
    cyl(g, 0, 0.342, 0, 0.115, 0.113, 0.005, black);
    for (let i = 0; i < 5; i++) {
      const a = i * 1.3;
      rod(
        g,
        v(Math.cos(a) * 0.05, 0.16, Math.sin(a) * 0.05),
        v(Math.cos(a) * 0.14, 0.53 + (i % 3) * 0.07, Math.sin(a) * 0.13),
        0.017,
        mat(i % 2 ? 0xb6904e : 0x4d5e4d),
      );
    }
  }
  function caseModel(parent, mode) {
    const g = group(parent),
      old = mode === "old",
      hi = mode === "new";
    const body = old
      ? new T.MeshStandardMaterial({
          color: 0xb8b8b8,
          transparent: true,
          opacity: 0.36,
          depthWrite: false,
          roughness: 0.85,
        })
      : mat(hi ? 0xf5f5f5 : 0x657a68);
    const rim = old ? body : mat(hi ? 0xacacac : 0x435749);
    const clips = old ? body : mat(hi ? 0xeeeeee : 0xc1bda5, 0.48, 0.15);
    const base = roundedBox(g, 0, 0.235, 0, 1.49, 0.44, 0.94, 0.105, body);
    roundedBox(g, 0, 0.475, 0, 1.51, 0.095, 0.955, 0.1, rim);
    roundedBox(g, 0, 0.54, 0, 1.45, 0.075, 0.9, 0.085, body);
    for (const xx of [-0.53, -0.36, 0.36, 0.53])
      roundedBox(g, xx, 0.593, 0, 0.047, 0.029, 0.68, 0.018, rim);
    for (const xx of [-0.53, 0.53])
      roundedBox(g, xx, 0.38, 0.5, 0.14, 0.2, 0.064, 0.02, clips);
    for (const xx of [-0.2, 0.2])
      box(g, xx, 0.256, 0.52, 0.055, 0.1, 0.15, rim);
    roundedBox(g, 0, 0.254, 0.605, 0.45, 0.09, 0.085, 0.025, rim);
    if (old) {
      const lines = new T.LineSegments(
        new T.EdgesGeometry(base.geometry, 22),
        new T.LineBasicMaterial({ color: 0xbfbfbf }),
      );
      base.add(lines);
    }
    return g;
  }
  function table(p) {
    const desk = group(p);
    const height = 1.48;
    for (const xx of [-2.12, 2.12]) {
      for (const zz of [-0.99, 0.99]) {
        box(desk, xx, 0.67, zz, 0.105, 1.32, 0.105, metal);
        box(desk, xx, 0.045, zz, 0.14, 0.08, 0.14, black);
      }
      box(desk, xx, 0.25, 0, 0.075, 0.08, 2.02, metal);
    }
    for (const zz of [-0.99, 0.99])
      box(desk, 0, 1.28, zz, 4.35, 0.12, 0.065, metal);
    box(desk, 0, 1.395, 0, 4.72, 0.17, 2.56, wood());
    box(desk, 0, 1.286, 0, 4.56, 0.04, 2.4, mat(0x795e43));
    lamp(desk, -1.88, height, -0.77);
    radio(desk, -0.28, height, -0.88);
    pencilCup(desk, -1.41, height, -0.52);
    book(desk, 1.59, height, 0.68, 0.83, 0.63, 0.12, 0x526856, -0.13);
    book(desk, 1.6, height + 0.13, 0.68, 0.78, 0.57, 0.1, 0xcc9c51, -0.07);
    const pen = rod(
      desk,
      v(1.3, height + 0.25, 0.66),
      v(1.83, height + 0.25, 0.78),
      0.023,
      black,
    );
    pen.castShadow = true;
    return {
      old: [-0.86, height, 0.49, 0.16],
      new: [1.38, height, -0.59, -0.14],
      object: caseModel,
      oldPin: [-1.52, height + 0.65, 0.85],
      newPin: [1.7, height + 0.67, -0.42],
      center: [0, 1.18, 0],
      span: 5.8,
      theta: 0.52,
      phi: 1.06,
    };
  }
  function chairModel(p, mode) {
    const c = group(p),
      isOld = mode === "old";
    const fabric = isOld
      ? new T.MeshStandardMaterial({
          color: 0xb8b8b8,
          opacity: 0.38,
          transparent: true,
          depthWrite: false,
        })
      : mat(mode === "new" ? 0xf5f5f5 : 0xa68a62);
    const frame = isOld ? fabric : mat(mode === "new" ? 0xdddddd : 0x8f6142);
    for (const xx of [-0.39, 0.39])
      for (const zz of [-0.34, 0.34])
        rod(c, v(xx * 1.18, 0.03, zz * 1.12), v(xx, 0.65, zz), 0.045, frame);
    roundedBox(c, 0, 0.62, 0, 1.02, 0.22, 0.86, 0.12, fabric);
    for (const xx of [-0.4, 0.4])
      rod(c, v(xx, 0.57, -0.32), v(xx, 1.24, -0.48), 0.048, frame);
    const back = roundedBox(c, 0, 1.11, -0.43, 0.99, 0.49, 0.17, 0.085, fabric);
    back.rotation.x = -0.16;
    for (const xx of [-0.55, 0.55]) {
      rod(c, v(xx, 0.61, 0.2), v(xx, 0.9, 0.22), 0.032, frame);
      roundedBox(c, xx, 0.9, 0.015, 0.095, 0.085, 0.65, 0.035, frame);
    }
    return c;
  }
  function room(p) {
    const lightwall = mat(0xc5c6aa),
      trim = mat(0xd9d7bc);
    box(p, 0, 0.0, 0, 5.6, 0.15, 4.4, wood());
    box(p, -2.74, 1.34, 0, 0.12, 2.64, 4.4, lightwall);
    // Open window formed by four wall panels so the opening remains three dimensional.
    box(p, 0, 0.47, -2.14, 5.59, 0.81, 0.12, lightwall);
    box(p, 0, 2.49, -2.14, 5.59, 0.38, 0.12, lightwall);
    box(p, -1.39, 1.59, -2.14, 2.81, 1.43, 0.12, lightwall);
    box(p, 2.29, 1.59, -2.14, 1.02, 1.43, 0.12, lightwall);
    const glass = mat(0x95afb0, 0.36, 0.12);
    box(p, 0.88, 1.58, -2.17, 1.82, 1.46, 0.03, glass);
    for (const xx of [-0.04, 0.87, 1.79])
      box(p, xx, 1.6, -2.055, 0.055, 1.5, 0.085, trim);
    for (const yy of [0.865, 1.55, 2.32])
      box(p, 0.875, yy, -2.055, 1.87, 0.052, 0.085, trim);
    box(p, 0.875, 0.85, -2.01, 2.03, 0.085, 0.19, trim);
    box(p, -2.65, 0.15, 0, 0.06, 0.14, 4.28, trim);
    box(p, 0, 0.15, -2.055, 5.5, 0.14, 0.05, trim);
    const rug = mat(0xa49c77);
    roundedBox(p, 0.2, 0.087, 0.45, 3.58, 0.035, 2.44, 0.08, rug);
    for (let i = 0; i < 7; i++)
      for (const sign of [-1, 1])
        box(
          p,
          0.2 + sign * (1.66 - i * 0.045),
          0.109,
          0.45,
          0.014,
          0.008,
          2.31,
          mat(0xd0bc93),
        );
    for (const xx of [-1.9, -0.65])
      for (const zz of [-1.77, -1.14])
        box(p, xx, 0.17, zz, 0.06, 0.2, 0.06, black);
    box(p, -1.28, 0.53, -1.45, 1.57, 0.57, 0.77, wood());
    for (const xx of [-1.65, -0.91]) {
      box(p, xx, 0.54, -1.054, 0.68, 0.48, 0.045, mat(0x82917a));
      box(p, xx + 0.23, 0.56, -1.018, 0.04, 0.12, 0.045, brass);
    }
    book(p, -1.63, 0.82, -1.4, 0.48, 0.35, 0.09, 0xc1aa6c);
    book(p, -1.63, 0.915, -1.4, 0.46, 0.35, 0.07, 0x718470, 0.08);
    cyl(p, -0.89, 0.99, -1.48, 0.16, 0.12, 0.3, mat(0x975f4b));
    for (let i = 0; i < 10; i++) {
      const a = i * 2.39,
        leaf = mesh(
          p,
          new T.SphereGeometry(1, 9, 7),
          mat(i % 2 ? 0x637b47 : 0x82985c),
          -0.89 + Math.cos(a) * 0.11,
          1.22 + (i % 3) * 0.06,
          -1.48 + Math.sin(a) * 0.11,
        );
      leaf.scale.set(0.07, 0.23, 0.095);
      leaf.rotation.z = Math.cos(a) * 0.7;
      leaf.rotation.x = Math.sin(a) * 0.7;
    }
    box(p, -2.65, 1.75, -0.15, 0.09, 0.94, 0.74, mat(0x735b42));
    box(p, -2.592, 1.75, -0.15, 0.03, 0.82, 0.62, cream);
    box(p, -2.568, 1.72, -0.16, 0.02, 0.39, 0.37, mat(0xa8654a));
    box(p, -2.558, 1.88, -0.03, 0.02, 0.17, 0.13, mat(0x8a9d7b));
    cyl(p, 1.89, 0.38, -1.52, 0.07, 0.09, 0.6, black);
    cyl(p, 1.89, 0.73, -1.52, 0.41, 0.4, 0.09, wood());
    return {
      old: [-0.72, 0.12, 0.62, 0.3],
      new: [1.04, 0.12, -0.37, -0.33],
      object: chairModel,
      oldPin: [-1.24, 1.25, 0.91],
      newPin: [1.35, 1.5, -0.24],
      center: [0, 1.05, -0.03],
      span: 6.65,
      theta: 0.58,
      phi: 1.03,
    };
  }
  function make(id) {
    const root = new T.Group();
    const settings = (id === "room" ? room : table)(root);
    const objects = {};
    for (const [key, location, style] of [
      ["before", "old", "plain"],
      ["after", "new", "plain"],
      ["removed", "old", "old"],
      ["added", "new", "new"],
    ]) {
      const g = settings.object(root, style),
        pos = settings[location];
      g.position.set(...pos.slice(0, 3));
      g.rotation.y = pos[3];
      objects[key] = g;
    }
    return { root, objects, ...settings };
  }
  return { make };
})();
