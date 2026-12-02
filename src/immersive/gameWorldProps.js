// Open-world 5km satellite game-space prop systems:
// - Living OSM-aligned moving vehicles & curb-parked cars (GPU InstancedMesh)
// - Authentic Chinese urban glass-canopy bus stop shelters
// - Lush 3D park shrubs & hedges placed inside real OSM greens polygons
// - Chinese white steel arterial road guardrails
// - Click-on-ground 3D walk-target reticle
// - Lightweight radar minimap vector extractor

import * as T from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";

const TUNNEL_RE = /(隧道|地道|地下通道|地下车库|匝道)/;

export function isSurfaceRoad(rd) {
  if (!rd || !Array.isArray(rd.p) || rd.p.length < 2) return false;
  if (rd.n && TUNNEL_RE.test(rd.n)) return false;
  return true;
}

/**
 * Authentic Chinese urban bus shelter (候车亭):
 * galvanized posts, overhanging canopy, tinted glass back wall, wooden bench & crisp route signboard.
 */
export function createBusShelterMesh(name, sub, x, y, z) {
  const group = new T.Group();
  group.position.set(x, y, z);

  const frameMat = new T.MeshStandardMaterial({
    color: 0x3b4852,
    metalness: 0.55,
    roughness: 0.42,
  });
  const roofMat = new T.MeshStandardMaterial({
    color: 0x2a3b47,
    metalness: 0.45,
    roughness: 0.35,
  });
  const glassMat = new T.MeshStandardMaterial({
    color: 0x8bbad4,
    transparent: true,
    opacity: 0.36,
    roughness: 0.12,
    metalness: 0.2,
    side: T.DoubleSide,
  });
  const benchMat = new T.MeshStandardMaterial({
    color: 0x8c5f3c,
    roughness: 0.78,
  });

  // Two side columns + overhanging canopy roof
  const postL = new T.Mesh(new T.CylinderGeometry(0.06, 0.065, 2.7, 8), frameMat);
  postL.position.set(-1.65, 1.35, -0.45);
  const postR = new T.Mesh(new T.CylinderGeometry(0.06, 0.065, 2.7, 8), frameMat);
  postR.position.set(1.65, 1.35, -0.45);
  const roof = new T.Mesh(new T.BoxGeometry(3.85, 0.12, 1.55), roofMat);
  roof.position.set(0, 2.72, 0.08);
  const backGlass = new T.Mesh(new T.PlaneGeometry(3.2, 2.1), glassMat);
  backGlass.position.set(0, 1.42, -0.45);
  const bench = new T.Mesh(new T.BoxGeometry(2.1, 0.09, 0.42), benchMat);
  bench.position.set(-0.35, 0.48, -0.18);
  const benchLegL = new T.Mesh(new T.BoxGeometry(0.08, 0.46, 0.36), frameMat);
  benchLegL.position.set(-1.15, 0.23, -0.18);
  const benchLegR = new T.Mesh(new T.BoxGeometry(0.08, 0.46, 0.36), frameMat);
  benchLegR.position.set(0.45, 0.23, -0.18);

  group.add(postL, postR, roof, backGlass, bench, benchLegL, benchLegR);

  // Illuminated transit-blue bus route lightbox signboard
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 256;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 512, 256);
  ctx.fillStyle = "#1264a3";
  ctx.fillRect(0, 0, 512, 72);
  ctx.strokeStyle = "#1264a3";
  ctx.lineWidth = 10;
  ctx.strokeRect(5, 5, 502, 246);

  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 32px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("公交候车亭 · BUS", 256, 37);

  ctx.fillStyle = "#132230";
  ctx.font = "bold 44px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
  ctx.fillText((name || "公交站").slice(0, 11), 256, 134, 470);

  if (sub) {
    ctx.fillStyle = "#145d96";
    ctx.font = "bold 28px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
    ctx.fillText(sub.slice(0, 26), 256, 204, 470);
  }

  const tex = new T.CanvasTexture(canvas);
  tex.colorSpace = T.SRGBColorSpace;
  const board = new T.Mesh(
    new T.BoxGeometry(1.75, 0.88, 0.14),
    new T.MeshBasicMaterial({ map: tex }),
  );
  board.position.set(0, 3.16, 0.12);
  group.add(board);

  group.userData = { tex, board };
  return group;
}

