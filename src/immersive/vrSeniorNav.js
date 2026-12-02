// Senior-oriented 3D VR real-scene spatial signage & navigation arrow engine:
// 1. Physical 3D storefront signboards (门头店招) & 3D building number plaques (实体楼栋门幢牌) in the streetscape
// 2. Animated 3D road-surface navigation chevron carpet (路面流动导航箭头) + sculpted 3D raised arrows + turn signposts
// 3. Instant local street-network pedestrian router (Dijkstra over real OSM surface roads) + landmark-referenced senior guidance

import * as T from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { isSurfaceRoad } from "./gameWorldProps.js";

const SHOP_PALETTES = {
  pharmacy: { header: "#126b49", border: "#126b49", badge: "医药健康", accent: "#126b49" },
  hospital: { header: "#9e2824", border: "#9e2824", badge: "医疗门诊", accent: "#9e2824" },
  market: { header: "#9c3621", border: "#9c3621", badge: "生鲜超市", accent: "#8c2f1c" },
  food: { header: "#945217", border: "#945217", badge: "餐饮美食", accent: "#854812" },
  bank: { header: "#174b82", border: "#174b82", badge: "银行便民", accent: "#174b82" },
  shop: { header: "#5e432d", border: "#5e432d", badge: "沿街店铺", accent: "#523925" },
};

const BUILDING_PALETTES = {
  civic: { header: "#822724", border: "#822724", badge: "社区居委" },
  gate: { header: "#165c52", border: "#165c52", badge: "小区出入口" },
  compound: { header: "#6b4c24", border: "#6b4c24", badge: "住宅小区" },
  school: { header: "#2b4578", border: "#2b4578", badge: "学校园区" },
  building: { header: "#16487d", border: "#16487d", badge: "楼栋门牌" },
};

const postMatShared = new T.MeshStandardMaterial({
  color: 0x3b4248,
  metalness: 0.45,
  roughness: 0.48,
});

/**
 * Physical 3D street-level storefront signboard (门头立式招牌) placed directly in the VR scene.
 */
export function createStorefrontSignMesh(poi, x, groundY, z) {
  const group = new T.Group();
  group.position.set(x, groundY, z);

  const pal = SHOP_PALETTES[poi.type] || SHOP_PALETTES.shop;
  const postL = new T.Mesh(new T.CylinderGeometry(0.055, 0.068, 3.25, 7), postMatShared);
  postL.position.set(-0.98, 1.62, 0);
  const postR = new T.Mesh(new T.CylinderGeometry(0.055, 0.068, 3.25, 7), postMatShared);
  postR.position.set(0.98, 1.62, 0);
  group.add(postL, postR);

  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 240;
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = "#fcfaf5";
  ctx.fillRect(0, 0, 512, 240);
  ctx.fillStyle = pal.header;
  ctx.fillRect(0, 0, 512, 66);
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 10;
  ctx.strokeRect(5, 5, 502, 230);

  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 30px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const catText = poi.label || pal.badge;
  ctx.fillText(`沿街店铺 · ${catText}`, 256, 34, 476);

  ctx.fillStyle = "#141c22";
  ctx.font = "bold 50px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
  ctx.fillText((poi.name || "便民商铺").slice(0, 11), 256, 128, 476);

  const subText = (poi.sub || poi.address || catText || "").replace(" · 点此标楼号", "");
  if (subText) {
    ctx.fillStyle = pal.accent;
    ctx.font = "bold 28px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
    ctx.fillText(subText.slice(0, 20), 256, 194, 476);
  }

  const tex = new T.CanvasTexture(canvas);
  tex.colorSpace = T.SRGBColorSpace;
  tex.anisotropy = 8;
  const board = new T.Mesh(
    new T.BoxGeometry(2.68, 1.22, 0.11),
    new T.MeshBasicMaterial({ map: tex }),
  );
  board.position.set(0, 3.22, 0);
  group.add(board);

  group.userData = {
    tex,
    board,
    ownGeos: [postL.geometry, postR.geometry, board.geometry],
    ownMats: [board.material],
  };
  return group;
}

/**
 * Physical 3D eye-level residential/commercial building number plaque (实体楼栋门幢牌) in the VR scene.
 */
export function createBuildingPlaqueMesh(poi, x, groundY, z) {
  const group = new T.Group();
  group.position.set(x, groundY, z);

  const pal = BUILDING_PALETTES[poi.type] || BUILDING_PALETTES.building;
  const pole = new T.Mesh(new T.CylinderGeometry(0.058, 0.07, 3.65, 7), postMatShared);
  pole.position.set(0, 1.82, 0);
  group.add(pole);

  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 240;
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = "#f9fbfd";
  ctx.fillRect(0, 0, 512, 240);
  ctx.fillStyle = pal.header;
  ctx.fillRect(0, 0, 512, 66);
  ctx.strokeStyle = pal.border;
  ctx.lineWidth = 10;
  ctx.strokeRect(5, 5, 502, 230);

  const cleanSub = (poi.sub || "").replace(" · 点此标楼号", "").trim();
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 29px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(cleanSub ? cleanSub.slice(0, 16) : pal.badge, 256, 34, 474);

  ctx.fillStyle = "#0e2036";
  ctx.font = "bold 54px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
  ctx.fillText((poi.name || "建筑楼栋").slice(0, 10), 256, 134, 474);

  ctx.fillStyle = "#3b526b";
  ctx.font = "bold 26px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
  ctx.fillText(poi.label || pal.badge, 256, 196, 474);

  const tex = new T.CanvasTexture(canvas);
  tex.colorSpace = T.SRGBColorSpace;
  tex.anisotropy = 8;
  const board = new T.Mesh(
    new T.BoxGeometry(2.42, 1.12, 0.1),
    new T.MeshBasicMaterial({ map: tex }),
  );
  board.position.set(0, 3.58, 0);
  group.add(board);

  group.userData = {
    tex,
    board,
    ownGeos: [pole.geometry, board.geometry],
    ownMats: [board.material],
  };
  return group;
}

export function disposeSpatialSignMesh(meshGroup) {
  if (!meshGroup) return;
  meshGroup.userData?.tex?.dispose?.();
  for (const g of meshGroup.userData?.ownGeos || []) g?.dispose?.();
  for (const m of meshGroup.userData?.ownMats || []) m?.dispose?.();
}

const FASCIA_BG = {
  red: "#b22822",
  green: "#146e42",
  blue: "#1b4e84",
  ochre: "#a95c1c",
};

const FASCIA_CAT_LABEL = {
  pharmacy: "药房",
  market: "超市",
  food: "餐饮",
  bank: "银行",
  shop: "商铺",
};

/**
 * Crisp flush-mounted 3D Chinese storefront signboard (实体门头招牌) attached flat onto a Blender 3D shop fascia box.
 * Never billboard-spins; aligned strictly to the road-facing shop facade (`shop.yaw`).
 */