/**
 * Sculpted realistic 3D sedan/SUV & transit vehicle geometry builders (instanced for 60fps).
 * Features raked windshield/rear glass, painted roof cap, wheel arches & grounded drop shadow.
 */
function buildCarGeometries() {
  // Lower sculpted body chassis (4.35m long along +Z, 1.78m wide)
  const lower = new T.BoxGeometry(1.76, 0.50, 4.32).translate(0, 0.48, 0);
  // Tapered hood & trunk decks
  const hood = new T.BoxGeometry(1.68, 0.16, 1.18).rotateX(0.08).translate(0, 0.72, 1.42);
  const trunk = new T.BoxGeometry(1.66, 0.15, 0.86).rotateX(-0.06).translate(0, 0.74, -1.56);
  // Painted roof cap & C-pillars above the glass greenhouse (prevents dark solid-block silhouette!)
  const roofCap = new T.BoxGeometry(1.38, 0.09, 1.72).translate(0, 1.33, -0.14);
  const cPillarL = new T.BoxGeometry(0.10, 0.42, 0.36).rotateX(0.42).translate(-0.67, 1.06, -0.96);
  const cPillarR = new T.BoxGeometry(0.10, 0.42, 0.36).rotateX(0.42).translate(0.67, 1.06, -0.96);
  const bodyParts = [lower, hood, trunk, roofCap, cPillarL, cPillarR].map((g) => g.toNonIndexed());
  [lower, hood, trunk, roofCap, cPillarL, cPillarR].forEach((g) => g.dispose());
  const bodyGeo = mergeGeometries(bodyParts, false);
  bodyParts.forEach((g) => g.dispose());

  // Sloped dark tinted glass greenhouse + 4 tires + soft under-chassis shadow skirt
  const cabinCore = new T.BoxGeometry(1.44, 0.42, 1.66).translate(0, 1.06, -0.12);
  const windshield = new T.BoxGeometry(1.40, 0.44, 0.56).rotateX(-0.52).translate(0, 1.01, 0.78);
  const rearGlass = new T.BoxGeometry(1.38, 0.40, 0.48).rotateX(0.46).translate(0, 1.02, -0.98);
  const shadowPlate = new T.BoxGeometry(1.82, 0.03, 4.42).translate(0, 0.04, 0);
  const wheels = [
    [-0.84, 0.30, 1.32],
    [0.84, 0.30, 1.32],
    [-0.84, 0.30, -1.32],
    [0.84, 0.30, -1.32],
  ].map(([wx, wy, wz]) => {
    const w = new T.CylinderGeometry(0.30, 0.30, 0.22, 10);
    w.rotateZ(Math.PI / 2);
    w.translate(wx, wy, wz);
    return w;
  });
  const darkParts = [cabinCore, windshield, rearGlass, shadowPlate, ...wheels].map((g) =>
    g.toNonIndexed(),
  );
  [cabinCore, windshield, rearGlass, shadowPlate, ...wheels].forEach((g) => g.dispose());
  const trimGeo = mergeGeometries(darkParts, false);
  darkParts.forEach((g) => g.dispose());

  // Front headlights & rear brake lights
  const hlL = new T.BoxGeometry(0.30, 0.11, 0.08).translate(-0.60, 0.58, 2.16);
  const hlR = new T.BoxGeometry(0.30, 0.11, 0.08).translate(0.60, 0.58, 2.16);
  const headGeo = mergeGeometries([hlL.toNonIndexed(), hlR.toNonIndexed()], false);
  hlL.dispose();
  hlR.dispose();

  const tlL = new T.BoxGeometry(0.34, 0.11, 0.08).translate(-0.58, 0.62, -2.16);
  const tlR = new T.BoxGeometry(0.34, 0.11, 0.08).translate(0.58, 0.62, -2.16);
  const tailGeo = mergeGeometries([tlL.toNonIndexed(), tlR.toNonIndexed()], false);
  tlL.dispose();
  tlR.dispose();

  return { bodyGeo, trimGeo, headGeo, tailGeo };
}

const CAR_COLORS = [
  0xeef1f3, // pearl white
  0xcdd4d9, // silver metallic
  0x46505a, // graphite slate
  0x2f4154, // deep slate blue
  0x78828a, // titanium grey
  0x873833, // muted burgundy
  0xc2b7a0, // warm champagne
  0x4a7862, // muted city transit green
];