export function createShopFasciaSignMesh(shop) {
  const group = new T.Group();
  const fd = Number.isFinite(shop.fd) ? shop.fd : 2.5;
  const fx = Number.isFinite(shop.fx) ? shop.fx : 0;
  const fz = Number.isFinite(shop.fz) ? shop.fz : 1;
  const baseH = Number.isFinite(shop.h) ? shop.h : 3.82;
  group.position.set(
    shop.x + fx * (fd + 0.038),
    shop.y + baseH - 0.48,
    shop.z + fz * (fd + 0.038),
  );
  group.rotation.y = Number.isFinite(shop.yaw) ? shop.yaw : Math.atan2(fx, fz);

  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext("2d");

  const isYangguang = String(shop.n || "").includes("阳光超市");
  const bg = isYangguang ? "#34526e" : FASCIA_BG[shop.pal] || FASCIA_BG.ochre;
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 512, 128);

  // Subtle architectural header trim border
  ctx.strokeStyle = "rgba(255,255,255,0.48)";
  ctx.lineWidth = 4;
  ctx.strokeRect(5, 5, 502, 118);

  // Small high-contrast left category tag pill
  const catTag = FASCIA_CAT_LABEL[shop.cat] || "商铺";
  ctx.fillStyle = "rgba(0,0,0,0.22)";
  ctx.fillRect(14, 34, 72, 60);
  ctx.fillStyle = "#fff4cf";
  ctx.font = "bold 26px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(catTag, 50, 64);

  // Main bold readable Chinese shop name
  const title = String(shop.n || "沿街商铺").slice(0, 12);
  const hasSub = Boolean(shop.sub && shop.sub.length <= 14);
  ctx.fillStyle = isYangguang ? "#ffe5e0" : "#ffffff";
  ctx.font = `bold ${title.length <= 5 ? 58 : title.length <= 8 ? 48 : 40}px 'Microsoft YaHei UI', 'PingFang SC', sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(title, 294, hasSub ? 52 : 66, 398);

  if (hasSub) {
    ctx.fillStyle = "#e8f4ec";
    ctx.font = "bold 22px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
    ctx.fillText(shop.sub, 294, 100, 392);
  }

  const tex = new T.CanvasTexture(canvas);
  tex.colorSpace = T.SRGBColorSpace;
  tex.anisotropy = 8;
  const signW = Math.max(2.6, (Number.isFinite(shop.w) ? shop.w : 4.6) - 0.10);
  const signH = 0.86;
  const geo = new T.PlaneGeometry(signW, signH);
  // Lit PBR signboard material (responds naturally to daylight/sun angle + subtle self-illumination for crisp senior legibility!)
  const mat = new T.MeshStandardMaterial({
    map: tex,
    roughness: 0.62,
    metalness: 0.04,
    emissiveMap: tex,
    emissive: new T.Color(0xffffff),
    emissiveIntensity: 0.16,
    side: T.FrontSide,
  });
  const panel = new T.Mesh(geo, mat);
  group.add(panel);

  group.userData = {
    tex,
    fixedCurbYaw: true,
    ownGeos: [geo],
    ownMats: [mat],
  };
  return group;
}

/**
 * Build a crisp 3D extruded arrow-chevron geometry pointing along +Z (forward).
 */
function create3DChevronGeometry(scale = 1.0) {
  const shape = new T.Shape();
  // Bold unmistakable forward chevron arrow silhouette in XY, then rotated flat onto XZ
  shape.moveTo(0, 0.95 * scale);
  shape.lineTo(0.82 * scale, -0.25 * scale);
  shape.lineTo(0.42 * scale, -0.25 * scale);
  shape.lineTo(0.42 * scale, -0.88 * scale);
  shape.lineTo(-0.42 * scale, -0.88 * scale);
  shape.lineTo(-0.42 * scale, -0.25 * scale);
  shape.lineTo(-0.82 * scale, -0.25 * scale);
  shape.closePath();

  const geo = new T.ExtrudeGeometry(shape, {
    depth: 0.11 * scale,
    bevelEnabled: false,
  });
  // Rotate so shape +Y points along +Z and extrusion thickness is vertical (+Y)
  geo.rotateX(Math.PI / 2);
  geo.translate(0, 0.12 * scale, 0);
  geo.computeVertexNormals();
  return geo;
}

function drawTurnCanvasGlyph(ctx, kind) {
  ctx.save();
  ctx.strokeStyle = "#ffe680";
  ctx.fillStyle = "#ffe680";
  ctx.lineWidth = 11;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (kind === "dest") {
    ctx.beginPath();
    ctx.arc(68, 120, 26, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(68, 120, 11, 0, Math.PI * 2);
    ctx.fill();
  } else if (kind === "left") {
    ctx.beginPath();
    ctx.moveTo(86, 170);
    ctx.lineTo(86, 98);
    ctx.lineTo(40, 98);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(56, 74);
    ctx.lineTo(30, 98);
    ctx.lineTo(56, 122);
    ctx.closePath();
    ctx.fill();
  } else if (kind === "right") {
    ctx.beginPath();
    ctx.moveTo(46, 170);
    ctx.lineTo(46, 98);
    ctx.lineTo(92, 98);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(76, 74);
    ctx.lineTo(102, 98);
    ctx.lineTo(76, 122);
    ctx.closePath();
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.moveTo(86, 168);
    ctx.lineTo(86, 96);
    ctx.arc(64, 96, 22, 0, Math.PI, true);
    ctx.lineTo(42, 148);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(24, 138);
    ctx.lineTo(42, 164);
    ctx.lineTo(60, 138);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function createTurnSignMesh(turnText, roadName, glyphKind, x, groundY, z, isDestination = false, distHint = "") {
  const group = new T.Group();
  group.position.set(x, groundY, z);

  const pole = new T.Mesh(
    new T.CylinderGeometry(0.06, 0.075, isDestination ? 3.8 : 3.5, 8),
    postMatShared,
  );
  pole.position.y = isDestination ? 1.9 : 1.75;
  group.add(pole);

  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 240;
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = isDestination ? "#a82d1d" : "#0b5f3d";
  ctx.fillRect(0, 0, 512, 240);
  // Subtle top dark band for maximum senior legibility contrast
  ctx.fillStyle = "rgba(0, 0, 0, 0.24)";
  ctx.fillRect(0, 0, 512, 126);
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 10;
  ctx.strokeRect(8, 8, 496, 224);

  drawTurnCanvasGlyph(ctx, glyphKind);

  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#fff5b8";
  ctx.font = "bold 48px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
  ctx.fillText(turnText.slice(0, 8), 128, 72, 356);

  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 32px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
  const subLine = distHint ? `${distHint} · ${roadName || "沿箭头走"}` : (roadName || "请沿箭头走");
  ctx.fillText(subLine.slice(0, 14), 128, 174, 356);

  const tex = new T.CanvasTexture(canvas);
  tex.colorSpace = T.SRGBColorSpace;
  tex.anisotropy = 8;
  const board = new T.Mesh(
    new T.BoxGeometry(2.48, 1.14, 0.1),
    new T.MeshBasicMaterial({ map: tex }),
  );
  board.position.y = isDestination ? 3.85 : 3.55;
  group.add(board);

  group.userData = {
    tex,
    board,
    ownGeos: [pole.geometry, board.geometry],
    ownMats: [board.material],
  };
  return group;
}

/**
 * Build animated 3D road-surface navigation arrow carpet + 3D raised arrows + 3D turn & destination signboards!
 */
export function buildNavigationRouteVisuals(localRoute, ground, targetName = "目的地") {
  const group = new T.Group();
  const disposables = [];
  const signBoards = [];
  const timeUniform = { value: 0 };

  if (!Array.isArray(localRoute) || localRoute.length < 2) {
    return {
      group,
      update: () => {},
      dispose: () => {},
    };
  }

  // 1. Subdivide route polyline every 4m & build animated glowing chevron arrow carpet flush on street
  const pts = [[localRoute[0].x, localRoute[0].z]];
  for (let i = 1; i < localRoute.length; i++) {
    const ax = localRoute[i - 1].x,
      az = localRoute[i - 1].z;
    const bx = localRoute[i].x,
      bz = localRoute[i].z;
    const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 4.0));
    for (let j = 1; j <= steps; j++) {
      pts.push([ax + ((bx - ax) * j) / steps, az + ((bz - az) * j) / steps]);
    }
  }

  const width = 2.6;
  const positions = [];
  const uvs = [];
  const indices = [];
  let accDist = 0;

  for (let i = 0; i < pts.length; i++) {
    if (i > 0) {
      accDist += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    }
    const before = pts[Math.max(0, i - 1)];
    const after = pts[Math.min(i + 1, pts.length - 1)];
    const dx = after[0] - before[0];
    const dz = after[1] - before[1];
    const len = Math.hypot(dx, dz) || 1;
    const baseIdx = positions.length / 3;
    const cx = pts[i][0],
      cz = pts[i][1];
    const lx = cx + (0.5 * width * dz) / len;
    const lz = cz - (0.5 * width * dx) / len;
    const rx = cx - (0.5 * width * dz) / len;
    const rz = cz + (0.5 * width * dx) / len;
    const topY = Math.max(ground(cx, cz), ground(lx, lz), ground(rx, rz)) + 0.14;
    positions.push(lx, topY, lz, rx, topY, rz);
    uvs.push(0, accDist, 1, accDist);
    if (i > 0) {
      indices.push(baseIdx - 2, baseIdx - 1, baseIdx, baseIdx, baseIdx - 1, baseIdx + 1);
    }
  }

  if (positions.length >= 12) {
    const carpetGeo = new T.BufferGeometry();
    carpetGeo.setAttribute("position", new T.Float32BufferAttribute(positions, 3));
    carpetGeo.setAttribute("uv", new T.Float32BufferAttribute(uvs, 2));
    carpetGeo.setIndex(indices);
    carpetGeo.computeBoundingSphere();

    const carpetMat = new T.ShaderMaterial({
      uniforms: { uTime: timeUniform },
      side: T.DoubleSide,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -6,
      polygonOffsetUnits: -6,
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uTime;
        varying vec2 vUv;
        void main() {
          float u = vUv.x; // 0..1 across carpet width
          float d = vUv.y; // meters forward along route
          float centerDist = abs(u - 0.5) * 2.0; // 0 at center, 1 at outer border

          // Outer crisp white reflective border + emerald guide core
          float edgeAlpha = 1.0 - smoothstep(0.88, 1.0, centerDist);
          float whiteBorder = smoothstep(0.70, 0.78, centerDist) * (1.0 - smoothstep(0.90, 0.96, centerDist));

          // Scrolling forward chevron arrows (>>>) every 3.4 meters!
          // Adding +centerDist*0.44 ensures the centerline apex sits FURTHER AHEAD (+d) than outer wings!
          float chevShape = fract((d - uTime * 2.6) / 3.4 + centerDist * 0.44);
          float chevBand = smoothstep(0.24, 0.30, chevShape) * (1.0 - smoothstep(0.54, 0.60, chevShape))
            * (1.0 - smoothstep(0.68, 0.74, centerDist));

          vec3 baseGreen = vec3(0.06, 0.52, 0.30);
          vec3 arrowGoldWhite = vec3(0.98, 0.96, 0.76);
          vec3 col = mix(baseGreen, arrowGoldWhite, clamp(chevBand * 0.95 + whiteBorder * 0.90, 0.0, 1.0));
          gl_FragColor = vec4(col, edgeAlpha * 0.88);
          #include <colorspace_fragment>
        }
      `,
    });
    const carpetMesh = new T.Mesh(carpetGeo, carpetMat);
    carpetMesh.renderOrder = 7;
    group.add(carpetMesh);
    disposables.push(carpetGeo, carpetMat);
  }

  // Precompute cumulative distance along localRoute for robust 10m-chord turn detection & curbside offset
  const routeCum = [0];
  for (let i = 1; i < localRoute.length; i++) {
    routeCum.push(
      routeCum[i - 1] +
        Math.hypot(localRoute[i].x - localRoute[i - 1].x, localRoute[i].z - localRoute[i - 1].z),
    );
  }
  const routeTotal = routeCum[routeCum.length - 1] || 0;

  function sampleAlong(distM) {
    const c = Math.max(0, Math.min(routeTotal, distM));
    let idx = routeCum.findIndex((s) => s >= c);
    if (idx <= 0) idx = 1;
    const a = localRoute[idx - 1],
      b = localRoute[idx];
    const seg = routeCum[idx] - routeCum[idx - 1] || 1;
    const t = (c - routeCum[idx - 1]) / seg;
    return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
  }

  // 2. Sculpted 3D raised directional arrow chevrons every 12m starting at 13.5m (never colliding with 6.8m foreground guide arrow!)
  const arrowPlacements = [];
  let arrowAcc = 0;
  let firstOffset = 13.5;
  for (let i = 1; i < localRoute.length && arrowPlacements.length < 420; i++) {
    const a = localRoute[i - 1],
      b = localRoute[i];
    const seg = Math.hypot(b.x - a.x, b.z - a.z);
    if (seg < 0.5) continue;
    const yaw = Math.atan2(b.x - a.x, b.z - a.z);
    let d = firstOffset - arrowAcc;
    while (d < seg && arrowPlacements.length < 420) {
      if (d >= 0) {
        const t = d / seg;
        const ax = a.x + (b.x - a.x) * t;
        const az = a.z + (b.z - a.z) * t;
        arrowPlacements.push([ax, ground(ax, az) + 0.34, az, yaw]);
        firstOffset = 12;
      }
      d += 12;
    }
    arrowAcc = (arrowAcc + seg) % 12;
  }

  let arrowInst = null;
  const arrowDummy = new T.Object3D();
  if (arrowPlacements.length) {
    const arrowGeo = create3DChevronGeometry(0.95);
    const arrowMat = new T.MeshStandardMaterial({
      color: 0xffe46b,
      emissive: 0x2d7a47,
      emissiveIntensity: 0.45,
      roughness: 0.32,
      metalness: 0.15,
    });
    arrowInst = new T.InstancedMesh(arrowGeo, arrowMat, arrowPlacements.length);
    arrowInst.frustumCulled = false;
    for (let i = 0; i < arrowPlacements.length; i++) {
      const [ax, ay, az, yaw] = arrowPlacements[i];
      arrowDummy.position.set(ax, ay, az);
      arrowDummy.rotation.set(0, yaw, 0);
      arrowDummy.scale.set(1, 1, 1);
      arrowDummy.updateMatrix();
      arrowInst.setMatrixAt(i, arrowDummy.matrix);
    }
    arrowInst.instanceMatrix.needsUpdate = true;
    group.add(arrowInst);
    disposables.push(arrowInst, arrowGeo, arrowMat);
  }

  // 3. Detect actual turns (>= 28 deg over 9m chords) & place 3D Turn-Direction Signposts 2.25m on right curbside!
  let turnSignsAdded = 0;
  let lastTurnDist = -999;
  for (let i = 1; i < localRoute.length - 1 && turnSignsAdded < 18; i++) {
    const dAt = routeCum[i];
    if (dAt < 8 || routeTotal - dAt < 8 || dAt - lastTurnDist < 26) continue;
    const curr = localRoute[i];
    const pBefore = sampleAlong(dAt - 9);
    const pAfter = sampleAlong(dAt + 9);
    const dx1 = curr.x - pBefore.x,
      dz1 = curr.z - pBefore.z;
    const dx2 = pAfter.x - curr.x,
      dz2 = pAfter.z - curr.z;
    const len1 = Math.hypot(dx1, dz1) || 1;
    const len2 = Math.hypot(dx2, dz2) || 1;
    if (len1 < 2 || len2 < 2) continue;

    const a1 = Math.atan2(dx1, -dz1);
    const a2 = Math.atan2(dx2, -dz2);
    let diff = ((a2 - a1) * 180) / Math.PI;
    while (diff > 180) diff -= 360;
    while (diff < -180) diff += 360;

    if (Math.abs(diff) >= 28) {
      lastTurnDist = dAt;
      turnSignsAdded++;
      const isRight = diff > 0;
      const turnLabel = Math.abs(diff) > 135 ? "掉头" : isRight ? "前方右转" : "前方左转";
      const glyphKind = Math.abs(diff) > 135 ? "uturn" : isRight ? "right" : "left";
      const roadHint = localRoute[i + 1]?.roadName || curr.roadName || "沿绿色箭头走";
      // Right-hand curbside normal relative to incoming travel direction (dx1, dz1)
      const curbX = curr.x + (-dz1 / len1) * 2.25;
      const curbZ = curr.z + (dx1 / len1) * 2.25;
      const ts = createTurnSignMesh(
        turnLabel,
        roadHint,
        glyphKind,
        curbX,
        ground(curbX, curbZ),
        curbZ,
        false,
        `约${Math.round(dAt)}米处`,
      );
      group.add(ts);
      signBoards.push(ts);
    }
  }

  // 4. Destination 3D Arrival Signpost (curbside) + Ground Ring + High-Visibility Sky Beacon Pillar (visible 300m+ above rooftops!)
  const endPt = localRoute[localRoute.length - 1];
  const prevEnd = localRoute[localRoute.length - 2];
  const endDx = endPt.x - prevEnd.x;
  const endDz = endPt.z - prevEnd.z;
  const endLen = Math.hypot(endDx, endDz) || 1;
  const destCurbX = endPt.x + (-endDz / endLen) * 2.25;
  const destCurbZ = endPt.z + (endDx / endLen) * 2.25;
  const endGroundY = ground(endPt.x, endPt.z);

  const destRingGeo = new T.RingGeometry(1.4, 2.15, 32).rotateX(-Math.PI / 2);
  const destRingMat = new T.MeshBasicMaterial({
    color: 0xffd24c,
    side: T.DoubleSide,
    transparent: true,
    opacity: 0.9,
    depthWrite: false,
  });
  const destRing = new T.Mesh(destRingGeo, destRingMat);
  destRing.position.set(endPt.x, endGroundY + 0.2, endPt.z);
  destRing.renderOrder = 8;
  group.add(destRing);
  disposables.push(destRingGeo, destRingMat);

  const beaconGeo = new T.CylinderGeometry(0.45, 1.35, 32, 16, 1, true);
  const beaconMat = new T.ShaderMaterial({
    uniforms: { uTime: timeUniform },
    transparent: true,
    depthWrite: false,
    side: T.DoubleSide,
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uTime;
      varying vec2 vUv;
      void main() {
        float hFade = pow(max(1.0 - vUv.y, 1e-5), 1.55) * smoothstep(0.0, 0.08, vUv.y);
        float pulse = 0.78 + 0.22 * sin(uTime * 3.2 - vUv.y * 8.0);
        vec3 col = mix(vec3(0.16, 0.92, 0.56), vec3(1.0, 0.84, 0.32), smoothstep(0.0, 0.75, vUv.y));
        gl_FragColor = vec4(col, hFade * pulse * 0.52);
        #include <colorspace_fragment>
      }
    `,
  });
  const beaconMesh = new T.Mesh(beaconGeo, beaconMat);
  beaconMesh.position.set(endPt.x, endGroundY + 16.0, endPt.z);
  beaconMesh.renderOrder = 8;
  group.add(beaconMesh);
  disposables.push(beaconGeo, beaconMat);

  const destSign = createTurnSignMesh(
    "到达终点",
    targetName || "目的地入口",
    "dest",
    destCurbX,
    ground(destCurbX, destCurbZ),
    destCurbZ,
    true,
  );
  group.add(destSign);
  signBoards.push(destSign);

  function update(timeSec, playerX, playerZ) {
    timeUniform.value = timeSec;
    const pulse = 0.94 + Math.sin(timeSec * 4.0) * 0.1;
    destRing.scale.set(pulse, 1, pulse);
    // Hide any raised yellow route wedge within 9.5m of player so playerGuideArrow (at 6.8m) never collides!
    if (arrowInst) {
      let dirty = false;
      for (let i = 0; i < arrowPlacements.length; i++) {
        const [ax, ay, az, yaw] = arrowPlacements[i];
        const near = (ax - playerX) ** 2 + (az - playerZ) ** 2 < 9.5 * 9.5;
        const prevNear = arrowPlacements[i][4] === 1;
        if (near !== prevNear) {
          arrowPlacements[i][4] = near ? 1 : 0;
          arrowDummy.position.set(ax, ay, az);
          arrowDummy.rotation.set(0, yaw, 0);
          arrowDummy.scale.setScalar(near ? 0.001 : 1);
          arrowDummy.updateMatrix();
          arrowInst.setMatrixAt(i, arrowDummy.matrix);
          dirty = true;
        }
      }
      if (dirty) arrowInst.instanceMatrix.needsUpdate = true;
    }
    for (const sb of signBoards) {
      sb.userData.board.rotation.y = Math.atan2(
        playerX - sb.position.x,
        playerZ - sb.position.z,
      );
    }
  }

  function dispose() {
    for (const d of disposables) d?.dispose?.();
    for (const sb of signBoards) disposeSpatialSignMesh(sb);
  }

  return { group, update, dispose };
}

/**
 * Live 3D "At-Your-Feet" pointer arrow floating 3.4m ahead of the senior to point down the active route!
 */
export function createPlayerGuideArrow() {
  const group = new T.Group();
  group.visible = false;

  const arrowGeo = create3DChevronGeometry(1.15);
  const arrowMat = new T.MeshStandardMaterial({
    color: 0x2ee88a,
    emissive: 0x168a4d,
    emissiveIntensity: 0.65,
    roughness: 0.25,
  });
  const arrowMesh = new T.Mesh(arrowGeo, arrowMat);

  const haloGeo = new T.RingGeometry(0.95, 1.25, 28).rotateX(-Math.PI / 2);
  const haloMat = new T.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.72,
    side: T.DoubleSide,
    depthWrite: false,
  });
  const haloMesh = new T.Mesh(haloGeo, haloMat);
  haloMesh.position.y = 0.06;
  haloMesh.renderOrder = 8;

  group.add(haloMesh, arrowMesh);

  function update(visible, x, groundY, z, targetWorldYaw, timeSec) {
    group.visible = visible;
    if (!visible) return;
    const bob = Math.sin(timeSec * 4.2) * 0.06;
    group.position.set(x, groundY + 0.24 + bob, z);
    // create3DChevronGeometry points along +Z; convert compass yaw (0 = -Z, +PI/2 = +X) to Three.js Y rotation
    const rotY = Math.PI - targetWorldYaw;
    arrowMesh.rotation.set(0, rotY, 0);
  }

  function dispose() {
    arrowGeo.dispose();
    arrowMat.dispose();
    haloGeo.dispose();
    haloMat.dispose();
  }

  return { group, update, dispose };
}

/**
 * Instant offline/VR pedestrian router (Dijkstra shortest path over loaded surface road network).
 * Enables one-tap "实景箭头带路" to ANY building, shop, bus stop, or home inside VR even offline!
 */
export function planLocalStreetRoute(streetRawChunks, startXZ, targetXZ, project) {
  const SNAP_M = 7.0;
  const nodes = [];
  const bucket = new Map();
  const adj = [];

  function getOrAddNode(x, z) {
    const bx = Math.round(x / SNAP_M);
    const bz = Math.round(z / SNAP_M);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = bucket.get(`${bx + dx}:${bz + dz}`);
        if (!list) continue;
        for (const idx of list) {
          const nd = nodes[idx];
          if ((nd.x - x) ** 2 + (nd.z - z) ** 2 <= SNAP_M * SNAP_M) return idx;
        }
      }
    }
    const id = nodes.length;
    nodes.push({ x, z });
    adj.push([]);
    const key = `${bx}:${bz}`;
    let arr = bucket.get(key);
    if (!arr) {
      arr = [];
      bucket.set(key, arr);
    }
    arr.push(id);
    return id;
  }

  const padM = Math.max(600, Math.hypot(targetXZ.x - startXZ.x, targetXZ.z - startXZ.z) * 0.65 + 480);
  const minBoxX = Math.min(startXZ.x, targetXZ.x) - padM;
  const maxBoxX = Math.max(startXZ.x, targetXZ.x) + padM;
  const minBoxZ = Math.min(startXZ.z, targetXZ.z) - padM;
  const maxBoxZ = Math.max(startXZ.z, targetXZ.z) + padM;
  const segments = [];

  for (const chunk of streetRawChunks) {
    for (const rd of chunk.roads || []) {
      if (!isSurfaceRoad(rd) || rd.c === 0) continue; // skip motorways for senior walking!
      const pts = rd.p;
      if (!pts || pts.length < 2) continue;
      let rdMinX = Infinity,
        rdMaxX = -Infinity,
        rdMinZ = Infinity,
        rdMaxZ = -Infinity;
      for (let i = 0; i < pts.length; i++) {
        const px = pts[i][0],
          pz = pts[i][1];
        if (px < rdMinX) rdMinX = px;
        if (px > rdMaxX) rdMaxX = px;
        if (pz < rdMinZ) rdMinZ = pz;
        if (pz > rdMaxZ) rdMaxZ = pz;
      }
      if (rdMaxX < minBoxX || rdMinX > maxBoxX || rdMaxZ < minBoxZ || rdMinZ > maxBoxZ) continue;
      const rName = rd.n || "";
      // Slightly prefer sidewalks / neighborhood streets / park paths over wide trunk roads
      const weightPenalty = rd.c === 1 ? 1.08 : 1.0;
      for (let i = 1; i < pts.length; i++) {
        const u = getOrAddNode(pts[i - 1][0], pts[i - 1][1]);
        const v = getOrAddNode(pts[i][0], pts[i][1]);
        if (u === v) continue;
        const w = Math.hypot(nodes[v].x - nodes[u].x, nodes[v].z - nodes[u].z) * weightPenalty;
        adj[u].push({ to: v, w, roadName: rName });
        adj[v].push({ to: u, w, roadName: rName });
        segments.push({ u, v, roadName: rName, weightPenalty });
      }
    }
  }

  const segProjections = new Map();

  function connectEndpoint(pt) {
    const candidates = [];
    let minD = Infinity;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const a = nodes[seg.u];
      const b = nodes[seg.v];
      const vx = b.x - a.x;
      const vz = b.z - a.z;
      const len2 = vx * vx + vz * vz || 1;
      const t = Math.max(0, Math.min(1, ((pt.x - a.x) * vx + (pt.z - a.z) * vz) / len2));
      const px = a.x + vx * t;
      const pz = a.z + vz * t;
      const d = Math.hypot(pt.x - px, pt.z - pz);
      if (d < minD) minD = d;
      if (d < 280) {
        candidates.push({ seg, segIdx: i, px, pz, d });
      }
    }
    const id = nodes.length;
    nodes.push({ x: pt.x, z: pt.z });
    adj.push([]);
    if (!candidates.length) return id;

    candidates.sort((a, b) => a.d - b.d);
    const maxSnapD = Math.min(280, minD + 26);
    const picked = candidates.filter((c) => c.d <= maxSnapD).slice(0, 6);
    for (const { seg, segIdx, px, pz, d } of picked) {
      const projId = nodes.length;
      nodes.push({ x: px, z: pz });
      adj.push([]);
      const dAccess = d * 1.12;
      const dU = Math.hypot(px - nodes[seg.u].x, pz - nodes[seg.u].z) * seg.weightPenalty;
      const dV = Math.hypot(px - nodes[seg.v].x, pz - nodes[seg.v].z) * seg.weightPenalty;
      adj[id].push({ to: projId, w: dAccess, roadName: seg.roadName });
      adj[projId].push({ to: id, w: dAccess, roadName: seg.roadName });
      adj[projId].push({ to: seg.u, w: dU, roadName: seg.roadName });
      adj[seg.u].push({ to: projId, w: dU, roadName: seg.roadName });
      adj[projId].push({ to: seg.v, w: dV, roadName: seg.roadName });
      adj[seg.v].push({ to: projId, w: dV, roadName: seg.roadName });

      const prevProjs = segProjections.get(segIdx) || [];
      for (const otherProj of prevProjs) {
        const dBetween =
          Math.hypot(px - nodes[otherProj].x, pz - nodes[otherProj].z) * seg.weightPenalty;
        adj[projId].push({ to: otherProj, w: dBetween, roadName: seg.roadName });
        adj[otherProj].push({ to: projId, w: dBetween, roadName: seg.roadName });
      }
      prevProjs.push(projId);
      segProjections.set(segIdx, prevProjs);
    }
    return id;
  }

  let localPoints = [];
  if (nodes.length >= 2) {
    const sId = connectEndpoint(startXZ);
    const tId = connectEndpoint(targetXZ);
    const n = nodes.length;
    const dist = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    const prevRoad = new Array(n).fill("");
    const visited = new Uint8Array(n);
    dist[sId] = 0;

    // Simple binary-heap-free fast priority scan for local neighborhood subgraph (~800-3500 nodes -> <2.5ms!)
    for (let step = 0; step < n; step++) {
      let u = -1;
      let best = Infinity;
      for (let i = 0; i < n; i++) {
        if (!visited[i] && dist[i] < best) {
          best = dist[i];
          u = i;
        }
      }
      if (u < 0 || u === tId) break;
      visited[u] = 1;
      const edges = adj[u];
      for (let e = 0; e < edges.length; e++) {
        const { to, w, roadName } = edges[e];
        if (!visited[to] && best + w < dist[to]) {
          dist[to] = best + w;
          prev[to] = u;
          prevRoad[to] = roadName;
        }
      }
    }

    if (Number.isFinite(dist[tId])) {
      const chain = [];
      let cur = tId;
      while (cur >= 0) {
        chain.push({
          x: nodes[cur].x,
          z: nodes[cur].z,
          roadName: prevRoad[cur] || "",
        });
        cur = prev[cur];
      }
      chain.reverse();
      localPoints = chain;
    }
  }

  // Fallback direct path if start & target are inside the same courtyard with no intermediate street graph
  if (localPoints.length < 2) {
    localPoints = [
      { x: startXZ.x, z: startXZ.z, roadName: "" },
      { x: targetXZ.x, z: targetXZ.z, roadName: "" },
    ];
  }

  let totalDist = 0;
  const cumulative = [0];
  for (let i = 1; i < localPoints.length; i++) {
    totalDist += Math.hypot(
      localPoints[i].x - localPoints[i - 1].x,
      localPoints[i].z - localPoints[i - 1].z,
    );
    cumulative.push(totalDist);
  }

  const steps = normalizeRouteSteps(localPoints, cumulative, [], project);

  const coords = project
    ? localPoints.map((pt) => project.toGeo(pt.x, pt.z))
    : [];

  return {
    coords,
    localPoints,
    cumulative,
    steps,
    distance: Math.round(totalDist),
    // Unified senior walking pace: 60 m/min (1.0 m/s)
    duration: Math.max(60, Math.round(totalDist / 1.0)),
  };
}

function inferActionFromText(text = "") {
  if (text.includes("掉头")) return "uturn";
  if (text.includes("向左") || text.includes("左转")) return "left";
  if (text.includes("向右") || text.includes("右转")) return "right";
  if (text.includes("到达")) return "arrive";
  if (text.includes("出发")) return "depart";
  return "";
}

/**
 * Normalize either local-router steps OR external OSRM steps ({ text, lon, lat, at }) into full 3D steps
 * guaranteed to carry { at, action, roadName, text, x, z } for TurnGlyph, voice turn prompts & landmark cues!
 */
export function normalizeRouteSteps(localPoints, cumulative, providedSteps = [], project = null) {
  if (!Array.isArray(localPoints) || localPoints.length < 2) return [];
  const totalDist = cumulative[cumulative.length - 1] || 0;

  // Case A: Already normalized 3D steps with valid action + local (x, z)
  if (
    Array.isArray(providedSteps) &&
    providedSteps.length >= 2 &&
    providedSteps.every((s) => s && typeof s.action === "string" && Number.isFinite(s.x) && Number.isFinite(s.z))
  ) {
    return providedSteps;
  }

  function samplePointAt(distM) {
    const c = Math.max(0, Math.min(totalDist, distM));
    let idx = cumulative.findIndex((s) => s >= c);
    if (idx <= 0) idx = 1;
    const a = localPoints[idx - 1],
      b = localPoints[idx];
    const seg = cumulative[idx] - cumulative[idx - 1] || 1;
    const t = (c - cumulative[idx - 1]) / seg;
    return {
      x: a.x + (b.x - a.x) * t,
      z: a.z + (b.z - a.z) * t,
      roadName: b.roadName || a.roadName || "",
    };
  }

  // Case B: OSRM steps ({ text, lon, lat, at }) from Main Map RoutePanel
  if (Array.isArray(providedSteps) && providedSteps.length >= 2 && providedSteps[0]?.text) {
    return providedSteps.map((s, idx) => {
      const at = Number.isFinite(s.at) ? Math.round(s.at) : idx === 0 ? 0 : Math.round(totalDist);
      const loc =
        Number.isFinite(s.x) && Number.isFinite(s.z)
          ? { x: s.x, z: s.z }
          : project && Number.isFinite(s.lat) && Number.isFinite(s.lon)
            ? project.toLocal(s)
            : samplePointAt(at);
      let action = s.action || inferActionFromText(s.text);
      if (!action) {
        if (idx === 0) action = "depart";
        else if (idx === providedSteps.length - 1) action = "arrive";
        else {
          const pBefore = samplePointAt(at - 9);
          const pAfter = samplePointAt(at + 9);
          const a1 = Math.atan2(loc.x - pBefore.x, -(loc.z - pBefore.z));
          const a2 = Math.atan2(pAfter.x - loc.x, -(pAfter.z - loc.z));
          let diff = ((a2 - a1) * 180) / Math.PI;
          while (diff > 180) diff -= 360;
          while (diff < -180) diff += 360;
          action = Math.abs(diff) > 135 ? "uturn" : Math.abs(diff) >= 24 ? (diff > 0 ? "right" : "left") : "straight";
        }
      }
      const roadMatch = s.text?.match(/沿(.+?)(?:继续|行驶|出发|走)/) || s.text?.match(/进入(.+)/);
      return {
        at,
        action,
        roadName: s.roadName || s.name || (roadMatch ? roadMatch[1] : ""),
        text: s.text,
        x: loc.x,
        z: loc.z,
      };
    });
  }

  // Case C: Synthesize steps geometrically using 9m chords along localPoints
  const steps = [
    {
      at: 0,
      action: "depart",
      roadName: localPoints[1]?.roadName || "",
      text: localPoints[1]?.roadName ? `沿${localPoints[1].roadName}出发` : "沿脚下绿色箭头出发",
      x: localPoints[0].x,
      z: localPoints[0].z,
    },
  ];
  let lastStepAt = 0;
  for (let i = 1; i < localPoints.length - 1; i++) {
    const dAt = cumulative[i];
    if (dAt < 8 || totalDist - dAt < 8 || dAt - lastStepAt < 22) continue;
    const p1 = localPoints[i];
    const p0 = samplePointAt(dAt - 9);
    const p2 = samplePointAt(dAt + 9);
    const a1 = Math.atan2(p1.x - p0.x, -(p1.z - p0.z));
    const a2 = Math.atan2(p2.x - p1.x, -(p2.z - p1.z));
    let diff = ((a2 - a1) * 180) / Math.PI;
    while (diff > 180) diff -= 360;
    while (diff < -180) diff += 360;
    if (Math.abs(diff) >= 28) {
      lastStepAt = dAt;
      const action = Math.abs(diff) > 135 ? "uturn" : diff > 0 ? "right" : "left";
      const verb = action === "uturn" ? "掉头" : action === "right" ? "向右转" : "向左转";
      const rn = localPoints[i + 1]?.roadName || p2.roadName || p1.roadName || "";
      steps.push({
        at: Math.round(dAt),
        action,
        roadName: rn,
        text: rn ? `${verb}，走${rn}` : `${verb}，继续沿箭头走`,
        x: p1.x,
        z: p1.z,
      });
    }
  }
  steps.push({
    at: Math.round(totalDist),
    action: "arrive",
    roadName: "",
    text: "到达目的地附近",
    x: localPoints[localPoints.length - 1].x,
    z: localPoints[localPoints.length - 1].z,
  });
  return steps;
}

const FASCIA_PAL_ZH = {
  red: "红招牌",
  green: "绿招牌",
  blue: "蓝招牌",
  ochre: "暖黄招牌",
};

function formatLandmarkWithFascia(poi) {
  if (!poi?.name) return "";
  const palLabel = poi.pal ? FASCIA_PAL_ZH[poi.pal] || "" : "";
  return palLabel ? `${palLabel}「${poi.name}」` : `「${poi.name}」`;
}

/**
 * Compute live senior-friendly VR route guidance with real-scene building & storefront reference cues!
 */
export function computeSeniorRouteGuidance({
  localRoute,
  routeCumulative,
  routeSteps,
  targetName,
  playerX,
  playerZ,
  playerYaw,
  nearbyPois,
}) {
  if (!Array.isArray(localRoute) || localRoute.length < 2) return null;
  const totalLen = routeCumulative[routeCumulative.length - 1] || 0;
  if (totalLen < 1) return null;

  // Snap player to closest point on localRoute
  let bestDist2 = Infinity;
  let snappedProgress = 0;
  for (let i = 1; i < localRoute.length; i++) {
    const ax = localRoute[i - 1].x,
      az = localRoute[i - 1].z;
    const bx = localRoute[i].x,
      bz = localRoute[i].z;
    const vx = bx - ax,
      vz = bz - az;
    const segLen2 = vx * vx + vz * vz || 1;
    const t = Math.max(0, Math.min(1, ((playerX - ax) * vx + (playerZ - az) * vz) / segLen2));
    const px = ax + vx * t;
    const pz = az + vz * t;
    const d2 = (playerX - px) ** 2 + (playerZ - pz) ** 2;
    if (d2 < bestDist2) {
      bestDist2 = d2;
      snappedProgress =
        routeCumulative[i - 1] + t * (routeCumulative[i] - routeCumulative[i - 1]);
    }
  }

  const remainingM = Math.max(0, Math.round(totalLen - snappedProgress));
  const offRouteM = Math.round(Math.sqrt(bestDist2));
  const arrived = remainingM <= 14 && offRouteM <= 22;

  // Look-ahead point 16m further along route for live compass arrow direction
  const lookDist = Math.min(totalLen, snappedProgress + 16);
  let idx = routeCumulative.findIndex((s) => s >= lookDist);
  if (idx <= 0) idx = 1;
  const a = localRoute[idx - 1],
    b = localRoute[idx];
  const seg = routeCumulative[idx] - routeCumulative[idx - 1] || 1;
  const frac = Math.max(0, Math.min(1, (lookDist - routeCumulative[idx - 1]) / seg));
  const lookX = a.x + (b.x - a.x) * frac;
  const lookZ = a.z + (b.z - a.z) * frac;

  const targetYaw =
    Math.hypot(lookX - playerX, lookZ - playerZ) > 1.0
      ? Math.atan2(lookX - playerX, -(lookZ - playerZ))
      : Math.atan2(b.x - a.x, -(b.z - a.z));

  let headingDiffDeg = (((targetYaw - playerYaw) * 180) / Math.PI) % 360;
  if (headingDiffDeg > 180) headingDiffDeg -= 360;
  if (headingDiffDeg < -180) headingDiffDeg += 360;

  // Find next turn maneuver ahead
  let nextTurn = null;
  if (Array.isArray(routeSteps) && routeSteps.length) {
    for (const st of routeSteps) {
      if (st.action === "depart") continue;
      if (st.at >= snappedProgress + 5) {
        nextTurn = {
          ...st,
          distAhead: Math.max(1, Math.round(st.at - snappedProgress)),
        };
        break;
      }
    }
  }

  // Find a real-scene building or storefront landmark right near the next turn (or ahead on route)
  let landmarkCue = "";
  const routeLandmarks = [];
  const refX = nextTurn && nextTurn.distAhead <= 110 ? nextTurn.x ?? lookX : lookX;
  const refZ = nextTurn && nextTurn.distAhead <= 110 ? nextTurn.z ?? lookZ : lookZ;
  if (Array.isArray(nearbyPois) && nearbyPois.length) {
    let bestPoi = null;
    let bestScore = 52;
    for (const p of nearbyPois) {
      if (!p?.name || p.type === "road" || p.name.includes("侧楼")) continue;
      if (!Number.isFinite(p.x) || !Number.isFinite(p.z)) continue;
      const d = Math.hypot(p.x - refX, p.z - refZ);
      if (d <= 65 && routeLandmarks.length < 3 && !routeLandmarks.includes(p.name)) {
        routeLandmarks.push(p.name);
      }
      if (d > 48) continue;
      const bonus =
        (p.pal ? -4 : 0) +
        (p.type === "shop" || p.type === "market" || p.type === "pharmacy" || p.type === "food"
          ? -10
          : p.type === "gate" || p.type === "building"
            ? -6
            : 0);
      if (d + bonus < bestScore) {
        bestScore = d + bonus;
        bestPoi = p;
      }
    }
    if (bestPoi) {
      const refName = formatLandmarkWithFascia(bestPoi);
      landmarkCue =
        nextTurn && nextTurn.distAhead <= 90 && nextTurn.action !== "arrive"
          ? `路口旁认准${refName}`
          : `沿途经过${refName}`;
    }
  }

  const absDiff = Math.abs(headingDiffDeg);
  const offScreenTurn = arrived
    ? ""
    : absDiff >= 132
      ? "behind"
      : absDiff >= 38
        ? headingDiffDeg > 0
          ? "right"
          : "left"
        : "";

  const wrongWay = !arrived && absDiff >= 62;
  const turnHint = wrongWay
    ? headingDiffDeg > 0
      ? "方向偏左啦，请点「对准箭头」或向右转看"
      : "方向偏右啦，请点「对准箭头」或向左转看"
    : arrived
      ? `已到达「${targetName || "目的地"}」附近，请留意门口招牌或门牌`
      : nextTurn && nextTurn.action !== "arrive" && nextTurn.distAhead <= 120
        ? `前方 ${nextTurn.distAhead} 米 · ${nextTurn.text}`
        : `沿脚下绿色箭头直走 · 距终点 ${remainingM} 米`;

  const turnCount = Array.isArray(routeSteps)
    ? routeSteps.filter((st) => st.action === "left" || st.action === "right" || st.action === "uturn").length
    : 0;
  const totalDistanceM = Math.round(totalLen);
  const totalSeniorMinutes = Math.max(1, Math.ceil(totalLen / 60));

  return {
    targetName: targetName || "目的地",
    remainingM,
    seniorMinutes: Math.max(1, Math.ceil(remainingM / 60)),
    progressPct: Math.min(100, Math.max(0, Math.round((snappedProgress / totalLen) * 100))),
    arrived,
    offRouteM,
    wrongWay,
    offScreenTurn,
    targetYaw,
    headingDiffDeg: Math.round(headingDiffDeg),
    turnAction: arrived
      ? "arrive"
      : wrongWay
        ? "reorient"
        : nextTurn && nextTurn.distAhead <= 95
          ? nextTurn.action || "straight"
          : "straight",
    instruction: turnHint,
    landmarkCue,
    nextTurnDist: nextTurn ? nextTurn.distAhead : remainingM,
    routeSummary: {
      totalDistanceM,
      seniorMinutes: totalSeniorMinutes,
      turnCount,
      landmarks: routeLandmarks,
    },
  };
}

/**
 * Pick nearest real senior daily-errand destinations (home gate, pharmacy, market, bus/metro, clinic/civic).
 */
export function pickSeniorQuickDestinations(pois, originXZ) {
  const result = {
    home: null,
    pharmacy: null,
    market: null,
    bus: null,
    clinic: null,
  };
  if (!Array.isArray(pois) || !pois.length || !originXZ) return result;
  const ox = Number.isFinite(originXZ.x) ? originXZ.x : 0;
  const oz = Number.isFinite(originXZ.z) ? originXZ.z : 0;
  const bestDist = {
    home: Infinity,
    pharmacy: Infinity,
    market: Infinity,
    bus: Infinity,
    clinic: Infinity,
  };

  for (const p of pois) {
    if (!p || !p.name || p.type === "road" || p.name.includes("侧楼")) continue;
    const hasXZ = Number.isFinite(p.x) && Number.isFinite(p.z);
    const d = hasXZ
      ? Math.hypot(p.x - ox, p.z - oz)
      : Number.isFinite(p.distance)
        ? p.distance
        : Infinity;
    if (!Number.isFinite(d)) continue;

    const name = String(p.name);
    const t = p.type || p.cat || "";
    const entry = { ...p, distance: Math.round(d) };

    if (
      t === "home" ||
      (name.includes("瑞和苑") && (name.includes("东门") || t === "gate")) ||
      (t === "gate" && name.includes("东门"))
    ) {
      const homeBias = t === "home" ? -1000 : 0;
      if (d + homeBias < bestDist.home) {
        bestDist.home = d + homeBias;
        result.home = entry;
      }
    }
    if (t === "pharmacy" || /药房|药店|大药房|同仁堂/.test(name)) {
      if (d < bestDist.pharmacy) {
        bestDist.pharmacy = d;
        result.pharmacy = entry;
      }
    }
    if (t === "market" || /超市|生鲜|菜场|菜市场|买菜|农贸/.test(name)) {
      if (d < bestDist.market) {
        bestDist.market = d;
        result.market = entry;
      }
    }
    if (t === "bus" || t === "metro" || t === "transit") {
      if (d < bestDist.bus) {
        bestDist.bus = d;
        result.bus = entry;
      }
    }
    if (t === "hospital" || t === "civic" || /医院|卫生室|卫生服务|门诊|诊所|居委/.test(name)) {
      if (d < bestDist.clinic) {
        bestDist.clinic = d;
        result.clinic = entry;
      }
    }
  }
  return result;
}

/**
 * Format a warm, reassuring senior voice guidance utterance from computeSeniorRouteGuidance() output.
 */
export function buildSeniorVoicePrompt(guidance) {
  if (!guidance) return "";
  if (guidance.arrived) {
    return `已到达${guidance.targetName}附近，请留意旁边的门牌或店铺招牌。`;
  }
  const cue = guidance.landmarkCue ? `，${guidance.landmarkCue}` : "";
  if (guidance.offScreenTurn === "behind") {
    return `路线在您身后，请点击对准箭头转身${cue}。`;
  }
  if (guidance.wrongWay) {
    const dir = guidance.headingDiffDeg > 0 ? "向右转" : "向左转";
    return `方向稍微偏了，请${dir}或点击对准箭头${cue}。`;
  }
  if (
    (guidance.turnAction === "left" || guidance.turnAction === "right" || guidance.turnAction === "uturn") &&
    guidance.nextTurnDist <= 45
  ) {
    return `${guidance.instruction}${cue}。`;
  }
  return `${guidance.instruction}${cue}，慢步约还需 ${guidance.seniorMinutes} 分钟。`;
}