/**
 * Living 5km open-world street traffic & parked vehicles along real OSM roads.
 */
export function createLivingTrafficSystem(ground) {
  const MAX_CARS = 96;
  const geos = buildCarGeometries();
  const bodyMat = new T.MeshStandardMaterial({ roughness: 0.34, metalness: 0.42 });
  const trimMat = new T.MeshStandardMaterial({ color: 0x1e252b, roughness: 0.28, metalness: 0.5 });
  const headMat = new T.MeshBasicMaterial({ color: 0xfff5cf });
  const tailMat = new T.MeshBasicMaterial({ color: 0xe6352b });

  const bodyMesh = new T.InstancedMesh(geos.bodyGeo, bodyMat, MAX_CARS);
  const trimMesh = new T.InstancedMesh(geos.trimGeo, trimMat, MAX_CARS);
  const headMesh = new T.InstancedMesh(geos.headGeo, headMat, MAX_CARS);
  const tailMesh = new T.InstancedMesh(geos.tailGeo, tailMat, MAX_CARS);
  bodyMesh.count = 0;
  trimMesh.count = 0;
  headMesh.count = 0;
  tailMesh.count = 0;
  bodyMesh.frustumCulled = false;
  trimMesh.frustumCulled = false;
  headMesh.frustumCulled = false;
  tailMesh.frustumCulled = false;

  const group = new T.Group();
  group.add(bodyMesh, trimMesh, headMesh, tailMesh);

  let movingAgents = [];
  let parkedCount = 0;
  let lastBuildX = Infinity;
  let lastBuildZ = Infinity;
  const dummy = new T.Object3D();
  const col = new T.Color();

  function samplePolyline(pts, cum, d) {
    const total = cum[cum.length - 1] || 1;
    const clamped = ((d % total) + total) % total;
    let i = 1;
    while (i < cum.length - 1 && cum[i] < clamped) i++;
    const segLen = Math.max(0.01, cum[i] - cum[i - 1]);
    const t = (clamped - cum[i - 1]) / segLen;
    const ax = pts[i - 1][0],
      az = pts[i - 1][1];
    const bx = pts[i][0],
      bz = pts[i][1];
    const dx = bx - ax,
      dz = bz - az;
    const len = Math.hypot(dx, dz) || 1;
    return {
      x: ax + dx * t,
      z: az + dz * t,
      dirX: dx / len,
      dirZ: dz / len,
    };
  }

  function rebuildAround(roadLists, px, pz, force = false) {
    if (!force && Math.hypot(px - lastBuildX, pz - lastBuildZ) < 160) return;
    lastBuildX = px;
    lastBuildZ = pz;

    const arterialTracks = [];
    const parkedSpots = [];

    for (const roads of roadLists) {
      for (const rd of roads) {
        if (!isSurfaceRoad(rd)) continue;
        const pts = rd.p;
        const mid = pts[Math.floor(pts.length / 2)];
        const dCenter = Math.hypot(mid[0] - px, mid[1] - pz);
        if (dCenter > 680) continue;

        if (rd.c <= 1 && (rd.w || 8) >= 7.5) {
          const cum = [0];
          for (let i = 1; i < pts.length; i++) {
            cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
          }
          const total = cum[cum.length - 1];
          if (total >= 55) {
            arterialTracks.push({ pts, cum, total, w: rd.w || 10, d: dCenter });
          }
        } else if ((rd.c === 2 || rd.c === 3) && dCenter < 420 && parkedSpots.length < 48) {
          for (let i = 0; i < pts.length - 1 && parkedSpots.length < 48; i++) {
            const [ax, az] = pts[i],
              [bx, bz] = pts[i + 1];
            const seg = Math.hypot(bx - ax, bz - az);
            if (seg < 22) continue;
            const dx = (bx - ax) / seg,
              dz = (bz - az) / seg;
            // Right-hand curb edge offset
            const rx = -dz,
              rz = dx;
            const curbOff = Math.max(1.8, (rd.w || 6) * 0.34);
            const t = 0.3 + ((i * 37) % 10) * 0.04;
            const cx = ax + (bx - ax) * t + rx * curbOff;
            const cz = az + (bz - az) * t + rz * curbOff;
            if (Math.hypot(cx - px, cz - pz) < 12) continue;
            parkedSpots.push({
              x: cx,
              z: cz,
              yaw: Math.atan2(dx, dz),
              colorIdx: Math.abs(Math.floor(cx * 3 + cz * 7)) % CAR_COLORS.length,
            });
          }
        }
      }
    }

    arterialTracks.sort((a, b) => a.d - b.d);
    movingAgents = [];
    const maxMoving = Math.min(48, MAX_CARS - parkedSpots.length);

    for (const tr of arterialTracks.slice(0, 20)) {
      const carsOnRoad = Math.min(3, Math.max(1, Math.floor(tr.total / 95)));
      for (let k = 0; k < carsOnRoad && movingAgents.length < maxMoving; k++) {
        const dirSign = k % 2 === 0 ? 1 : -1;
        const isBus = movingAgents.length % 7 === 0 && tr.w >= 9;
        movingAgents.push({
          pts: tr.pts,
          cum: tr.cum,
          total: tr.total,
          laneOff: Math.min(3.4, Math.max(1.75, tr.w * 0.20)) * dirSign,
          dirSign,
          dist: ((k + 0.35) / carsOnRoad) * tr.total,
          speed: isBus ? 6.8 : 8.5 + ((movingAgents.length * 13) % 5) * 0.85,
          isBus,
          colorIdx: isBus ? 7 : (movingAgents.length * 3 + k) % (CAR_COLORS.length - 1),
        });
      }
    }

    // Write static parked vehicles into trailing slots [movingAgents.length .. totalCount)
    parkedCount = Math.min(parkedSpots.length, MAX_CARS - movingAgents.length);
    const totalCount = movingAgents.length + parkedCount;
    bodyMesh.count = totalCount;
    trimMesh.count = totalCount;
    headMesh.count = totalCount;
    tailMesh.count = totalCount;

    for (let i = 0; i < movingAgents.length; i++) {
      col.setHex(CAR_COLORS[movingAgents[i].colorIdx]);
      bodyMesh.setColorAt(i, col);
    }
    for (let j = 0; j < parkedCount; j++) {
      const sp = parkedSpots[j];
      const idx = movingAgents.length + j;
      const gy = ground(sp.x, sp.z) + 0.08;
      dummy.position.set(sp.x, gy, sp.z);
      dummy.rotation.set(0, sp.yaw, 0);
      dummy.scale.set(0.95, 0.95, 0.95);
      dummy.updateMatrix();
      bodyMesh.setMatrixAt(idx, dummy.matrix);
      trimMesh.setMatrixAt(idx, dummy.matrix);
      headMesh.setMatrixAt(idx, dummy.matrix);
      tailMesh.setMatrixAt(idx, dummy.matrix);
      col.setHex(CAR_COLORS[sp.colorIdx]);
      bodyMesh.setColorAt(idx, col);
    }
    if (bodyMesh.instanceColor) bodyMesh.instanceColor.needsUpdate = true;
    update(0.016, 0, px, pz);
  }

  function update(dt, nightMix = 0, camX = Infinity, camZ = Infinity) {
    if (!movingAgents.length) return;
    headMat.color.setHex(nightMix > 0.25 ? 0xfff8d6 : 0xeef3f6);
    tailMat.color.setHex(nightMix > 0.25 ? 0xff2f24 : 0xc4342b);

    for (let i = 0; i < movingAgents.length; i++) {
      const a = movingAgents[i];
      a.dist = (a.dist + a.dirSign * a.speed * dt + a.total) % a.total;
      const s = samplePolyline(a.pts, a.cum, a.dist);
      // China right-hand driving lane offset
      const rx = -s.dirZ,
        rz = s.dirX;
      const wx = s.x + rx * a.laneOff;
      const wz = s.z + rz * a.laneOff;
      // Keep moving vehicles from clipping right in front of the pedestrian camera
      const nearCam = Math.hypot(wx - camX, wz - camZ) < 8.5;
      const gy = ground(wx, wz) + 0.09;
      const yaw = Math.atan2(s.dirX * a.dirSign, s.dirZ * a.dirSign);

      dummy.position.set(wx, nearCam ? gy - 40 : gy, wz);
      dummy.rotation.set(0, yaw, 0);
      if (nearCam) dummy.scale.set(0.001, 0.001, 0.001);
      else if (a.isBus) dummy.scale.set(1.22, 1.48, 1.95);
      else dummy.scale.set(1.0, 1.0, 1.0);
      dummy.updateMatrix();
      bodyMesh.setMatrixAt(i, dummy.matrix);
      trimMesh.setMatrixAt(i, dummy.matrix);
      headMesh.setMatrixAt(i, dummy.matrix);
      tailMesh.setMatrixAt(i, dummy.matrix);
    }
    bodyMesh.instanceMatrix.needsUpdate = true;
    trimMesh.instanceMatrix.needsUpdate = true;
    headMesh.instanceMatrix.needsUpdate = true;
    tailMesh.instanceMatrix.needsUpdate = true;
  }

  function dispose() {
    geos.bodyGeo.dispose();
    geos.trimGeo.dispose();
    geos.headGeo.dispose();
    geos.tailGeo.dispose();
    bodyMat.dispose();
    trimMat.dispose();
    headMat.dispose();
    tailMat.dispose();
  }

  return { group, bodyMesh, rebuildAround, update, dispose };
}

/**
 * Crisp Chinese white urban steel road median guardrails along wide arterials (机非/中央护栏).
 */
export function buildGuardrailMesh(arterials, ground) {
  const segGeo = new T.BoxGeometry(0.11, 0.78, 3.6).translate(0, 0.48, 0);
  const transforms = [];
  for (const rd of arterials) {
    if (!isSurfaceRoad(rd) || (rd.w || 8) < 11) continue;
    const pts = rd.p;
    let acc = 0;
    for (let i = 1; i < pts.length && transforms.length < 320; i++) {
      const [ax, az] = pts[i - 1],
        [bx, bz] = pts[i];
      const seg = Math.hypot(bx - ax, bz - az);
      if (seg < 10) continue;
      const dx = (bx - ax) / seg,
        dz = (bz - az) / seg;
      const yaw = Math.atan2(dx, dz);
      let d = 5.5 - acc;
      while (d < seg - 4 && transforms.length < 320) {
        const t = d / seg;
        const gx = ax + (bx - ax) * t;
        const gz = az + (bz - az) * t;
        transforms.push([gx, ground(gx, gz) + 0.09, gz, yaw]);
        d += 5.5;
      }
      acc = (acc + seg) % 5.5;
    }
  }
  if (!transforms.length) {
    segGeo.dispose();
    return null;
  }
  const mat = new T.MeshStandardMaterial({
    color: 0xf1f4f6,
    roughness: 0.48,
    metalness: 0.3,
  });
  const mesh = new T.InstancedMesh(segGeo, mat, transforms.length);
  const dummy = new T.Object3D();
  for (let i = 0; i < transforms.length; i++) {
    const [x, y, z, yaw] = transforms[i];
    dummy.position.set(x, y, z);
    dummy.rotation.set(0, yaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  }
  mesh.instanceMatrix.needsUpdate = true;
  return { mesh, disposables: [mesh, segGeo, mat] };
}

/**
 * Lush 3D evergreen shrubs & park hedge clusters populated from real OSM greens polygons.
 */
export function buildParkShrubsMesh(greens, ground) {
  const spots = [];
  for (const poly of greens || []) {
    if (!Array.isArray(poly) || poly.length < 3) continue;
    // Place decorative shrubs along perimeter edges of parks/residential lawns
    for (let i = 0; i < poly.length && spots.length < 260; i += 2) {
      const [ax, az] = poly[i];
      const [bx, bz] = poly[(i + 1) % poly.length];
      const seg = Math.hypot(bx - ax, bz - az);
      if (seg < 6) continue;
      const steps = Math.min(4, Math.floor(seg / 9));
      for (let s = 1; s <= steps && spots.length < 260; s++) {
        const t = s / (steps + 1);
        spots.push([ax + (bx - ax) * t, az + (bz - az) * t]);
      }
    }
  }
  if (!spots.length) return null;

  const s1 = new T.IcosahedronGeometry(0.95, 1).scale(1.25, 0.72, 1.15).translate(0, 0.56, 0);
  const s2 = new T.IcosahedronGeometry(0.68, 1).scale(1.15, 0.65, 1.1).translate(0.65, 0.42, 0.35);
  const parts = [s1.toNonIndexed(), s2.toNonIndexed()];
  s1.dispose();
  s2.dispose();
  const geo = mergeGeometries(parts, false);
  parts.forEach((p) => p.dispose());

  const mat = new T.MeshLambertMaterial({ color: 0xffffff });
  const mesh = new T.InstancedMesh(geo, mat, spots.length);
  const dummy = new T.Object3D();
  const tint = new T.Color();
  for (let i = 0; i < spots.length; i++) {
    const [sx, sz] = spots[i];
    const seed = Math.abs(Math.sin(sx * 17.1 + sz * 53.7) * 43758.5) % 1;
    dummy.position.set(sx, ground(sx, sz) + 0.04, sz);
    dummy.rotation.set(0, seed * Math.PI * 2, 0);
    const sc = 0.72 + seed * 0.58;
    dummy.scale.set(sc, sc * (0.80 + seed * 0.28), sc);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
    tint.setHSL(0.27 + (seed - 0.5) * 0.05, 0.26, 0.21 + seed * 0.10, T.SRGBColorSpace);
    mesh.setColorAt(i, tint);
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  return { mesh, disposables: [mesh, geo, mat] };
}

/**
 * Click-on-ground 3D emerald target reticle beacon for intuitive senior click-to-walk teleporting.
 */
export function createWalkTargetReticle() {
  const group = new T.Group();
  group.visible = false;

  const ringOuter = new T.Mesh(
    new T.RingGeometry(1.1, 1.48, 28).rotateX(-Math.PI / 2),
    new T.MeshBasicMaterial({
      color: 0x26c477,
      transparent: true,
      opacity: 0.9,
      side: T.DoubleSide,
      depthWrite: false,
    }),
  );
  ringOuter.position.y = 0.46;

  const ringInner = new T.Mesh(
    new T.RingGeometry(0.35, 0.65, 24).rotateX(-Math.PI / 2),
    new T.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.92,
      side: T.DoubleSide,
      depthWrite: false,
    }),
  );
  ringInner.position.y = 0.48;

  const pillar = new T.Mesh(
    new T.CylinderGeometry(0.06, 0.06, 2.4, 8).translate(0, 1.6, 0),
    new T.MeshBasicMaterial({
      color: 0x5be39c,
      transparent: true,
      opacity: 0.65,
      depthWrite: false,
    }),
  );

  group.add(ringOuter, ringInner, pillar);

  function pulse(timeSec) {
    if (!group.visible) return;
    const s = 0.92 + Math.sin(timeSec * 5.2) * 0.14;
    ringOuter.scale.set(s, 1, s);
    ringInner.scale.set(1.06 - (s - 0.92), 1, 1.06 - (s - 0.92));
  }

  function dispose() {
    group.traverse((o) => {
      o.geometry?.dispose?.();
      o.material?.dispose?.();
    });
  }

  return { group, pulse, dispose };
}

/**
 * Lightweight vector snapshot around player for the live open-world radar minimap canvas.
 */
export function extractMinimapData(chunkDataMap, px, pz, localRoute, rangeM = 320) {
  const roads = [];
  const waters = [];
  const greens = [];
  const r2 = (rangeM + 80) ** 2;

  for (const data of chunkDataMap.values()) {
    for (const rd of data.roads || []) {
      if (!isSurfaceRoad(rd) || rd.c >= 4) continue;
      const pts = rd.p;
      const mid = pts[Math.floor(pts.length / 2)];
      if ((mid[0] - px) ** 2 + (mid[1] - pz) ** 2 > r2) continue;
      roads.push({
        c: rd.c,
        w: rd.w || 6,
        p: pts.filter((_, idx) => idx === 0 || idx === pts.length - 1 || idx % 2 === 0),
      });
      if (roads.length >= 160) break;
    }
    for (const wt of data.water || []) {
      if (!wt?.length || waters.length >= 24) continue;
      const m = wt[0];
      if ((m[0] - px) ** 2 + (m[1] - pz) ** 2 > r2 * 2) continue;
      waters.push(wt);
    }
    for (const gr of data.greens || []) {
      if (!gr?.length || greens.length >= 40) continue;
      const m = gr[0];
      if ((m[0] - px) ** 2 + (m[1] - pz) ** 2 > r2) continue;
      greens.push(gr);
    }
  }

  const route =
    Array.isArray(localRoute) && localRoute.length >= 2
      ? localRoute.map((pt) => [pt.x, pt.z])
      : [];

  return { px, pz, rangeM, roads, waters, greens, route };
}
