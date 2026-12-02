// High-precision 10 km offline 3D streetscape world engine for VR first-person senior navigation.
// Streams 6x6 spatial chunks (LoD2 buildings + classified asphalt/brick roads + lane markings +
// zebra crossings + 3D traffic lights + Chinese blue street-name signs + animated water + street trees).

import * as T from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { gunzipBuffer } from "../map/meshDecoder.js";
import { decodeBuildingAsync } from "../map/workerPool.js";
import {
  applyLightingPreset,
  createAtmosphereUniforms,
  createRealisticBuildingMaterial,
  createRealisticTerrainMaterial,
  createSatelliteWaterMaterial,
  createSkyDome,
  createSunlitRoadMaterial,
} from "../map/realisticShaders.js";
import { fetchPackResource, loadPackManifest } from "../offline/packManager.js";
import { loadTileBitmap } from "../map/tileCache.js";
import { resolveTileUrls } from "../map/runtimeConfig.js";
import {
  applyCustomLabel,
  isBuildingPoi,
  isShopPoi,
  loadCustomBuildingLabels,
  matchesLabelFilter,
} from "./annotationUtils.js";
import {
  buildGuardrailMesh,
  buildParkShrubsMesh,
  createBusShelterMesh,
  createLivingTrafficSystem,
  createWalkTargetReticle,
  extractMinimapData,
  isSurfaceRoad,
} from "./gameWorldProps.js";
import {
  buildNavigationRouteVisuals,
  computeSeniorRouteGuidance,
  createBuildingPlaqueMesh,
  createPlayerGuideArrow,
  createShopFasciaSignMesh,
  createStorefrontSignMesh,
  disposeSpatialSignMesh,
  normalizeRouteSteps,
  pickSeniorQuickDestinations,
  planLocalStreetRoute,
} from "./vrSeniorNav.js";

const EARTH = 6378137;
const RAD = Math.PI / 180;

export function packProjection(pack) {
  const scale = Math.cos(pack.lat * RAD);
  const y0 = Math.asinh(Math.tan(pack.lat * RAD));
  return {
    toLocal(p) {
      return {
        x: EARTH * scale * (p.lon - pack.lon) * RAD,
        z: EARTH * scale * (y0 - Math.asinh(Math.tan(p.lat * RAD))),
      };
    },
    toGeo(x, z) {
      return {
        lon: pack.lon + x / (EARTH * scale * RAD),
        lat: Math.atan(Math.sinh(y0 - z / (EARTH * scale))) / RAD,
      };
    },
  };
}

function buildRoadRibbonGeometry(roads, ground, elevation, extraShoulder = 0) {
  const positions = [];
  const uvs = [];
  const fades = [];
  const indices = [];
  for (const rd of roads) {
    const way = rd.p;
    if (!way || way.length < 2) continue;
    const width = (rd.w || 6) + extraShoulder;
    const pts = [way[0]];
    for (let i = 1; i < way.length; i++) {
      const [ax, az] = way[i - 1];
      const [bx, bz] = way[i];
      const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 5));
      for (let j = 1; j <= steps; j++) {
        pts.push([ax + ((bx - ax) * j) / steps, az + ((bz - az) * j) / steps]);
      }
    }
    const segDists = [0];
    for (let i = 1; i < pts.length; i++) {
      segDists.push(
        segDists[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]),
      );
    }
    const totalLen = segDists[segDists.length - 1] || 1;

    for (let i = 0; i < pts.length; i++) {
      const accDist = segDists[i];
      const endFade = Math.min(1.0, accDist / 4.2, (totalLen - accDist) / 4.2);
      const before = pts[Math.max(0, i - 1)];
      const after = pts[Math.min(i + 1, pts.length - 1)];
      const dx = after[0] - before[0];
      const dz = after[1] - before[1];
      const len = Math.hypot(dx, dz) || 1;
      const baseIndex = positions.length / 3;
      const cx = pts[i][0],
        cz = pts[i][1];
      const lx = cx + (0.5 * width * dz) / len;
      const lz = cz - (0.5 * width * dx) / len;
      const rx = cx - (0.5 * width * dz) / len;
      const rz = cz + (0.5 * width * dx) / len;
      const topY = Math.max(ground(cx, cz), ground(lx, lz), ground(rx, rz)) + elevation;
      positions.push(lx, topY, lz);
      positions.push(rx, topY, rz);
      uvs.push(0, accDist, 1, accDist);
      fades.push(endFade, endFade);
      if (i > 0) {
        indices.push(
          baseIndex - 2,
          baseIndex - 1,
          baseIndex,
          baseIndex,
          baseIndex - 1,
          baseIndex + 1,
        );
      }
    }
  }
  if (!positions.length) return null;
  const geo = new T.BufferGeometry();
  geo.setAttribute("position", new T.Float32BufferAttribute(positions, 3));
  geo.setAttribute("uv", new T.Float32BufferAttribute(uvs, 2));
  geo.setAttribute("roadFade", new T.Float32BufferAttribute(fades, 1));
  geo.setIndex(indices);
  geo.computeBoundingSphere();
  return geo;
}

function buildWaterGeometry(rings, ground) {
  const parts = [];
  for (const ring of rings) {
    if (!ring || ring.length < 3) continue;
    const shape = new T.Shape();
    shape.moveTo(ring[0][0], -ring[0][1]);
    for (let i = 1; i < ring.length; i++) shape.lineTo(ring[i][0], -ring[i][1]);
    shape.closePath();
    const g = new T.ShapeGeometry(shape);
    g.rotateX(-Math.PI / 2);
    const pos = g.attributes.position;
    let avgH = 0;
    for (let i = 0; i < pos.count; i++) {
      avgH += ground(pos.getX(i), pos.getZ(i));
    }
    const waterY = avgH / Math.max(1, pos.count) + 0.05;
    for (let i = 0; i < pos.count; i++) pos.setY(i, waterY);
    parts.push(g);
  }
  if (!parts.length) return null;
  const merged = mergeGeometries(parts, false);
  parts.forEach((p) => p.dispose());
  return merged;
}

function buildBranchingTrunkGeometry() {
  // Tall mature Shanghai camphor (香樟) street tree trunk (4.4m bole + 4 upward-spreading primary limbs)
  const main = new T.CylinderGeometry(0.115, 0.225, 4.4, 8, 7, true).translate(0, 2.18, 0);
  const boughs = [
    [0.52, 4.55, 0.26, 0.44, 0.14, -0.52, 2.15],
    [-0.48, 4.62, -0.28, -0.42, 0.28, 0.48, 2.08],
    [0.12, 4.72, -0.46, -0.52, -0.18, -0.16, 1.98],
    [-0.24, 4.48, 0.44, 0.48, -0.22, 0.28, 1.92],
  ].map(([x, y, z, rx, ry, rz, len]) => {
    const g = new T.CylinderGeometry(0.052, 0.105, len, 6, 1, true);
    g.rotateX(rx);
    g.rotateY(ry);
    g.rotateZ(rz);
    g.translate(x, y, z);
    return g;
  });
  const rawParts = [main, ...boughs].map((g) => g.toNonIndexed());
  main.dispose();
  boughs.forEach((b) => b.dispose());
  for (let pIdx = 0; pIdx < rawParts.length; pIdx++) {
    const pg = rawParts[pIdx];
    const pPos = pg.attributes.position;
    const cols = new Float32Array(pPos.count * 3);
    for (let i = 0; i < pPos.count; i++) {
      const py = pPos.getY(i);
      const px = pPos.getX(i);
      const rootDark = 0.76 + 0.24 * Math.min(1, py / 0.55);
      const ao = (1.0 - Math.max(0, Math.min(1, (py - 3.0) / 2.6)) * 0.38) * rootDark;
      const mottle = 0.90 + 0.18 * Math.sin(py * 11.5 + px * 16.0);
      // Natural weathered dark camphor bark + subtle muted Shanghai lower-trunk chalk wash (0..0.76m, linear <= 0.34 -> NEVER glows neon white!)
      const whiteWash = pIdx === 0 ? (1.0 - T.MathUtils.smoothstep(py, 0.62, 0.80)) * 0.62 : 0.0;
      const barkR = 0.155 * ao * mottle;
      const barkG = 0.132 * ao * mottle;
      const barkB = 0.104 * ao * mottle;
      const limeR = 0.34 * rootDark * mottle;
      const limeG = 0.35 * rootDark * mottle;
      const limeB = 0.33 * rootDark * mottle;
      cols[i * 3] = barkR + (limeR - barkR) * whiteWash;
      cols[i * 3 + 1] = barkG + (limeG - barkG) * whiteWash;
      cols[i * 3 + 2] = barkB + (limeB - barkB) * whiteWash;
    }
    pg.setAttribute("color", new T.BufferAttribute(cols, 3));
  }
  const merged = mergeGeometries(rawParts, false);
  rawParts.forEach((p) => p.dispose());
  return merged;
}

function paintLeafClusterTexture(seedInit, leafCount, hueBase, sat, litBase, dim = 512) {
  let state = seedInit;
  const rand = () =>
    (((state = (Math.imul(state, 1664525) + 1013904223) | 0) >>> 0) / 4294967296);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = dim;
  const ctx = canvas.getContext("2d");
  const half = dim * 0.5;
  const maxR = dim * 0.42;

  // Inner woody twigs radiating into branchlets
  for (let t = 0; t < 22; t++) {
    const a = t * 2.39996 + rand() * 0.45;
    const len = maxR * (0.45 + rand() * 0.46);
    ctx.strokeStyle = "#3f382e";
    ctx.lineWidth = dim * 0.007;
    ctx.beginPath();
    ctx.moveTo(half, half);
    ctx.lineTo(half + Math.cos(a) * len, half + Math.sin(a) * len);
    ctx.stroke();
  }
  // Pass 1: Deep interior cavity leaves (gives solid volume & zero hollow gaps at grazing angles!)
  const innerCount = Math.floor(leafCount * 0.38);
  for (let i = 0; i < innerCount; i++) {
    const r = Math.sqrt(rand()) * maxR * 0.72;
    const a = rand() * Math.PI * 2;
    const x = half + Math.cos(a) * r;
    const y = half + Math.sin(a) * r;
    const hue = hueBase + (rand() - 0.5) * 14 + 6;
    const lit = litBase - 12 + (rand() - 0.5) * 6;
    ctx.fillStyle = `hsl(${hue.toFixed(1)} ${Math.max(16, sat - 4)}% ${Math.max(9, Math.min(28, lit)).toFixed(1)}%)`;
    const rx = (dim / 512) * (10.5 + rand() * 11.5);
    const ry = (dim / 512) * (6.2 + rand() * 6.5);
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, a + (rand() - 0.5) * 1.6, 0, Math.PI * 2);
    ctx.fill();
  }
  // Pass 2: Layered mid & sunlit outer camphor leaves inside feathered organic boundary
  const outerCount = leafCount - innerCount;
  for (let i = 0; i < outerCount; i++) {
    const r = Math.sqrt(rand()) * maxR;
    const a = rand() * Math.PI * 2;
    const x = half + Math.cos(a) * r;
    const y = half + Math.sin(a) * r;
    const radFrac = r / maxR;
    // Slight top-left sun highlight bias across cluster for botanical richness
    const sunBias = (-Math.sin(a) * 0.5 + 0.5) * radFrac;
    const hue = hueBase + (rand() - 0.5) * 18 - sunBias * 10;
    const lit = litBase - 5 + radFrac * 10 + sunBias * 9 + (rand() - 0.48) * 11;
    const leafSat = sat + (rand() - 0.5) * 8 + sunBias * 4;
    ctx.fillStyle = `hsl(${hue.toFixed(1)} ${Math.max(16, Math.min(46, leafSat)).toFixed(1)}% ${Math.max(13, Math.min(49, lit)).toFixed(1)}%)`;
    const rx = (dim / 512) * (8.5 + rand() * 10.5);
    const ry = (dim / 512) * (4.8 + rand() * 5.6);
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, a + (rand() - 0.5) * 1.8, 0, Math.PI * 2);
    ctx.fill();
  }
  const tex = new T.CanvasTexture(canvas);
  tex.colorSpace = T.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function buildPhotorealTreeCanopy() {
  // Lush mature 8.6-10.2m Shanghai camphor boulevard canopy (512px botanical leaf texture + 32 overlapping crossed cluster cards -> zero grazing-angle slivers!)
  const map = paintLeafClusterTexture(71, 1180, 102, 29, 27, 512);
  const pos = [];
  const norm = [];
  const uv = [];
  const indices = [];

  // 7 nested botanical crown lobes spanning y = 4.2m..8.9m, width ~4.6m (matching zhou-ruihe.webp towering camphors!)
  const clusters = [
    [0.0, 7.55, 0.0, 2.35, 1.85, 8],
    [1.35, 6.25, 0.72, 1.85, 1.55, 5],
    [-1.32, 6.38, 0.78, 1.85, 1.55, 5],
    [0.12, 6.45, -1.38, 1.92, 1.58, 5],
    [-0.18, 5.75, 1.28, 1.72, 1.42, 4],
    [0.85, 5.15, -0.78, 1.55, 1.25, 3],
    [-0.78, 5.20, -0.68, 1.52, 1.25, 2],
  ];
  let idxCounter = 0;
  for (const [cx, cy, cz, rx, ry, count] of clusters) {
    for (let i = 0; i < count; i++) {
      const a = (i + idxCounter * 0.41) * 2.39996;
      const v = 1 - (2 * (i + 0.5)) / count;
      const rr = Math.sqrt(Math.max(0, 1 - v * v));
      const shell = 0.28 + 0.44 * (((i * 7 + idxCounter * 3) % 11) / 10);
      const nVec = new T.Vector3(Math.cos(a) * rr, v, Math.sin(a) * rr).normalize();
      const center = new T.Vector3(
        cx + nVec.x * rx * shell,
        cy + nVec.y * ry * shell,
        cz + nVec.z * rx * shell,
      );
      const smoothN = new T.Vector3(center.x, (center.y - 5.95) * 1.15, center.z).normalize();
      // Alternate tangential and cross-pitched card orientations so crown stays full from EVERY camera angle!
      const side = new T.Vector3(-Math.sin(a), (i % 2 === 0 ? 0.24 : -0.22), Math.cos(a)).normalize();
      const up = new T.Vector3().crossVectors(nVec, side).normalize();
      const cardW = 3.15 + ((i * 5) % 4) * 0.24;
      const cardH = 2.95 + ((i * 3) % 4) * 0.22;
      const base = pos.length / 3;
      for (const [u, vv] of [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ]) {
        const p = center
          .clone()
          .addScaledVector(side, (u - 0.5) * cardW)
          .addScaledVector(up, (vv - 0.5) * cardH);
        pos.push(p.x, p.y, p.z);
        norm.push(smoothN.x, smoothN.y, smoothN.z);
        uv.push(u, vv);
      }
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    idxCounter++;
  }
  const geo = new T.BufferGeometry();
  geo.setAttribute("position", new T.Float32BufferAttribute(pos, 3));
  geo.setAttribute("normal", new T.Float32BufferAttribute(norm, 3));
  geo.setAttribute("uv", new T.Float32BufferAttribute(uv, 2));
  geo.setIndex(indices);
  geo.computeBoundingSphere();
  const windUniform = { value: 0 };
  const mat = new T.MeshLambertMaterial({
    map,
    emissive: new T.Color(0x1a2815),
    emissiveIntensity: 0.32,
    alphaTest: 0.42,
    side: T.DoubleSide,
  });
  const depthMat = new T.MeshDepthMaterial({
    depthPacking: T.RGBADepthPacking,
    map,
    alphaTest: 0.44,
    side: T.DoubleSide,
  });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.windTime = windUniform;
    shader.vertexShader =
      "uniform float windTime;\nvarying float vCrownAO;\n" +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
         float canopyMask = smoothstep(3.4, 8.6, position.y);
         vCrownAO = mix(0.56, 1.12, smoothstep(3.5, 8.8, position.y));
         #ifdef USE_INSTANCING
           vec3 instPos = instanceMatrix[3].xyz;
           float phase = windTime * 1.15 + instPos.x * 0.09 + instPos.z * 0.07;
         #else
           float phase = windTime * 1.15;
         #endif
         transformed.x += sin(phase) * 0.12 * canopyMask;
         transformed.z += cos(phase * 0.85) * 0.09 * canopyMask;`,
      );
    shader.fragmentShader =
      "varying float vCrownAO;\n" +
      shader.fragmentShader.replace(
        "#include <color_fragment>",
        `#include <color_fragment>
         diffuseColor.rgb *= vCrownAO;`,
      );
  };
  return { geo, mat, depthMat, map, windUniform };
}

function buildOrganicShrubAssets() {
  // Lush organic roadside evergreen privet / boxwood shrubs & spherical topiaries (replaces flat geometric box hedges!)
  const map = paintLeafClusterTexture(137, 760, 108, 31, 25, 256);
  function makeClusterGeo(lobes, baseY) {
    const pos = [];
    const norm = [];
    const uv = [];
    const indices = [];
    let idxCounter = 0;
    for (const [cx, cy, cz, rx, ry, rz, count, cardSz] of lobes) {
      for (let i = 0; i < count; i++) {
        const a = (i + idxCounter * 0.53) * 2.39996;
        const v = 0.85 - (1.45 * (i + 0.5)) / count;
        const rr = Math.sqrt(Math.max(0.05, 1 - v * v));
        const shell = 0.25 + 0.42 * (((i * 5 + idxCounter * 7) % 9) / 8);
        const nVec = new T.Vector3(Math.cos(a) * rr, Math.max(-0.2, v), Math.sin(a) * rr).normalize();
        const center = new T.Vector3(cx + nVec.x * rx * shell, cy + nVec.y * ry * shell, cz + nVec.z * rz * shell);
        const smoothN = new T.Vector3(center.x, (center.y - baseY) * 1.4 + 0.35, center.z).normalize();
        const side = new T.Vector3(-Math.sin(a), (i % 2 === 0 ? 0.18 : -0.18), Math.cos(a)).normalize();
        const up = new T.Vector3().crossVectors(nVec, side).normalize();
        const base = pos.length / 3;
        for (const [u, vv] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
          const p = center
            .clone()
            .addScaledVector(side, (u - 0.5) * cardSz)
            .addScaledVector(up, (vv - 0.5) * cardSz * 0.88);
          pos.push(p.x, Math.max(0.02, p.y), p.z);
          norm.push(smoothN.x, smoothN.y, smoothN.z);
          uv.push(u, vv);
        }
        indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
      idxCounter++;
    }
    const geo = new T.BufferGeometry();
    geo.setAttribute("position", new T.Float32BufferAttribute(pos, 3));
    geo.setAttribute("normal", new T.Float32BufferAttribute(norm, 3));
    geo.setAttribute("uv", new T.Float32BufferAttribute(uv, 2));
    geo.setIndex(indices);
    geo.computeBoundingSphere();
    return geo;
  }

  // Geometry A: Irregular sprawling roadside evergreen shrub thicket (~2.4m wide x 1.05m tall)
  const bushGeo = makeClusterGeo([
    [0.0, 0.56, 0.0, 0.95, 0.42, 0.65, 6, 1.38],
    [0.72, 0.48, 0.12, 0.68, 0.36, 0.52, 4, 1.18],
    [-0.70, 0.52, -0.10, 0.68, 0.38, 0.54, 4, 1.22],
  ], 0.25);

  // Geometry B: Sculpted Shanghai spherical boxwood shrub (球形灌木, ~1.35m diameter)
  const ballGeo = makeClusterGeo([
    [0.0, 0.72, 0.0, 0.58, 0.56, 0.58, 10, 1.18],
  ], 0.55);

  const mat = new T.MeshLambertMaterial({
    map,
    emissive: new T.Color(0x132011),
    emissiveIntensity: 0.28,
    alphaTest: 0.40,
    side: T.DoubleSide,
  });
  return { bushGeo, ballGeo, mat, map };
}

function createTreeShadowMaterial() {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const ctx = c.getContext("2d");
  const g = ctx.createRadialGradient(32, 32, 4, 32, 32, 30);
  g.addColorStop(0, "rgba(12, 20, 14, 0.42)");
  g.addColorStop(0.55, "rgba(12, 20, 14, 0.22)");
  g.addColorStop(1, "rgba(12, 20, 14, 0.0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new T.CanvasTexture(c);
  return {
    geo: new T.PlaneGeometry(5.6, 5.6).rotateX(-Math.PI / 2),
    mat: new T.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }),
    tex,
  };
}

function buildLampGeometry() {
  const pole = new T.CylinderGeometry(0.065, 0.11, 7.6, 6).translate(0, 3.8, 0);
  const arm = new T.BoxGeometry(1.7, 0.09, 0.09).translate(0.85, 7.45, 0);
  const head = new T.BoxGeometry(0.52, 0.11, 0.24).translate(1.55, 7.38, 0);
  const parts = [pole, arm, head].map((g) => g.toNonIndexed());
  pole.dispose();
  arm.dispose();
  head.dispose();
  const merged = mergeGeometries(parts, false);
  parts.forEach((p) => p.dispose());
  return merged;
}

function createStreetSignMesh(r1, r2, x, y, z) {
  const group = new T.Group();
  group.position.set(x, y, z);

  // Metallic galvanized post (3.3m tall)
  const pole = new T.Mesh(
    new T.CylinderGeometry(0.06, 0.075, 3.4, 8),
    new T.MeshStandardMaterial({ color: 0x6f777c, metalness: 0.35, roughness: 0.55 }),
  );
  pole.position.y = 1.7;
  group.add(pole);

  // Authentic Chinese blue-and-white reflective street intersection board
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 176;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#165094";
  ctx.fillRect(0, 0, 512, 176);
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 8;
  ctx.strokeRect(8, 8, 496, 160);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(24, 92, 464, 3);
  ctx.font = "bold 46px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(r1.slice(0, 10), 256, 52, 456);
  ctx.font = "bold 36px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
  ctx.fillStyle = "#e8f2ff";
  ctx.fillText(`× ${r2.slice(0, 10)}`, 256, 132, 456);

  const tex = new T.CanvasTexture(canvas);
  tex.colorSpace = T.SRGBColorSpace;
  const board = new T.Mesh(
    new T.BoxGeometry(2.3, 0.78, 0.08),
    new T.MeshBasicMaterial({ map: tex }),
  );
  board.position.y = 3.2;
  group.add(board);
  group.userData = { tex, board };
  return group;
}

function createBusStopMesh(name, sub, x, y, z) {
  const group = new T.Group();
  group.position.set(x, y, z);

  // Authentic Chinese standing stainless bus stop pole (2.9m tall)
  const pole = new T.Mesh(
    new T.CylinderGeometry(0.055, 0.068, 2.9, 8),
    new T.MeshStandardMaterial({ color: 0x8d979f, metalness: 0.45, roughness: 0.4 }),
  );
  pole.position.y = 1.45;
  group.add(pole);

  const canvas = document.createElement("canvas");
  canvas.width = 480;
  canvas.height = 240;
  const ctx = canvas.getContext("2d");
  // Crisp white body with transit-blue header band
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 480, 240);
  ctx.fillStyle = "#1264a3";
  ctx.fillRect(0, 0, 480, 68);
  ctx.strokeStyle = "#1264a3";
  ctx.lineWidth = 8;
  ctx.strokeRect(4, 4, 472, 232);

  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 32px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("公交车站 · BUS", 240, 35);

  ctx.fillStyle = "#132230";
  ctx.font = "bold 42px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
  ctx.fillText((name || "公交站").slice(0, 11), 240, 126, 444);

  if (sub) {
    ctx.fillStyle = "#156099";
    ctx.font = "bold 28px 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
    ctx.fillText(sub.slice(0, 24), 240, 192, 444);
  }

  const tex = new T.CanvasTexture(canvas);
  tex.colorSpace = T.SRGBColorSpace;
  const board = new T.Mesh(
    new T.BoxGeometry(1.55, 0.82, 0.08),
    new T.MeshBasicMaterial({ map: tex }),
  );
  board.position.y = 2.45;
  group.add(board);
  group.userData = { tex, board };
  return group;
}

function createTrafficSignalAssets() {
  const bodyMat = new T.MeshStandardMaterial({ color: 0x5c646b, roughness: 0.50, metalness: 0.38 });
  const redMat = new T.MeshBasicMaterial({ color: 0xff3b30 });
  const greenMat = new T.MeshBasicMaterial({ color: 0x2fd158 });

  // Sleek Shanghai Pudong galvanized cantilever traffic signal gantry (6.2m mast + 3.5m overhang arm + hooded signal head!)
  const baseFlange = new T.CylinderGeometry(0.18, 0.22, 0.45, 8).translate(0, 0.22, 0);
  const post = new T.CylinderGeometry(0.11, 0.15, 6.2, 8).translate(0, 3.1, 0);
  const arm = new T.CylinderGeometry(0.075, 0.095, 3.5, 7);
  arm.rotateZ(Math.PI / 2);
  arm.translate(1.70, 5.90, 0);
  const housing = new T.BoxGeometry(0.46, 1.18, 0.36).translate(2.75, 5.78, 0);
  const visor1 = new T.BoxGeometry(0.42, 0.07, 0.28).translate(2.75, 6.24, 0.24);
  const visor2 = new T.BoxGeometry(0.42, 0.07, 0.28).translate(2.75, 5.84, 0.24);
  const visor3 = new T.BoxGeometry(0.42, 0.07, 0.28).translate(2.75, 5.44, 0.24);
  const parts = [baseFlange, post, arm, housing, visor1, visor2, visor3].map((g) => g.toNonIndexed());
  parts.forEach((p, idx) => {
    if (idx === 0) baseFlange.dispose();
  });
  post.dispose();
  arm.dispose();
  housing.dispose();
  visor1.dispose();
  visor2.dispose();
  visor3.dispose();
  const bodyGeo = mergeGeometries(parts, false);
  parts.forEach((p) => p.dispose());

  const redGeo = new T.CircleGeometry(0.14, 12).translate(2.75, 6.08, 0.19);
  const greenGeo = new T.CircleGeometry(0.14, 12).translate(2.75, 5.36, 0.19);
  return { bodyGeo, redGeo, greenGeo, bodyMat, redMat, greenMat };
}

function disposeSignGroup(sm) {
  if (!sm) return;
  if (sm.userData?.ownGeos || sm.userData?.ownMats) {
    disposeSpatialSignMesh(sm);
    return;
  }
  sm.userData.tex?.dispose();
  sm.traverse((obj) => {
    obj.geometry?.dispose?.();
    obj.material?.dispose?.();
  });
}

function buildZebraCrossingMesh(crossings, ground) {
  if (!crossings.length) return null;
  const positions = [];
  const indices = [];
  for (const [cx, cz, angle, roadW] of crossings) {
    const dirX = Math.cos(angle);
    const dirZ = Math.sin(angle);
    const perpX = -dirZ;
    const perpZ = dirX;
    const span = Math.max(5, Math.min(18, roadW || 8));
    const stripeCount = Math.max(4, Math.floor(span / 1.15));
    const stripeLen = 3.2;
    const stripeHalfW = 0.24;
    for (let s = 0; s < stripeCount; s++) {
      const offset = ((s + 0.5) / stripeCount - 0.5) * (span - 0.8);
      const sx = cx + perpX * offset;
      const sz = cz + perpZ * offset;
      const base = positions.length / 3;
      const corners = [
        [sx - dirX * stripeLen * 0.5 - perpX * stripeHalfW, sz - dirZ * stripeLen * 0.5 - perpZ * stripeHalfW],
        [sx + dirX * stripeLen * 0.5 - perpX * stripeHalfW, sz + dirZ * stripeLen * 0.5 - perpZ * stripeHalfW],
        [sx + dirX * stripeLen * 0.5 + perpX * stripeHalfW, sz + dirZ * stripeLen * 0.5 + perpZ * stripeHalfW],
        [sx - dirX * stripeLen * 0.5 + perpX * stripeHalfW, sz - dirZ * stripeLen * 0.5 + perpZ * stripeHalfW],
      ];
      for (const [px, pz] of corners) {
        positions.push(px, ground(px, pz) + 0.11, pz);
      }
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }
  if (!positions.length) return null;
  const geo = new T.BufferGeometry();
  geo.setAttribute("position", new T.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeBoundingSphere();
  const mesh = new T.Mesh(
    geo,
    new T.MeshBasicMaterial({
      color: 0xdcded8,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      side: T.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -5,
      polygonOffsetUnits: -5,
    }),
  );
  mesh.renderOrder = 5;
  return mesh;
}

export async function createImmersiveWorld({
  container,
  packId,
  initialGeo,
  routeCoords,
  routeSteps: initialRouteSteps = [],
  routeTargetName: initialRouteTargetName = "",
  photoPlaces = [],
  extraPois = [],
  lighting = "day",
  sceneStyle: initialSceneStyle = "hd",
  hide3DSigns = false,
  signal,
  onHudUpdate,
}) {
  const pack = await loadPackManifest(packId, signal);
  const project = packProjection(pack);
  const basePath = `/models/immersive/${packId}/`;

  // Load terrain + 10km aerial + 3.6km high-res core orthophoto + optional Blender 5km roadside manifest + 2D building blueprint concurrently!
  const [demBuf, satBlob, coreBlob, blenderMan, plan2dData] = await Promise.all([
    fetchPackResource(`${basePath}terrain.i16.gz`, signal)
      .then((r) => r.arrayBuffer())
      .then((buf) => gunzipBuffer(buf)),
    fetchPackResource(`${basePath}satellite_10km.webp`, signal).then((r) => r.blob()),
    fetchPackResource(`${basePath}core_hires.webp`, signal)
      .then((r) => r.blob())
      .catch(() => null),
    pack.blender5km?.manifestFile
      ? fetchPackResource(`${basePath}${pack.blender5km.manifestFile}`, signal)
          .then((r) => r.json())
          .catch(() => null)
      : Promise.resolve(null),
    pack.blender5km
      ? fetchPackResource(`${basePath}blender_5km/plan2d.json.gz`, signal)
          .then((r) => r.arrayBuffer())
          .then((buf) => gunzipBuffer(buf))
          .then((raw) => JSON.parse(new TextDecoder("utf-8").decode(raw)))
          .catch(() => null)
      : Promise.resolve(null),
  ]);
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

  const hasBlender5km = Boolean(blenderMan?.chunks?.length);
  const blenderGrid = hasBlender5km ? blenderMan.grid : null;
  const blenderCenter = hasBlender5km ? blenderMan.center : null;

  // Spatial 250m index for 2D Building Blueprint footprints & attributes (`plan2d.json.gz`) + 5km canal polygons
  const PLAN2D_CELL = 250;
  const plan2dBuckets = new Map();
  const plan2dWaterBoxes = [];
  if (plan2dData?.buildings?.length) {
    for (const b of plan2dData.buildings) {
      if (!Array.isArray(b.p) || b.p.length < 3) continue;
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (let i = 0; i < b.p.length; i++) {
        const px = b.p[i][0], pz = b.p[i][1];
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (pz < minZ) minZ = pz;
        if (pz > maxZ) maxZ = pz;
      }
      b._bbox = [minX, minZ, maxX, maxZ];
      const k = `${Math.floor(b.cx / PLAN2D_CELL)}:${Math.floor(b.cz / PLAN2D_CELL)}`;
      let arr = plan2dBuckets.get(k);
      if (!arr) {
        arr = [];
        plan2dBuckets.set(k, arr);
      }
      arr.push(b);
    }
  }
  if (plan2dData?.water?.length) {
    for (const ring of plan2dData.water) {
      if (!Array.isArray(ring) || ring.length < 3) continue;
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (let i = 0; i < ring.length; i++) {
        const px = ring[i][0], pz = ring[i][1];
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (pz < minZ) minZ = pz;
        if (pz > maxZ) maxZ = pz;
      }
      plan2dWaterBoxes.push({ minX, minZ, maxX, maxZ, ring });
    }
  }

  function pointInFootprint2D(x, z, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], zi = ring[i][1];
      const xj = ring[j][0], zj = ring[j][1];
      const intersect = zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi || 1e-6) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function lookupBuildingPlan(xOrPoi, zArg, nameHint = "") {
    if (plan2dBuckets.size === 0) return null;
    let qx = xOrPoi;
    let qz = zArg;
    let hint = nameHint;
    let subHint = "";
    if (xOrPoi && typeof xOrPoi === "object") {
      if (Number.isFinite(xOrPoi.x) && Number.isFinite(xOrPoi.z)) {
        qx = xOrPoi.x;
        qz = xOrPoi.z;
      } else if (Number.isFinite(xOrPoi.lat) && Number.isFinite(xOrPoi.lon)) {
        const loc = project.toLocal(xOrPoi);
        qx = loc.x;
        qz = loc.z;
      }
      hint = xOrPoi.name || hint;
      subHint = xOrPoi.sub || "";
    }
    if (!Number.isFinite(qx) || !Number.isFinite(qz)) return null;
    const gx = Math.floor(qx / PLAN2D_CELL);
    const gz = Math.floor(qz / PLAN2D_CELL);
    const cleanHint = String(hint || "").replace(/\s+/g, "");
    let best = null;
    let bestScore = Infinity;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = plan2dBuckets.get(`${gx + dx}:${gz + dz}`);
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const b = list[i];
          const d = Math.hypot(b.cx - qx, b.cz - qz);
          if (d > 46) continue;
          const [x0, z0, x1, z1] = b._bbox;
          const inBox = qx >= x0 - 2.5 && qx <= x1 + 2.5 && qz >= z0 - 2.5 && qz <= z1 + 2.5;
          const inside = inBox && pointInFootprint2D(qx, qz, b.p);
          const nameMatch =
            cleanHint && b.n && (cleanHint.includes(b.n) || b.n.includes(cleanHint));
          const score = (inside ? -120 : 0) + (nameMatch ? -60 : 0) + d;
          if (score < bestScore) {
            bestScore = score;
            best = b;
          }
        }
      }
    }
    if (!best) return null;
    const [bx0, bz0, bx1, bz1] = best._bbox;
    const mFloor = String(subHint).match(/(\d+)\s*层/);
    const exactFloors = mFloor ? Number(mFloor[1]) : best.f || Math.max(1, Math.round((best.h || 18) / 3));
    const exactHeight = mFloor ? Math.round(exactFloors * 3.0 * 10) / 10 : best.h || 18;
    return {
      id: best.id,
      name: best.n || "",
      compound: best.c || "",
      floors: exactFloors,
      heightM: exactHeight,
      use: best.u || "住宅建筑",
      road: best.rd || "",
      roof: best.rf === "pitched" ? "坡屋顶" : "平屋顶",
      shops: best.sh || [],
      spanL: Math.max(4, Math.round(Math.max(bx1 - bx0, bz1 - bz0))),
      spanW: Math.max(4, Math.round(Math.min(bx1 - bx0, bz1 - bz0))),
      footprint: best.p,
    };
  }

  // Spatial 250m hash for 3D Blender canal bridges (e.g. 五灶港桥) so ground(x,z) & 3D nav arrows arch smoothly over bridges!
  const BRIDGE_CELL = 250;
  const blenderBridgeBuckets = new Map();
  if (hasBlender5km && Array.isArray(blenderMan.bridges)) {
    for (const br of blenderMan.bridges) {
      const pts = br.p;
      if (!pts || pts.length < 2) continue;
      const cum = [0];
      let minX = pts[0][0], maxX = pts[0][0], minZ = pts[0][1], maxZ = pts[0][1];
      for (let i = 1; i < pts.length; i++) {
        cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
        if (pts[i][0] < minX) minX = pts[i][0];
        if (pts[i][0] > maxX) maxX = pts[i][0];
        if (pts[i][1] < minZ) minZ = pts[i][1];
        if (pts[i][1] > maxZ) maxZ = pts[i][1];
      }
      const total = cum[cum.length - 1] || 1;
      const item = { w: br.w || 8, pts, cum, total, r2: ((br.w || 8) * 0.85 + 4.5) ** 2 };
      const pad = (br.w || 8) + 6;
      const cx0 = Math.floor((minX - pad) / BRIDGE_CELL);
      const cx1 = Math.floor((maxX + pad) / BRIDGE_CELL);
      const cz0 = Math.floor((minZ - pad) / BRIDGE_CELL);
      const cz1 = Math.floor((maxZ + pad) / BRIDGE_CELL);
      for (let bx = cx0; bx <= cx1; bx++) {
        for (let bz = cz0; bz <= cz1; bz++) {
          const bk = `${bx}:${bz}`;
          let list = blenderBridgeBuckets.get(bk);
          if (!list) {
            list = [];
            blenderBridgeBuckets.set(bk, list);
          }
          list.push(item);
        }
      }
    }
  }

  // Spatial 250m hash for Blender sidewalk tree pits (树池) + S32 elevated viaduct clearance (zero trees poking through overpass!)
  const blenderTreePitBuckets = new Map();
  if (hasBlender5km && Array.isArray(blenderMan.treePits)) {
    for (const pt of blenderMan.treePits) {
      if (!Array.isArray(pt) || pt.length < 2) continue;
      const bk = `${Math.floor(pt[0] / BRIDGE_CELL)}:${Math.floor(pt[1] / BRIDGE_CELL)}`;
      let list = blenderTreePitBuckets.get(bk);
      if (!list) {
        list = [];
        blenderTreePitBuckets.set(bk, list);
      }
      list.push(pt);
    }
  }
  const blenderElevatedSegs = [];
  if (hasBlender5km && Array.isArray(blenderMan.elevated)) {
    for (const ev of blenderMan.elevated) {
      const pts = ev?.p;
      if (!Array.isArray(pts) || pts.length < 2) continue;
      const clearR = (ev.w || 18) * 0.5 + 4.5;
      const r2 = clearR * clearR;
      for (let i = 1; i < pts.length; i++) {
        blenderElevatedSegs.push([pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], r2]);
      }
    }
  }
  const blenderShopBuckets = new Map();
  const blenderShopPois = [];
  if (hasBlender5km && Array.isArray(blenderMan.shops)) {
    for (const sh of blenderMan.shops) {
      if (!sh || !Number.isFinite(sh.x) || !Number.isFinite(sh.z)) continue;
      const bk = `${Math.floor(sh.x / BRIDGE_CELL)}:${Math.floor(sh.z / BRIDGE_CELL)}`;
      let list = blenderShopBuckets.get(bk);
      if (!list) {
        list = [];
        blenderShopBuckets.set(bk, list);
      }
      list.push(sh);
      if (sh.n) {
        blenderShopPois.push({
          id: sh.id,
          name: sh.n,
          type: sh.cat || "shop",
          pal: sh.pal || "",
          sub: sh.sub || "",
          x: sh.x,
          z: sh.z,
          ...project.toGeo(sh.x, sh.z),
        });
      }
    }
  }
  const blenderShrubBuckets = new Map();
  if (hasBlender5km && Array.isArray(blenderMan.shrubs)) {
    for (const sb of blenderMan.shrubs) {
      if (!Array.isArray(sb) || sb.length < 3) continue;
      const bk = `${Math.floor(sb[0] / BRIDGE_CELL)}:${Math.floor(sb[2] / BRIDGE_CELL)}`;
      let list = blenderShrubBuckets.get(bk);
      if (!list) {
        list = [];
        blenderShrubBuckets.set(bk, list);
      }
      list.push(sb);
    }
  }

  const [satBitmap, coreBitmap] = await Promise.all([
    createImageBitmap(satBlob, { colorSpaceConversion: "none" }),
    coreBlob
      ? createImageBitmap(coreBlob, { colorSpaceConversion: "none" })
      : Promise.resolve(null),
  ]);
  if (signal?.aborted) {
    satBitmap.close();
    coreBitmap?.close();
    throw new DOMException("Aborted", "AbortError");
  }

  const rawHeights = new Int16Array(demBuf);
  const rawN = pack.gridSize;
  const half = pack.halfWidth;
  // Decimate 721x721 terrain (1.03M triangles!) -> 181x181 (64.8k triangles = 16x less vertex cost, identical visual hills!)
  const targetSegs = Math.min(180, rawN - 1);
  const n = targetSegs + 1;
  const heights = new Int16Array(n * n);
  for (let r = 0; r < n; r++) {
    const sr = Math.min(rawN - 1, Math.round((r * (rawN - 1)) / targetSegs));
    for (let c = 0; c < n; c++) {
      const sc = Math.min(rawN - 1, Math.round((c * (rawN - 1)) / targetSegs));
      heights[r * n + c] = rawHeights[sr * rawN + sc];
    }
  }
  function ground(x, z) {
    // Exact barycentric interpolation matching Three.js PlaneGeometry triangles (a,b,d) and (b,c,d)
    // so road ribbons NEVER clip through terrain triangle ridges!
    const c = T.MathUtils.clamp(((x + half) / (2 * half)) * (n - 1), 0, n - 1.001);
    const r = T.MathUtils.clamp(((z + half) / (2 * half)) * (n - 1), 0, n - 1.001);
    const j = Math.floor(r),
      i = Math.floor(c),
      k = j * n + i,
      u = c - i,
      v = r - j;
    const hA = heights[k];
    const hD = heights[k + 1];
    const hB = heights[k + n];
    const hC = heights[k + n + 1];
    const h =
      u + v <= 1
        ? hA + u * (hD - hA) + v * (hB - hA)
        : hC + (1 - u) * (hB - hC) + (1 - v) * (hD - hC);
    let baseH = 0.1 * h;
    if (blenderBridgeBuckets.size > 0) {
      const list = blenderBridgeBuckets.get(
        `${Math.floor(x / BRIDGE_CELL)}:${Math.floor(z / BRIDGE_CELL)}`,
      );
      if (list) {
        let bestLift = 0;
        for (let bIdx = 0; bIdx < list.length; bIdx++) {
          const br = list[bIdx];
          for (let s = 1; s < br.pts.length; s++) {
            const ax = br.pts[s - 1][0], az = br.pts[s - 1][1];
            const bx = br.pts[s][0], bz = br.pts[s][1];
            const vx = bx - ax, vz = bz - az;
            const len2 = vx * vx + vz * vz;
            if (len2 < 0.01) continue;
            const t = Math.max(0, Math.min(1, ((x - ax) * vx + (z - az) * vz) / len2));
            const dx = ax + vx * t - x;
            const dz = az + vz * t - z;
            if (dx * dx + dz * dz <= br.r2) {
              const sFrac = (br.cum[s - 1] + Math.sqrt(len2) * t) / br.total;
              const arch = Math.sin(Math.max(0, Math.min(1, sFrac)) * Math.PI) * 0.92;
              if (arch > bestLift) bestLift = arch;
            }
          }
        }
        baseH += bestLift;
      }
    }
    return baseH;
  }

  // Avoid expensive 4x MSAA on large HiDPI screens (saves 3x-4x GPU fillrate while keeping crisp text HUD!)
  const useAA = (container.clientWidth || 1280) * (container.clientHeight || 720) < 950_000;
  const renderer = new T.WebGLRenderer({
    antialias: useAA,
    alpha: false,
    powerPreference: "high-performance",
  });
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.00;
  container.append(renderer.domElement);

  const scene = new T.Scene();
  const atmosphere = createAtmosphereUniforms(lighting);
  scene.background = atmosphere.fogColor.value.clone();
  const skyDome = createSkyDome(atmosphere, 7600);
  scene.add(skyDome);

  // Balanced Shanghai humid daylight (crisp sun-vs-shade contrast without washing out light stucco or white markings!)
  const hemiLight = new T.HemisphereLight(0xddeaf5, 0x7c7a70, 0.92);
  const sunLight = new T.DirectionalLight(0xfff7ea, 2.05);
  sunLight.position.set(-140, 210, 95);
  scene.add(hemiLight, sunLight);

  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  const satTex = new T.Texture(satBitmap);
  satTex.colorSpace = T.SRGBColorSpace;
  satTex.anisotropy = maxAniso;
  satTex.needsUpdate = true;

  const coreTex = coreBitmap ? new T.Texture(coreBitmap) : satTex;
  if (coreBitmap) {
    coreTex.colorSpace = T.SRGBColorSpace;
    coreTex.anisotropy = maxAniso;
    coreTex.needsUpdate = true;
  }
  const coreHalf = pack.coreImagery?.halfWidth || 1800;

  const coreRectVec = coreBitmap
    ? new T.Vector4(-coreHalf, -coreHalf, coreHalf * 2, coreHalf * 2)
    : new T.Vector4(0, 0, -1, -1);

  // Fast 1-time CPU satellite pixel lookup (512x512 core + 256x256 outer) so 3D trees spawn on REAL satellite foliage
  // and inherit the authentic neighborhood canopy hue (<2ms startup cost)!
  function extractPixelSampler(bmp, dim) {
    if (!bmp) return null;
    try {
      const c = document.createElement("canvas");
      c.width = c.height = dim;
      const cx = c.getContext("2d", { willReadFrequently: true });
      cx.drawImage(bmp, 0, 0, dim, dim);
      return { data: cx.getImageData(0, 0, dim, dim).data, dim };
    } catch {
      return null;
    }
  }
  const coreCpu = extractPixelSampler(coreBitmap, 512);
  const satCpu = extractPixelSampler(satBitmap, 256);

  function sampleSatPixel(x, z) {
    let buf = satCpu;
    let u = x / (2 * half) + 0.5;
    // Canvas row 0 is North (-Z), whereas WebGL Texture with flipY=true has row 0 at South (+Z)?
    // Wait: Three.js Texture(ImageBitmap) defaults to flipY=true, meaning UV v=0 is bottom of image (+Z -> uv.y = z/(2*half)+0.5 -> v=1 at +Z? No: PlaneGeometry rotated -PI/2 has Z=-half -> uv.y=1 (top of image, row 0), Z=+half -> uv.y=0 (bottom of image, row dim-1)!
    // And in COMMON_GLSL: uv = xz / (2*halfWidth) + 0.5 -> at z=-half, uv.y=0; with Texture.flipY=true, uv.y=0 samples bottom? Wait: let's check coreRect in COMMON_GLSL: q = (xz - rect.xy)/rect.zw -> at z=-coreHalf, q.y=0! With coreTex.flipY=true (default), texture2D(q.y=0) samples bottom unless flipY matches!
    let vRow = z / (2 * half) + 0.5;
    if (coreCpu && Math.abs(x) < coreHalf * 0.96 && Math.abs(z) < coreHalf * 0.96) {
      buf = coreCpu;
      u = (x + coreHalf) / (2 * coreHalf);
      vRow = (z + coreHalf) / (2 * coreHalf);
    }
    if (!buf || u < 0 || u >= 1 || vRow < 0 || vRow >= 1) {
      return { r: 0.25, g: 0.30, b: 0.24, luma: 0.28, greenExcess: 0.04 };
    }
    const px = Math.min(buf.dim - 1, Math.max(0, Math.floor(u * buf.dim)));
    const py = Math.min(buf.dim - 1, Math.max(0, Math.floor(vRow * buf.dim)));
    const idx = (py * buf.dim + px) * 4;
    const r = buf.data[idx] / 255;
    const g = buf.data[idx + 1] / 255;
    const b = buf.data[idx + 2] / 255;
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    return { r, g, b, luma, greenExcess: g - Math.max(r, b) };
  }

  const sharedUniforms = {
    ...atmosphere,
    baseMap: { value: satTex },
    coreMap: { value: coreTex },
    coreRect: { value: coreRectVec.clone() },
    prevDetailMap: { value: coreTex },
    prevDetailRect: { value: new T.Vector4(0, 0, -1, -1) },
    detailMap: { value: coreTex },
    detailRect: { value: new T.Vector4(0, 0, -1, -1) },
    halfWidth: { value: half },
    waterTime: { value: 0 },
  };

  // Pillar 5.3: Real-time Procedural Physical Sky-Ground PMREM IBL so low-roughness windows, shopfronts, guardrails & canal water reflect authentic Shanghai sky horizon!
  const pmremGenerator = new T.PMREMGenerator(renderer);
  const envSkyScene = new T.Scene();
  const envSkyDome = createSkyDome(sharedUniforms, 65);
  envSkyScene.add(envSkyDome);
  let envRenderTarget = null;
  function bakeSkyEnvironment(nightMix = 0) {
    const nextRT = pmremGenerator.fromScene(envSkyScene, 0.025);
    if (envRenderTarget) envRenderTarget.dispose();
    envRenderTarget = nextRT;
    scene.environment = envRenderTarget.texture;
    if ("environmentIntensity" in scene) {
      scene.environmentIntensity = 0.36 * (1 - nightMix * 0.45);
    }
  }
  bakeSkyEnvironment(atmosphere.nightMix?.value || 0);

  // Dual-ring live satellite orthophoto streaming:
  // - Mid ring (prevDetailMap): z=18 (6x6 = 1536x1536, ~800m x 800m at 0.52 m/px) for crisp neighborhood context!
  // - Fine ring (detailMap):    z=19 (4x4 = 1024x1024, ~260m x 260m at 0.26 m/px) for razor-sharp street & roof detail!
  let midPatchTex = null;
  let midPatchKey = "";
  let midPatchAbort = null;
  let livePatchTex = null;
  let livePatchKey = "";
  let livePatchAbort = null;
  let liveSatelliteReady = false;
  const useArchiveImagery = pack.anchorId === "ruiheyuan";

  function streamTileRing({
    z,
    span,
    bucketDiv,
    currentKey,
    setKey,
    prevAbort,
    setAbort,
    getTex,
    setTex,
    uniformMap,
    uniformRect,
    force,
  }) {
    if (dead || signal?.aborted || navigator.onLine === false) return;
    const geo = project.toGeo(player.x, player.z);
    const gridN = 2 ** z;
    const cx = Math.floor(((geo.lon + 180) / 360) * gridN);
    const cy = Math.floor(
      ((1 - Math.log(Math.tan(geo.lat * RAD) + 1 / Math.cos(geo.lat * RAD)) / Math.PI) / 2) *
        gridN,
    );
    const bucketKey = `${z}:${Math.floor(cx / bucketDiv)}:${Math.floor(cy / bucketDiv)}`;
    if (!force && bucketKey === currentKey) return;
    setKey(bucketKey);

    prevAbort?.abort();
    const patchCtl = new AbortController();
    setAbort(patchCtl);
    const linkedAbort = () => patchCtl.abort();
    signal?.addEventListener("abort", linkedAbort, { once: true });

    const halfSpan = Math.floor(span / 2);
    const tx0 = cx - halfSpan;
    const ty0 = cy - halfSpan;
    const canvas = document.createElement("canvas");
    canvas.width = span * 256;
    canvas.height = span * 256;
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const west = (tx0 / gridN) * 360 - 180;
    const east = ((tx0 + span) / gridN) * 360 - 180;
    const north = Math.atan(Math.sinh(Math.PI * (1 - (2 * ty0) / gridN))) / RAD;
    const south = Math.atan(Math.sinh(Math.PI * (1 - (2 * (ty0 + span)) / gridN))) / RAD;
    const nw = project.toLocal({ lon: west, lat: north });
    const se = project.toLocal({ lon: east, lat: south });

    const jobs = [];
    for (let dy = 0; dy < span; dy++) {
      for (let dx = 0; dx < span; dx++) {
        const tx = tx0 + dx;
        const ty = ty0 + dy;
        const urls = resolveTileUrls({ z, x: tx, y: ty, archive: useArchiveImagery });
        jobs.push({
          dx,
          dy,
          dist: Math.hypot(dx - (halfSpan - 0.5), dy - (halfSpan - 0.5)),
          urls,
        });
      }
    }
    jobs.sort((a, b) => a.dist - b.dist);

    let okTiles = 0;
    let uploaded = 0;
    let patchTexture = null;
    let flushTimer = null;

    function publishProgressive() {
      clearTimeout(flushTimer);
      flushTimer = null;
      if (dead || patchCtl.signal.aborted || !okTiles || uploaded === okTiles) return;
      if (!patchTexture) {
        patchTexture = new T.CanvasTexture(canvas);
        patchTexture.flipY = false;
        patchTexture.colorSpace = T.SRGBColorSpace;
        patchTexture.generateMipmaps = false;
        patchTexture.minFilter = T.LinearFilter;
        patchTexture.magFilter = T.LinearFilter;
        const oldTex = getTex();
        setTex(patchTexture);
        uniformMap.value = patchTexture;
        uniformRect.value.set(nw.x, nw.z, se.x - nw.x, se.z - nw.z);
        if (oldTex) oldTex.dispose();
      }
      patchTexture.needsUpdate = true;
      uploaded = okTiles;
      liveSatelliteReady = true;
      lastActiveAt = performance.now();
    }

    const queue = [...jobs];
    async function worker() {
      while (queue.length) {
        if (dead || patchCtl.signal.aborted) return;
        const job = queue.shift();
        try {
          const bmp = await loadTileBitmap(job.urls, patchCtl.signal);
          if (dead || patchCtl.signal.aborted) {
            bmp.close?.();
            return;
          }
          ctx.drawImage(bmp, job.dx * 256, job.dy * 256, 256, 256);
          bmp.close?.();
          okTiles++;
          if (okTiles === 4 || okTiles - uploaded >= 16) publishProgressive();
          else if (!flushTimer) flushTimer = setTimeout(publishProgressive, 750);
        } catch {
          /* offline or single tile unavailable: transparent pixel falls back to outer ring */
        }
      }
    }

    void Promise.all([worker(), worker(), worker(), worker()]).then(() => {
      clearTimeout(flushTimer);
      signal?.removeEventListener("abort", linkedAbort);
      publishProgressive();
    });
  }

  function refreshLiveSatellitePatch(force = false) {
    streamTileRing({
      z: 19,
      span: 4,
      bucketDiv: 2,
      currentKey: livePatchKey,
      setKey: (k) => {
        livePatchKey = k;
      },
      prevAbort: livePatchAbort,
      setAbort: (a) => {
        livePatchAbort = a;
      },
      getTex: () => livePatchTex,
      setTex: (t) => {
        livePatchTex = t;
      },
      uniformMap: sharedUniforms.detailMap,
      uniformRect: sharedUniforms.detailRect,
      force,
    });
    streamTileRing({
      z: 18,
      span: 6,
      bucketDiv: 2,
      currentKey: midPatchKey,
      setKey: (k) => {
        midPatchKey = k;
      },
      prevAbort: midPatchAbort,
      setAbort: (a) => {
        midPatchAbort = a;
      },
      getTex: () => midPatchTex,
      setTex: (t) => {
        midPatchTex = t;
      },
      uniformMap: sharedUniforms.prevDetailMap,
      uniformRect: sharedUniforms.prevDetailRect,
      force,
    });
  }

  const terrainPlane = new T.PlaneGeometry(2 * half, 2 * half, n - 1, n - 1);
  terrainPlane.rotateX(-Math.PI / 2);
  const tPos = terrainPlane.attributes.position;
  for (let i = 0; i < tPos.count; i++) {
    let ty = heights[i] * 0.1;
    if (blenderGrid) {
      const tx = tPos.getX(i);
      const tz = tPos.getZ(i);
      if (
        tx > blenderGrid.xMin + 90 &&
        tx < blenderGrid.xMax - 90 &&
        tz > blenderGrid.zMin + 90 &&
        tz < blenderGrid.zMax - 90
      ) {
        // Depress fallback terrain below carved -1.55m Blender river channels so 五灶港 & canals never poke through!
        ty -= 2.65;
      }
    }
    tPos.setY(i, ty);
  }
  terrainPlane.computeVertexNormals();
  const terrainMat = createRealisticTerrainMaterial(sharedUniforms);
  const buildingMat = createRealisticBuildingMaterial(sharedUniforms);
  const surface = new T.Mesh(terrainPlane, terrainMat);
  scene.add(surface);

  const blenderGroup = new T.Group();
  const buildingsGroup = new T.Group();
  const streetsGroup = new T.Group();
  const nearbySignsGroup = new T.Group();
  const shopFasciaGroup = new T.Group();
  const routeGroup = new T.Group();
  const treeStreamGroup = new T.Group();
  const shrubStreamGroup = new T.Group();
  const playCenter = blenderCenter
    ? { x: blenderCenter.x, z: blenderCenter.z, name: blenderCenter.name || "瑞和苑东门" }
    : { x: 0, z: 0, name: pack.name };
  const playRadius = blenderGrid?.radiusMeters || Math.min(5000, half - 200);
  if (sharedUniforms.playRadius) sharedUniforms.playRadius.value = playRadius;

  // Real-time player-following directional sun shadow map (1024x1024, ±135m, 4-tap soft PCF + tree canopy shadows!)
  const shadowRT = new T.WebGLRenderTarget(1024, 1024, {
    minFilter: T.NearestFilter,
    magFilter: T.NearestFilter,
    format: T.RGBAFormat,
  });
  const shadowCam = new T.OrthographicCamera(-135, 135, 135, -135, 15, 580);
  const shadowDepthMat = new T.MeshDepthMaterial({
    depthPacking: T.RGBADepthPacking,
    side: T.FrontSide,
  });
  const shadowBiasMat = new T.Matrix4().set(
    0.5, 0, 0, 0.5,
    0, 0.5, 0, 0.5,
    0, 0, 0.5, 0.5,
    0, 0, 0, 1,
  );
  let lastShadowX = Infinity;
  let lastShadowZ = Infinity;
  let shadowDirty = true;

  // Shared materials for sunlit, shadow-receiving HD satellite-fused 5km game space
  const arterialMat = createSunlitRoadMaterial(sharedUniforms, false, true, -4, true);
  const localRoadMat = createSunlitRoadMaterial(sharedUniforms, false, false, -3, true);
  const serviceRoadMat = createSunlitRoadMaterial(sharedUniforms, false, false, -2, false);
  const footwayMat = createSunlitRoadMaterial(sharedUniforms, true, false, -2, false);
  const waterMat = createSatelliteWaterMaterial(sharedUniforms);
  const trunkGeo = buildBranchingTrunkGeometry();
  const treeCanopy = buildPhotorealTreeCanopy();
  const shrubAssets = buildOrganicShrubAssets();
  const treeShadow = createTreeShadowMaterial();
  const lampGeo = buildLampGeometry();
  const trunkMat = new T.MeshStandardMaterial({ vertexColors: true, color: 0xffffff, roughness: 0.96, metalness: 0.0 });
  const lampMat = new T.MeshStandardMaterial({ color: 0x9aa4ac, metalness: 0.45, roughness: 0.45 });
  const signalAssets = createTrafficSignalAssets();
  const livingTraffic = createLivingTrafficSystem(ground);
  livingTraffic.group.visible = false;
  const walkReticle = createWalkTargetReticle();
  const playerGuideArrow = createPlayerGuideArrow();

  // Player-centered lush botanical camphor tree streamer (720 closest street-pit & park camphor trees -> 3 draw calls!)
  const MAX_STREAM_TREES = 720;
  const streamTrunks = new T.InstancedMesh(trunkGeo, trunkMat, MAX_STREAM_TREES);
  const streamCanopies = new T.InstancedMesh(treeCanopy.geo, treeCanopy.mat, MAX_STREAM_TREES);
  const streamShadows = new T.InstancedMesh(treeShadow.geo, treeShadow.mat, MAX_STREAM_TREES);
  streamTrunks.count = 0;
  streamCanopies.count = 0;
  streamShadows.count = 0;
  streamTrunks.frustumCulled = false;
  streamCanopies.frustumCulled = false;
  streamShadows.frustumCulled = false;
  treeStreamGroup.add(streamShadows, streamTrunks, streamCanopies);

  // Player-centered organic roadside evergreen shrub & spherical boxwood streamer (2 draw calls -> replaces box hedges!)
  const MAX_STREAM_SHRUB_BUSHES = 780;
  const MAX_STREAM_SHRUB_BALLS = 220;
  const streamShrubBushes = new T.InstancedMesh(shrubAssets.bushGeo, shrubAssets.mat, MAX_STREAM_SHRUB_BUSHES);
  const streamShrubBalls = new T.InstancedMesh(shrubAssets.ballGeo, shrubAssets.mat, MAX_STREAM_SHRUB_BALLS);
  streamShrubBushes.count = 0;
  streamShrubBalls.count = 0;
  streamShrubBushes.frustumCulled = false;
  streamShrubBalls.frustumCulled = false;
  shrubStreamGroup.add(streamShrubBushes, streamShrubBalls);

  scene.add(
    blenderGroup,
    buildingsGroup,
    streetsGroup,
    treeStreamGroup,
    shrubStreamGroup,
    livingTraffic.group,
    nearbySignsGroup,
    shopFasciaGroup,
    routeGroup,
    walkReticle.group,
    playerGuideArrow.group,
  );

  // 250m spatial hash buckets per chunk so HUD & road-name queries run in O(1) (<0.5ms)
  const BUCKET_M = 250;
  const bKey = (bx, bz) => `${bx}:${bz}`;
  const chunkPoiBuckets = new Map();
  const chunkSignBuckets = new Map();
  const chunkRoadBuckets = new Map();
  let customLabelsMap = loadCustomBuildingLabels();

  // Pre-project real ground-level photographed landmarks / storefronts for VR visual comparison
  let localPhotoPlaces = [];
  function syncLocalPhotoPlaces(nextPhotos) {
    localPhotoPlaces = (nextPhotos || [])
      .filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon) && (p.photo || p.streetPhoto))
      .map((p) => {
        const loc = project.toLocal(p);
        return { ...p, x: loc.x, z: loc.z };
      });
  }
  syncLocalPhotoPlaces(photoPlaces);

  function findNearestRoadNameAt(x, z, maxD = 26) {
    if (!chunkRoadBuckets.size) return "";
    const rCells = Math.ceil(maxD / BUCKET_M);
    const cx = Math.floor(x / BUCKET_M);
    const cz = Math.floor(z / BUCKET_M);
    let bestName = "";
    let bestD2 = maxD * maxD;
    for (const bMap of chunkRoadBuckets.values()) {
      for (let dx = -rCells; dx <= rCells; dx++) {
        for (let dz = -rCells; dz <= rCells; dz++) {
          const list = bMap.get(bKey(cx + dx, cz + dz));
          if (!list) continue;
          for (const rd of list) {
            if (!rd.n || !isSurfaceRoad(rd)) continue;
            for (let i = 1; i < rd.p.length; i++) {
              const [ax, az] = rd.p[i - 1],
                [bx, bz] = rd.p[i];
              const vx = bx - ax,
                vz = bz - az;
              const len2 = vx * vx + vz * vz || 1;
              const t = Math.max(0, Math.min(1, ((x - ax) * vx + (z - az) * vz) / len2));
              const d2 = (x - (ax + vx * t)) ** 2 + (z - (az + vz * t)) ** 2;
              if (d2 < bestD2) {
                bestD2 = d2;
                bestName = rd.n;
              }
            }
          }
        }
      }
    }
    return bestName;
  }

  // Dynamic 3D navigation route state (animated road-surface chevron carpet + 3D raised arrows + 3D turn signposts)
  let localRoute = [];
  let routeCumulative = [0];
  let totalRouteLen = 0;
  let routeSteps = [];
  let rawProvidedSteps = initialRouteSteps || [];
  let routeTargetName = initialRouteTargetName || "目的地";
  let routeVisuals = null;
  let autoWalk = false;
  let routeProgress = 0;
  let pendingNavTargetXZ = null;
  let externalRouteNeedsRoadNames = false;
  let lastAutoRerouteAt = 0;
  let cachedQuickDest = null;
  let cachedQuickCell = "";

  function rebuildRouteVisuals(points, steps = [], targetName = "") {
    if (routeVisuals) {
      routeGroup.remove(routeVisuals.group);
      routeVisuals.dispose();
      routeVisuals = null;
    }
    if (!Array.isArray(points) || points.length < 2) {
      localRoute = [];
      routeCumulative = [0];
      totalRouteLen = 0;
      routeSteps = [];
      rawProvidedSteps = [];
      routeProgress = 0;
      autoWalk = false;
      externalRouteNeedsRoadNames = false;
      playerGuideArrow.update(false, 0, 0, 0, 0, 0);
      return;
    }
    rawProvidedSteps = steps || [];
    let missingRoadNames = 0;
    localRoute = points.map((p) => {
      const rn = p.roadName || findNearestRoadNameAt(p.x, p.z, 26);
      if (!rn) missingRoadNames++;
      return { x: p.x, z: p.z, roadName: rn };
    });
    externalRouteNeedsRoadNames = !chunkRoadBuckets.size && missingRoadNames > 0;
    routeCumulative = [0];
    for (let i = 1; i < localRoute.length; i++) {
      routeCumulative.push(
        routeCumulative[i - 1] +
          Math.hypot(localRoute[i].x - localRoute[i - 1].x, localRoute[i].z - localRoute[i - 1].z),
      );
    }
    totalRouteLen = routeCumulative.at(-1) || 0;
    routeProgress = 0;
    routeTargetName = targetName || routeTargetName || "目的地";
    routeSteps = normalizeRouteSteps(localRoute, routeCumulative, rawProvidedSteps, project);
    routeVisuals = buildNavigationRouteVisuals(localRoute, ground, routeTargetName);
    routeGroup.add(routeVisuals.group);
  }

  if (Array.isArray(routeCoords) && routeCoords.length >= 2) {
    rebuildRouteVisuals(
      routeCoords.map((p) => project.toLocal(p)),
      initialRouteSteps,
      initialRouteTargetName || "目的地",
    );
  }

  // Player / Camera state — 5km open-world satellite game space
  // viewMode: "walk" (1.95m street eye-level), "cruise" (14.5m low game drone), "elevated" (50m aerial overview)
  let sceneStyle = initialSceneStyle === "satellite" ? "satellite" : "hd";
  let showBuildings = true;
  const rawStart = initialGeo ? project.toLocal(initialGeo) : { x: 0, z: 0 };
  // Default Ruiheyuan 5km Blender scene starts right at 瑞和苑东门 (周东南路人行道) when opened at default center without a custom route!
  const spawnAtEastGate =
    hasBlender5km &&
    (!Array.isArray(routeCoords) || routeCoords.length < 2) &&
    Math.hypot(rawStart.x, rawStart.z) < 25;
  const startLocal = spawnAtEastGate ? { x: 319.8, z: 12.8 } : rawStart;
  const clampPlay = (x, z) => {
    const dx = x - playCenter.x;
    const dz = z - playCenter.z;
    const r = Math.hypot(dx, dz);
    if (r <= playRadius) return [x, z];
    const k = playRadius / r;
    return [playCenter.x + dx * k, playCenter.z + dz * k];
  };
  const [initX, initZ] = clampPlay(startLocal.x, startLocal.z);
  const player = {
    x: initX,
    z: initZ,
    yaw: spawnAtEastGate ? -0.48 : 0, // At 瑞和苑东门: frames 东门门楼 + 42号楼 + 周东南路盲道 + 香樟林荫道!
    pitch: sceneStyle === "satellite" ? -0.28 : -0.04,
    eyeHeight: sceneStyle === "satellite" ? 12.5 : 2.1,
    viewMode: "walk",
    elevated: false,
    stereo: false,
    moveForward: 0,
    turnRate: 0,
    speed: sceneStyle === "satellite" ? 5.8 : 4.2,
    walkPhase: 0,
    walkTarget: null,
  };
  const prefersReducedMotion =
    typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (localRoute.length >= 2) {
    player.x = localRoute[0].x;
    player.z = localRoute[0].z;
    player.yaw = Math.atan2(
      localRoute[1].x - localRoute[0].x,
      -(localRoute[1].z - localRoute[0].z),
    );
  }

  const camera = new T.PerspectiveCamera(68, 1, 0.25, 8200);
  const cameraL = new T.PerspectiveCamera(68, 1, 0.25, 8200);
  const cameraR = new T.PerspectiveCamera(68, 1, 0.25, 8200);

  // Spatial chunk caches (key = "gx-gz")
  const loadedBld = new Map();
  const loadingBld = new Set();
  const loadedStreet = new Map();
  const loadingStreet = new Set();
  const loadedBlender = new Map();
  const loadingBlender = new Set();
  const gltfLoader = hasBlender5km ? new GLTFLoader() : null;
  const blenderLookup = new Map(
    (blenderMan?.chunks || []).map((c) => [c.key, c]),
  );
  let lastBlenderCellKey = "";
  const bldLookup = new Map(pack.buildingChunks.map((c) => [`${c.gx}-${c.gz}`, c]));
  const stLookup = new Map(pack.streetChunks.map((c) => [`${c.gx}-${c.gz}`, c]));
  const allLoadedPois = new Map();
  const allLoadedSigns = new Map();
  const allLoadedRoads = new Map();
  const loadedStreetRawData = new Map();
  let lastTreeBuildX = Infinity;
  let lastTreeBuildZ = Infinity;

  function bakeSunShadows(force = false) {
    if (dead || !showBuildings) {
      sharedUniforms.shadowReady.value = 0.0;
      return;
    }
    if (!force && !shadowDirty && Math.hypot(player.x - lastShadowX, player.z - lastShadowZ) < 45) {
      return;
    }
    const sx = Math.round(player.x / 4) * 4;
    const sz = Math.round(player.z / 4) * 4;
    const sy = ground(sx, sz);
    lastShadowX = sx;
    lastShadowZ = sz;
    shadowDirty = false;

    const sunDir = sharedUniforms.sunDir.value;
    shadowCam.position.set(sx + sunDir.x * 210, sy + Math.max(sunDir.y, 0.24) * 210, sz + sunDir.z * 210);
    shadowCam.lookAt(sx, sy, sz);
    shadowCam.updateMatrixWorld(true);
    shadowCam.updateProjectionMatrix();

    // Render local building chunks + tree trunks (Pass 1) and alpha-tested camphor tree canopies (Pass 2) into 1024x1024 shadowRT!
    const prevSky = skyDome.visible;
    const prevSurf = surface.visible;
    const prevStreets = streetsGroup.visible;
    const prevTrees = treeStreamGroup.visible;
    const prevShrubs = shrubStreamGroup.visible;
    const prevTrunksVis = streamTrunks.visible;
    const prevCanopiesVis = streamCanopies.visible;
    const prevTreeShadVis = streamShadows.visible;
    const prevSigns = nearbySignsGroup.visible;
    const prevShopFascia = shopFasciaGroup.visible;
    const prevRoute = routeGroup.visible;
    const prevReticle = walkReticle.group.visible;
    const prevBldVis = [];

    skyDome.visible = false;
    surface.visible = false;
    streetsGroup.visible = false;
    shrubStreamGroup.visible = false;
    nearbySignsGroup.visible = false;
    shopFasciaGroup.visible = false;
    routeGroup.visible = false;
    walkReticle.group.visible = false;
    // Pass 1: buildings + opaque tree trunks
    treeStreamGroup.visible = streamTrunks.count > 0;
    streamTrunks.visible = true;
    streamCanopies.visible = false;
    streamShadows.visible = false;
    for (const m of loadedBld.values()) {
      prevBldVis.push([m, m.visible]);
      const dC = Math.hypot((m.userData.cx || 0) - sx, (m.userData.cz || 0) - sz);
      m.visible = dC < 2550;
    }
    for (const grp of loadedBlender.values()) {
      const dC = Math.hypot((grp.userData.cx || 0) - sx, (grp.userData.cz || 0) - sz);
      for (const m of grp.userData.meshes || []) {
        prevBldVis.push([m, m.visible]);
        m.visible = Boolean(m.userData.castsSunShadow) && dC < 1900;
      }
    }

    const prevOverride = scene.overrideMaterial;
    const prevBg = scene.background;
    const prevTarget = renderer.getRenderTarget();
    const prevClearColor = renderer.getClearColor(new T.Color());
    const prevClearAlpha = renderer.getClearAlpha();
    const prevAutoClear = renderer.autoClear;

    scene.overrideMaterial = shadowDepthMat;
    scene.background = null;
    renderer.setRenderTarget(shadowRT);
    renderer.setClearColor(0xffffff, 1);
    renderer.clear(true, true, false);
    renderer.render(scene, shadowCam);

    // Pass 2: Alpha-tested camphor tree canopy shadows composited via hardware depth test (zero clear!)
    if (streamCanopies.count > 0) {
      for (const [m] of prevBldVis) m.visible = false;
      streamTrunks.visible = false;
      streamCanopies.visible = true;
      treeStreamGroup.visible = true;
      scene.overrideMaterial = treeCanopy.depthMat;
      renderer.autoClear = false;
      renderer.render(scene, shadowCam);
      renderer.autoClear = prevAutoClear;
    }

    renderer.setRenderTarget(prevTarget);
    renderer.setClearColor(prevClearColor, prevClearAlpha);
    scene.overrideMaterial = prevOverride;
    scene.background = prevBg;

    skyDome.visible = prevSky;
    surface.visible = prevSurf;
    streetsGroup.visible = prevStreets;
    treeStreamGroup.visible = prevTrees;
    shrubStreamGroup.visible = prevShrubs;
    streamTrunks.visible = prevTrunksVis;
    streamCanopies.visible = prevCanopiesVis;
    streamShadows.visible = prevTreeShadVis;
    nearbySignsGroup.visible = prevSigns;
    shopFasciaGroup.visible = prevShopFascia;
    routeGroup.visible = prevRoute;
    walkReticle.group.visible = prevReticle;
    for (const [m, v] of prevBldVis) m.visible = v;

    sharedUniforms.sunShadowMap.value = shadowRT.texture;
    sharedUniforms.sunShadowMatrix.value
      .copy(shadowBiasMat)
      .multiply(shadowCam.projectionMatrix)
      .multiply(shadowCam.matrixWorldInverse);
    sharedUniforms.shadowReady.value = 1.0;
  }

  function rebuildNearbyTrees(force = false) {
    if (!force && Math.hypot(player.x - lastTreeBuildX, player.z - lastTreeBuildZ) < 75) return;
    lastTreeBuildX = player.x;
    lastTreeBuildZ = player.z;

    const candidates = [];
    const seenGrid = new Set();
    const maxR = 285;
    const maxR2 = maxR * maxR;

    // Collect nearby surface road segments within 330m so NO tree ever spawns inside a road lane or intersection!
    const nearRoadSegs = [];
    for (const data of loadedStreetRawData.values()) {
      for (const rd of data.roads || []) {
        if (!isSurfaceRoad(rd) || rd.c > 3) continue;
        const pts = rd.p;
        const mid = pts[Math.floor(pts.length / 2)];
        if ((mid[0] - player.x) ** 2 + (mid[1] - player.z) ** 2 > 420 * 420) continue;
        const clearR = (rd.w || 6) * 0.5 + 0.95;
        for (let i = 1; i < pts.length; i++) {
          const [ax, az] = pts[i - 1],
            [bx, bz] = pts[i];
          if (Math.min(ax, bx) > player.x + 310 || Math.max(ax, bx) < player.x - 310) continue;
          if (Math.min(az, bz) > player.z + 310 || Math.max(az, bz) < player.z - 310) continue;
          nearRoadSegs.push([ax, az, bx, bz, clearR * clearR]);
        }
      }
    }

    function onCarriageway(tx, tz) {
      for (let i = 0; i < nearRoadSegs.length; i++) {
        const [ax, az, bx, bz, r2] = nearRoadSegs[i];
        const vx = bx - ax,
          vz = bz - az;
        const len2 = vx * vx + vz * vz || 1;
        const t = Math.max(0, Math.min(1, ((tx - ax) * vx + (tz - az) * vz) / len2));
        const px = ax + vx * t - tx;
        const pz = az + vz * t - tz;
        if (px * px + pz * pz < r2) return true;
      }
      // Exclude S32 elevated expressway viaduct corridors so zero trees poke up through the elevated deck!
      for (let i = 0; i < blenderElevatedSegs.length; i++) {
        const [ax, az, bx, bz, r2] = blenderElevatedSegs[i];
        if (tx < Math.min(ax, bx) - 24 || tx > Math.max(ax, bx) + 24) continue;
        if (tz < Math.min(az, bz) - 24 || tz > Math.max(az, bz) + 24) continue;
        const vx = bx - ax,
          vz = bz - az;
        const len2 = vx * vx + vz * vz || 1;
        const t = Math.max(0, Math.min(1, ((tx - ax) * vx + (tz - az) * vz) / len2));
        const px = ax + vx * t - tx;
        const pz = az + vz * t - tz;
        if (px * px + pz * pz < r2) return true;
      }
      // Exclude 2D building footprints so zero trees ever spawn inside apartment walls or courtyards!
      if (plan2dBuckets.size > 0) {
        const bList = plan2dBuckets.get(`${Math.floor(tx / PLAN2D_CELL)}:${Math.floor(tz / PLAN2D_CELL)}`);
        if (bList) {
          for (let i = 0; i < bList.length; i++) {
            const b = bList[i];
            const [x0, z0, x1, z1] = b._bbox;
            if (tx >= x0 - 1.2 && tx <= x1 + 1.2 && tz >= z0 - 1.2 && tz <= z1 + 1.2) {
              if (pointInFootprint2D(tx, tz, b.p)) return true;
            }
          }
        }
      }
      // Exclude modeled 3D roadside shops so zero street trees poke up through shop roofs or awnings!
      if (blenderShopBuckets.size > 0) {
        const sgx = Math.floor(tx / BRIDGE_CELL);
        const sgz = Math.floor(tz / BRIDGE_CELL);
        for (let dx = -1; dx <= 1; dx++) {
          for (let dz = -1; dz <= 1; dz++) {
            const sList = blenderShopBuckets.get(`${sgx + dx}:${sgz + dz}`);
            if (!sList) continue;
            for (let i = 0; i < sList.length; i++) {
              const sh = sList[i];
              const clr = (sh.w || 4.8) * 0.5 + 1.9;
              if ((tx - sh.x) ** 2 + (tz - sh.z) ** 2 < clr * clr) return true;
            }
          }
        }
      }
      // Also exclude 5km canal & river polygons (e.g. 五灶港) + 2.5m bank margin so zero trees ever stand in water!
      for (let i = 0; i < plan2dWaterBoxes.length; i++) {
        const wb = plan2dWaterBoxes[i];
        if (tx >= wb.minX - 2.5 && tx <= wb.maxX + 2.5 && tz >= wb.minZ - 2.5 && tz <= wb.maxZ + 2.5) {
          if (
            pointInFootprint2D(tx, tz, wb.ring) ||
            pointInFootprint2D(tx + 2.0, tz, wb.ring) ||
            pointInFootprint2D(tx - 2.0, tz, wb.ring) ||
            pointInFootprint2D(tx, tz + 2.0, wb.ring) ||
            pointInFootprint2D(tx, tz - 2.0, wb.ring)
          ) {
            return true;
          }
        }
      }
      for (const data of loadedStreetRawData.values()) {
        for (const wPoly of data.water || []) {
          const ext = Array.isArray(wPoly?.[0]?.[0]) ? wPoly[0] : wPoly;
          if (Array.isArray(ext) && ext.length >= 3 && pointInFootprint2D(tx, tz, ext)) {
            return true;
          }
        }
      }
      return false;
    }

    // 0. Priority 0: Blender surveyed granite sidewalk tree pits (树池) -> exact avenue camphor tree rows along 周东南路/瑞和路!
    if (blenderTreePitBuckets.size > 0) {
      const pgx = Math.floor(player.x / BRIDGE_CELL);
      const pgz = Math.floor(player.z / BRIDGE_CELL);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          const pList = blenderTreePitBuckets.get(`${pgx + dx}:${pgz + dz}`);
          if (!pList) continue;
          for (let i = 0; i < pList.length; i++) {
            const [px, pz] = pList[i];
            const d2 = (px - player.x) ** 2 + (pz - player.z) ** 2;
            if (d2 > maxR2 || d2 < 9) continue;
            const cell = `${Math.round(px / 5.5)}:${Math.round(pz / 5.5)}`;
            if (seenGrid.has(cell) || onCarriageway(px, pz)) continue;
            seenGrid.add(cell);
            candidates.push({ x: px, z: pz, d2: d2 * 0.45 });
          }
        }
      }
    }

    // 1. Real OSM surveyed trees (filtered out of intersections/carriageways)
    for (const data of loadedStreetRawData.values()) {
      for (const t of data.trees || []) {
        const dx = t[0] - player.x;
        const dz = t[1] - player.z;
        const d2 = dx * dx + dz * dz;
        if (d2 > maxR2 || d2 < 9) continue;
        const cell = `${Math.round(t[0] / 7.5)}:${Math.round(t[1] / 7.5)}`;
        if (seenGrid.has(cell) || onCarriageway(t[0], t[1])) continue;
        seenGrid.add(cell);
        candidates.push({ x: t[0], z: t[1], d2 });
      }
    }

    // 2. Real Satellite Orthophoto Canopy Detection (spawns trees right where green canopies exist in courtyards & parks!)
    const stepM = 14;
    const gx0 = Math.floor((player.x - 224) / stepM) * stepM;
    const gz0 = Math.floor((player.z - 224) / stepM) * stepM;
    for (let gx = gx0; gx <= player.x + 224; gx += stepM) {
      for (let gz = gz0; gz <= player.z + 224; gz += stepM) {
        const jx = gx + (Math.sin(gx * 12.7 + gz * 31.3) * 0.5) * 5.2;
        const jz = gz + (Math.cos(gx * 27.1 + gz * 11.9) * 0.5) * 5.2;
        const d2 = (jx - player.x) ** 2 + (jz - player.z) ** 2;
        if (d2 > 228 * 228 || d2 < 20) continue;
        const cell = `${Math.round(jx / 8.5)}:${Math.round(jz / 8.5)}`;
        if (seenGrid.has(cell)) continue;
        const sp = sampleSatPixel(jx, jz);
        // Authentic dark-emerald / olive tree crown signature on aerial imagery (excludes bright roofs, roads & dark water)
        if (sp.greenExcess > 0.018 && sp.luma > 0.065 && sp.luma < 0.34 && !onCarriageway(jx, jz)) {
          seenGrid.add(cell);
          candidates.push({ x: jx, z: jz, d2 });
        }
      }
    }

    // 3. Curbside avenue trees along major streets, validated against satellite reality & intersection clearance
    for (const data of loadedStreetRawData.values()) {
      for (const rd of data.roads || []) {
        if (!isSurfaceRoad(rd) || rd.c > 2) continue;
        const pts = rd.p;
        const mid = pts[Math.floor(pts.length / 2)];
        if ((mid[0] - player.x) ** 2 + (mid[1] - player.z) ** 2 > 390 * 390) continue;
        const sideOff = (rd.w || 8) * 0.5 + 2.25;
        let acc = 0;
        for (let i = 1; i < pts.length; i++) {
          const [ax, az] = pts[i - 1],
            [bx, bz] = pts[i];
          const seg = Math.hypot(bx - ax, bz - az);
          if (seg < 10) continue;
          const dx = (bx - ax) / seg,
            dz = (bz - az) / seg;
          const nx = -dz,
            nz = dx;
          let d = 24 - acc;
          while (d < seg) {
            const frac = d / seg;
            for (const sgn of [-1, 1]) {
              const tx = ax + (bx - ax) * frac + nx * sideOff * sgn;
              const tz = az + (bz - az) * frac + nz * sideOff * sgn;
              const d2 = (tx - player.x) ** 2 + (tz - player.z) ** 2;
              if (d2 <= maxR2 && d2 > 22) {
                const cell = `${Math.round(tx / 9.5)}:${Math.round(tz / 9.5)}`;
                if (!seenGrid.has(cell) && !onCarriageway(tx, tz)) {
                  const sp = sampleSatPixel(tx, tz);
                  const isBrightRoof = sp.luma > 0.44 && sp.greenExcess < 0.006;
                  const isWater = sp.luma < 0.14 && sp.b + sp.g * 0.6 > sp.r * 1.38;
                  if (!isBrightRoof && !isWater) {
                    seenGrid.add(cell);
                    candidates.push({ x: tx, z: tz, d2 });
                  }
                }
              }
            }
            d += 24;
          }
          acc = (acc + seg) % 24;
        }
      }
    }

    candidates.sort((a, b) => a.d2 - b.d2);
    const chosen = candidates.slice(0, MAX_STREAM_TREES);
    streamTrunks.count = chosen.length;
    streamCanopies.count = chosen.length;
    streamShadows.count = chosen.length;

    const dummy = new T.Object3D();
    const sDummy = new T.Object3D();
    const tint = new T.Color();
    const satCol = new T.Color();
    for (let i = 0; i < chosen.length; i++) {
      const { x: tx, z: tz } = chosen[i];
      const seed = Math.abs(Math.sin(tx * 12.9898 + tz * 78.233) * 43758.5453) % 1;
      const sp = sampleSatPixel(tx, tz);
      const gy = ground(tx, tz);
      dummy.position.set(tx, gy - 0.04, tz);
      dummy.rotation.set(0, seed * Math.PI * 2, 0);
      const sc = 0.84 + seed * 0.52;
      dummy.scale.set(sc, sc * (0.92 + seed * 0.26), sc);
      dummy.updateMatrix();
      streamTrunks.setMatrixAt(i, dummy.matrix);
      streamCanopies.setMatrixAt(i, dummy.matrix);
      // Couple each tree canopy tint subtly to the real satellite foliage tone underneath!
      tint.setHSL(0.265 + (seed - 0.5) * 0.045, 0.16, 0.78 + (seed - 0.5) * 0.18, T.SRGBColorSpace);
      if (sp.greenExcess > 0.012) {
        satCol.setRGB(
          Math.min(1.0, sp.r * 2.4 + 0.35),
          Math.min(1.0, sp.g * 2.3 + 0.38),
          Math.min(1.0, sp.b * 2.2 + 0.34),
          T.SRGBColorSpace,
        );
        tint.lerp(satCol, 0.38);
      }
      streamCanopies.setColorAt(i, tint);
      sDummy.position.set(tx, gy + 0.12, tz);
      sDummy.scale.set(sc * 1.06, 1, sc * 1.06);
      sDummy.updateMatrix();
      streamShadows.setMatrixAt(i, sDummy.matrix);
    }
    streamTrunks.instanceMatrix.needsUpdate = true;
    streamCanopies.instanceMatrix.needsUpdate = true;
    streamShadows.instanceMatrix.needsUpdate = true;
    if (streamCanopies.instanceColor) streamCanopies.instanceColor.needsUpdate = true;

    // 4. Stream lush organic roadside evergreen shrubs & spherical boxwoods from Blender planter curbs (replaces box hedges!)
    if (blenderShrubBuckets.size > 0) {
      const bushCands = [];
      const ballCands = [];
      const maxShR2 = 185 * 185;
      const sgx = Math.floor(player.x / BRIDGE_CELL);
      const sgz = Math.floor(player.z / BRIDGE_CELL);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          const sList = blenderShrubBuckets.get(`${sgx + dx}:${sgz + dz}`);
          if (!sList) continue;
          for (let i = 0; i < sList.length; i++) {
            const sb = sList[i];
            const d2 = (sb[0] - player.x) ** 2 + (sb[2] - player.z) ** 2;
            if (d2 > maxShR2) continue;
            const rec = { x: sb[0], y: sb[1], z: sb[2], k: sb[3] || 0, d2 };
            if (rec.k === 1) ballCands.push(rec);
            else bushCands.push(rec);
          }
        }
      }
      bushCands.sort((a, b) => a.d2 - b.d2);
      ballCands.sort((a, b) => a.d2 - b.d2);
      const cBushes = bushCands.slice(0, MAX_STREAM_SHRUB_BUSHES);
      const cBalls = ballCands.slice(0, MAX_STREAM_SHRUB_BALLS);
      streamShrubBushes.count = cBushes.length;
      streamShrubBalls.count = cBalls.length;
      for (let i = 0; i < cBushes.length; i++) {
        const b = cBushes[i];
        const sd = Math.abs(Math.sin(b.x * 19.31 + b.z * 41.73) * 43758.5453) % 1;
        dummy.position.set(b.x, b.y, b.z);
        dummy.rotation.set(0, sd * Math.PI * 2, 0);
        const hMul = b.k === 3 ? 1.55 + sd * 0.45 : b.k === 2 ? 0.72 + sd * 0.25 : 0.85 + sd * 0.45;
        const wMul = b.k === 2 ? 0.86 + sd * 0.28 : 0.94 + sd * 0.36;
        dummy.scale.set(wMul, hMul, wMul);
        dummy.updateMatrix();
        streamShrubBushes.setMatrixAt(i, dummy.matrix);
        tint.setHSL(0.27 + (sd - 0.5) * 0.06, 0.22, 0.72 + (sd - 0.5) * 0.20, T.SRGBColorSpace);
        streamShrubBushes.setColorAt(i, tint);
      }
      for (let i = 0; i < cBalls.length; i++) {
        const b = cBalls[i];
        const sd = Math.abs(Math.sin(b.x * 23.71 + b.z * 59.17) * 43758.5453) % 1;
        dummy.position.set(b.x, b.y, b.z);
        dummy.rotation.set(0, sd * Math.PI * 2, 0);
        const scB = 0.85 + sd * 0.32;
        dummy.scale.set(scB, scB, scB);
        dummy.updateMatrix();
        streamShrubBalls.setMatrixAt(i, dummy.matrix);
        tint.setHSL(0.28 + (sd - 0.5) * 0.04, 0.24, 0.76 + (sd - 0.5) * 0.16, T.SRGBColorSpace);
        streamShrubBalls.setColorAt(i, tint);
      }
      streamShrubBushes.instanceMatrix.needsUpdate = true;
      streamShrubBalls.instanceMatrix.needsUpdate = true;
      if (streamShrubBushes.instanceColor) streamShrubBushes.instanceColor.needsUpdate = true;
      if (streamShrubBalls.instanceColor) streamShrubBalls.instanceColor.needsUpdate = true;
    }

    shadowDirty = true;
  }
  // Index user-provided places, saved homes & verified street-photo shops directly into the 3D VR world
  function rebuildExtraPoiIndex(nextExtra = extraPois, nextPhotos = photoPlaces) {
    const extraLocalPois = [];
    const seenExtra = new Set();
    for (const raw of [...(nextExtra || []), ...(nextPhotos || [])]) {
      if (!raw?.name || !Number.isFinite(raw.lat) || !Number.isFinite(raw.lon)) continue;
      const loc = project.toLocal(raw);
      if (Math.hypot(loc.x, loc.z) > playRadius) continue;
      const dedupKey = `${raw.name}:${Math.round(loc.x / 18)}:${Math.round(loc.z / 18)}`;
      if (seenExtra.has(dedupKey)) continue;
      seenExtra.add(dedupKey);
      extraLocalPois.push({
        id: raw.id || `ext-${extraLocalPois.length}`,
        name: raw.name,
        type: raw.type || (raw.category ? "shop" : "service"),
        label: raw.label || raw.category || "便民地点",
        sub: raw.sub || raw.address || raw.note || "",
        x: Math.round(loc.x * 10) / 10,
        z: Math.round(loc.z * 10) / 10,
        lat: raw.lat,
        lon: raw.lon,
        h: Number.isFinite(raw.h) ? raw.h : 5.5,
        prio: 1,
        photo: raw.photo || raw.streetPhoto || "",
      });
    }
    if (extraLocalPois.length) {
      allLoadedPois.set("extra", extraLocalPois);
      const extMap = new Map();
      for (const ep of extraLocalPois) {
        const k = bKey(Math.floor(ep.x / BUCKET_M), Math.floor(ep.z / BUCKET_M));
        let arr = extMap.get(k);
        if (!arr) {
          arr = [];
          extMap.set(k, arr);
        }
        arr.push(ep);
      }
      chunkPoiBuckets.set("extra", extMap);
    } else {
      allLoadedPois.delete("extra");
      chunkPoiBuckets.delete("extra");
    }
  }
  rebuildExtraPoiIndex(extraPois, photoPlaces);

  function buildChunkSpatialIndex(key, data) {
    const pMap = new Map();
    for (const p of data.pois || []) {
      const k = bKey(Math.floor(p.x / BUCKET_M), Math.floor(p.z / BUCKET_M));
      let arr = pMap.get(k);
      if (!arr) { arr = []; pMap.set(k, arr); }
      arr.push(p);
    }
    chunkPoiBuckets.set(key, pMap);

    const sMap = new Map();
    for (const sg of data.signs || []) {
      const k = bKey(Math.floor(sg.x / BUCKET_M), Math.floor(sg.z / BUCKET_M));
      let arr = sMap.get(k);
      if (!arr) { arr = []; sMap.set(k, arr); }
      arr.push(sg);
    }
    chunkSignBuckets.set(key, sMap);

    const rMap = new Map();
    for (const rd of data.roads || []) {
      if (!rd.n || !rd.p?.length) continue;
      const seen = new Set();
      for (let i = 0; i < rd.p.length; i += 2) {
        const k = bKey(Math.floor(rd.p[i][0] / BUCKET_M), Math.floor(rd.p[i][1] / BUCKET_M));
        if (seen.has(k)) continue;
        seen.add(k);
        let arr = rMap.get(k);
        if (!arr) { arr = []; rMap.set(k, arr); }
        arr.push(rd);
      }
    }
    chunkRoadBuckets.set(key, rMap);
  }

  function* queryNearbyBuckets(chunkMap, x, z, radiusM) {
    const rCells = Math.ceil(radiusM / BUCKET_M);
    const cx = Math.floor(x / BUCKET_M);
    const cz = Math.floor(z / BUCKET_M);
    for (const bMap of chunkMap.values()) {
      for (let dx = -rCells; dx <= rCells; dx++) {
        for (let dz = -rCells; dz <= rCells; dz++) {
          const list = bMap.get(bKey(cx + dx, cz + dz));
          if (list) yield list;
        }
      }
    }
  }

  let dead = false;
  let currentLighting = lighting;
  let labelFilter = "all";
  let lastCellKey = "";
  let lastActiveAt = performance.now();
  let lastSignSyncAt = 0;
  let lastSignSyncX = Infinity;
  let lastSignSyncZ = Infinity;
  const activeSignPool = new Map();
  const activeShopFasciaPool = new Map();
  let lastShopFasciaX = Infinity;
  let lastShopFasciaZ = Infinity;
  let lastShopFasciaAt = 0;
  let snappedToStreet = localRoute.length >= 2 || spawnAtEastGate;
  let userMoved = false;

  // Place 3D building plaques, storefront signboards & bus shelters along the nearest curbside/walkway so they NEVER block car lanes!
  function resolveStreetSideSignAnchor(poi, extraCurbOffset = 0) {
    const cacheKey = `_signPos_${extraCurbOffset}`;
    if (poi[cacheKey] && poi._signChunks === loadedStreetRawData.size) return poi[cacheKey];
    let bestD2 = Infinity;
    let bestRx = poi.x;
    let bestRz = poi.z;
    let bestRoadW = 7;
    let bestTx = 0;
    let bestTz = -1;
    for (const data of loadedStreetRawData.values()) {
      for (const rd of data.roads || []) {
        if (!isSurfaceRoad(rd) || rd.c === 0) continue;
        const pts = rd.p;
        if (!pts || pts.length < 2) continue;
        const mid = pts[Math.floor(pts.length / 2)];
        if ((mid[0] - poi.x) ** 2 + (mid[1] - poi.z) ** 2 > 220 * 220) continue;
        for (let i = 1; i < pts.length; i++) {
          const [ax, az] = pts[i - 1],
            [bx, bz] = pts[i];
          const vx = bx - ax,
            vz = bz - az;
          const len2 = vx * vx + vz * vz || 1;
          const t = Math.max(0, Math.min(1, ((poi.x - ax) * vx + (poi.z - az) * vz) / len2));
          const rx = ax + vx * t;
          const rz = az + vz * t;
          const d2 = (poi.x - rx) ** 2 + (poi.z - rz) ** 2;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestRx = rx;
            bestRz = rz;
            bestRoadW = rd.w || 7;
            const segL = Math.sqrt(len2) || 1;
            bestTx = vx / segL;
            bestTz = vz / segL;
          }
        }
      }
    }
    let sx = poi.x;
    let sz = poi.z;
    const d = Math.sqrt(bestD2);
    if (Number.isFinite(d) && d <= 72) {
      const curbDist = bestRoadW * 0.5 + (isShopPoi(poi.type) ? 1.55 : 2.15) + extraCurbOffset;
      if (d > 1.2) {
        sx = bestRx + ((poi.x - bestRx) / d) * curbDist;
        sz = bestRz + ((poi.z - bestRz) / d) * curbDist;
      } else {
        // OSM bus stop_position sits on road centerline -> push perpendicular onto right-hand sidewalk!
        const nx = -bestTz;
        const nz = bestTx;
        sx = bestRx + nx * curbDist;
        sz = bestRz + nz * curbDist;
      }
    }
    const curbFaceYaw = Math.atan2(bestRx - sx, bestRz - sz);
    poi[cacheKey] = [sx, sz, curbFaceYaw];
    poi._signChunks = loadedStreetRawData.size;
    return poi[cacheKey];
  }

  function syncNearbyShopFascias(now, force = false) {
    if (!hasBlender5km || blenderShopBuckets.size === 0) return;
    shopFasciaGroup.visible = showBuildings;
    if (!showBuildings) return;
    if (
      !force &&
      now - lastShopFasciaAt < 450 &&
      Math.hypot(player.x - lastShopFasciaX, player.z - lastShopFasciaZ) < 22
    ) {
      return;
    }
    lastShopFasciaAt = now;
    lastShopFasciaX = player.x;
    lastShopFasciaZ = player.z;

    const maxR = 290;
    const maxR2 = maxR * maxR;
    const near = [];
    const cgx = Math.floor(player.x / BRIDGE_CELL);
    const cgz = Math.floor(player.z / BRIDGE_CELL);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = blenderShopBuckets.get(`${cgx + dx}:${cgz + dz}`);
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const sh = list[i];
          const d2 = (sh.x - player.x) ** 2 + (sh.z - player.z) ** 2;
          if (d2 <= maxR2) near.push({ sh, d2 });
        }
      }
    }
    near.sort((a, b) => a.d2 - b.d2);
    const wanted = new Map();
    for (const { sh } of near.slice(0, 48)) {
      wanted.set(sh.id, sh);
    }
    for (const [key, mesh] of activeShopFasciaPool.entries()) {
      if (!wanted.has(key)) {
        shopFasciaGroup.remove(mesh);
        disposeSpatialSignMesh(mesh);
        activeShopFasciaPool.delete(key);
      }
    }
    for (const [key, sh] of wanted.entries()) {
      if (activeShopFasciaPool.has(key)) continue;
      const sm = createShopFasciaSignMesh(sh);
      shopFasciaGroup.add(sm);
      activeShopFasciaPool.set(key, sm);
    }
  }

  function syncNearby3DSigns(now, force = false) {
    syncNearbyShopFascias(now, force);
    if (hide3DSigns) {
      nearbySignsGroup.visible = false;
      return;
    }
    nearbySignsGroup.visible = true;
    if (
      !force &&
      now - lastSignSyncAt < 450 &&
      Math.hypot(player.x - lastSignSyncX, player.z - lastSignSyncZ) < 18
    ) {
      return;
    }
    lastSignSyncAt = now;
    lastSignSyncX = player.x;
    lastSignSyncZ = player.z;

    const wanted = new Map();
    const nearSigns = [];
    for (const list of queryNearbyBuckets(chunkSignBuckets, player.x, player.z, 220)) {
      for (const sg of list) {
        const d = Math.hypot(sg.x - player.x, sg.z - player.z);
        if (d <= 210) nearSigns.push({ sg, d });
      }
    }
    nearSigns.sort((a, b) => a.d - b.d);
    for (const { sg } of nearSigns.slice(0, 10)) {
      wanted.set(`st:${sg.x}:${sg.z}`, { kind: "sign", sg });
    }

    const nearBusRaw = [];
    const nearShopsRaw = [];
    const nearBuildingsRaw = [];

    for (const list of queryNearbyBuckets(chunkPoiBuckets, player.x, player.z, 210)) {
      for (const rawPoi of list) {
        const p = applyCustomLabel(packId, rawPoi, customLabelsMap);
        if (!p?.name) continue;
        const d = Math.hypot(p.x - player.x, p.z - player.z);
        if (d > 200) continue;
        if (p.type === "bus" && sceneStyle === "hd") {
          nearBusRaw.push({ p, d });
        } else if (isShopPoi(p.type) || (p.type === "hospital" && labelFilter !== "shop")) {
          if (labelFilter === "all" || labelFilter === "shop" || labelFilter === "life") {
            nearShopsRaw.push({ p, d });
          }
        } else if (isBuildingPoi(p.type) && !p.name.includes("侧楼")) {
          if (labelFilter === "all" || labelFilter === "building") {
            nearBuildingsRaw.push({ p, d: d + (p.prio === 1 ? -18 : 12) });
          }
        }
      }
    }

    // Sort ascending by distance FIRST, then deduplicate by type+name so the closest building/shop ALWAYS wins!
    function pickUniqueNearest(arr, cap) {
      arr.sort((a, b) => a.d - b.d);
      const out = [];
      const seen = new Set();
      for (const item of arr) {
        const k = `${item.p.type}:${item.p.name}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(item);
        if (out.length >= cap) break;
      }
      return out;
    }

    for (const { p } of pickUniqueNearest(nearBusRaw, 6)) {
      wanted.set(`bs:${p.id || `${p.x}:${p.z}`}`, { kind: "bus", p });
    }

    // In Blender 5km real-scene mode, buildings/gatehouses/shopfronts have sculpted 3D geometry & crisp floating HUD badges (.vr-sign-chip),
    // so skip oversized 2.4m 3D pole plaques to prevent double-label collision on screen!
    if (!hasBlender5km) {
      const shopCap = labelFilter === "shop" ? 18 : 11;
      for (const { p } of pickUniqueNearest(nearShopsRaw, shopCap)) {
        wanted.set(`sh:${p.id || `${p.x}:${p.z}`}:${p.name}`, { kind: "shop", p });
      }

      const bldgCap = labelFilter === "building" ? 18 : 11;
      for (const { p } of pickUniqueNearest(nearBuildingsRaw, bldgCap)) {
        wanted.set(`bd:${p.id || `${p.x}:${p.z}`}:${p.name}`, { kind: "building", p });
      }
    }

    // Remove out-of-range sign meshes cleanly
    for (const [key, mesh] of activeSignPool.entries()) {
      if (!wanted.has(key)) {
        nearbySignsGroup.remove(mesh);
        disposeSignGroup(mesh);
        activeSignPool.delete(key);
      }
    }

    // Spawn newly entered nearby 3D street signs, curbside bus shelters, storefront signboards & building plaques
    for (const [key, spec] of wanted.entries()) {
      if (activeSignPool.has(key)) continue;
      let sm = null;
      if (spec.kind === "sign") {
        const [sx, sz] = resolveStreetSideSignAnchor({ x: spec.sg.x, z: spec.sg.z, type: "sign" }, 0.35);
        sm = createStreetSignMesh(
          spec.sg.r1,
          spec.sg.r2,
          sx,
          ground(sx, sz),
          sz,
        );
      } else if (spec.kind === "bus") {
        const [bsx, bsz, bYaw] = resolveStreetSideSignAnchor(spec.p, 0.85);
        sm = createBusShelterMesh(
          spec.p.name,
          spec.p.sub || "",
          bsx,
          ground(bsx, bsz),
          bsz,
        );
        sm.rotation.y = bYaw;
        sm.userData.fixedCurbYaw = true;
      } else if (spec.kind === "shop") {
        const [sx, sz] = resolveStreetSideSignAnchor(spec.p);
        sm = createStorefrontSignMesh(spec.p, sx, ground(sx, sz), sz);
      } else if (spec.kind === "building") {
        const [sx, sz] = resolveStreetSideSignAnchor(spec.p);
        sm = createBuildingPlaqueMesh(spec.p, sx, ground(sx, sz), sz);
      }
      if (sm) {
        nearbySignsGroup.add(sm);
        activeSignPool.set(key, sm);
      }
    }
  }

  function maybeSnapToNearestRoad(roads) {
    if (snappedToStreet || userMoved || !Array.isArray(roads) || !roads.length) return;
    // Prefer walkable named SURFACE neighborhood streets (exclude underground tunnels like 西湖隧道!)
    let bestScore = Infinity;
    let bestPt = null;
    let bestYaw = player.yaw;
    for (const rd of roads) {
      if (!isSurfaceRoad(rd) || rd.c > 3) continue;
      for (let i = 0; i < rd.p.length - 1; i++) {
        const [ax, az] = rd.p[i];
        const [bx, bz] = rd.p[i + 1];
        const segLen = Math.hypot(bx - ax, bz - az);
        if (segLen < 12) continue;
        const mx = (ax + bx) * 0.5;
        const mz = (az + bz) * 0.5;
        const d = Math.hypot(mx - player.x, mz - player.z);
        if (d > 280) continue;
        // Strongly penalize expressways (c=0) & short curve stubs; prefer straight named walkable streets
        const penalty = (rd.c === 0 ? 220 : rd.n ? 0 : 45) + (segLen < 24 ? 30 : 0);
        const score = d + penalty;
        if (score < bestScore) {
          bestScore = score;
          const dx = (bx - ax) / segLen;
          const dz = (bz - az) / segLen;
          // Place pedestrian on the right-hand sidewalk promenade instead of standing in motor traffic!
          const sideOff = (rd.w || 6) * 0.5 + 1.05;
          bestPt = [mx - dz * sideOff, mz + dx * sideOff];
          bestYaw = Math.atan2(bx - ax, -(bz - az));
        }
      }
    }
    if (bestPt) {
      snappedToStreet = true;
      player.x = bestPt[0];
      player.z = bestPt[1];
      player.yaw = bestYaw;
    }
  }

  function gridOf(x, z) {
    const bw = pack.blockWidth;
    const gx = T.MathUtils.clamp(Math.floor((x + half) / bw), 0, pack.tileGrid - 1);
    const gz = T.MathUtils.clamp(Math.floor((z + half) / bw), 0, pack.tileGrid - 1);
    return [gx, gz];
  }

  async function loadBuildingChunk(key) {
    if (loadedBld.has(key) || loadingBld.has(key)) return;
    const entry = bldLookup.get(key);
    if (!entry) return;
    loadingBld.add(key);
    try {
      const res = await fetchPackResource(`${basePath}${entry.file}`, signal);
      const buf = await res.arrayBuffer();
      const decoded = await decodeBuildingAsync(buf);
      if (dead || signal?.aborted) return;
      const geo = new T.BufferGeometry();
      geo.setAttribute("position", new T.BufferAttribute(decoded.positions, 3));
      geo.setAttribute("limits", new T.BufferAttribute(decoded.limits, 2));
      if (decoded.bldgMeta) {
        geo.setAttribute("bldgMeta", new T.BufferAttribute(decoded.bldgMeta, 4));
      }
      geo.setIndex(new T.BufferAttribute(decoded.indices, 1));
      geo.computeBoundingSphere();
      const mesh = new T.Mesh(geo, buildingMat);
      mesh.userData = { cx: entry.x, cz: entry.z };
      buildingsGroup.add(mesh);
      loadedBld.set(key, mesh);
      shadowDirty = true;
      lastActiveAt = performance.now();
    } catch {
      /* ignore missing chunk */
    } finally {
      loadingBld.delete(key);
    }
  }

  function buildStreetTileGroup(data) {
    const g = new T.Group();
    const hdLayer = new T.Group();
    hdLayer.visible = sceneStyle === "hd";
    g.add(hdLayer);
    const disposables = [];

    const surfaceRoads = (data.roads || []).filter(isSurfaceRoad);
    // Wide undivided arterials (>=11.5m) -> double-yellow; named public streets -> dashed center; internal compound lanes -> clean!
    const arterials = surfaceRoads.filter((r) => r.c <= 1 && (r.w || 8) >= 11.5);
    const locals = surfaceRoads.filter(
      (r) => r.c === 2 || (r.c <= 1 && (r.w || 8) < 11.5) || (r.c === 3 && Boolean(r.n)),
    );
    const services = surfaceRoads.filter((r) => r.c === 3 && !r.n);
    const paths = surfaceRoads.filter((r) => r.c >= 4);

    // When Blender 5km roadside .glb chunks are active, roads/curbs/sidewalks/canals/bridges come from Blender!
    if (!hasBlender5km) {
      const waterGeo = buildWaterGeometry(data.water || [], ground);
      if (waterGeo) {
        const wMesh = new T.Mesh(waterGeo, waterMat);
        wMesh.renderOrder = 1;
        hdLayer.add(wMesh);
        disposables.push(waterGeo);
      }

      const gPath = buildRoadRibbonGeometry(paths, ground, 0.04, 0);
      if (gPath) {
        const mPath = new T.Mesh(gPath, footwayMat);
        mPath.renderOrder = 2;
        hdLayer.add(mPath);
        disposables.push(gPath);
      }
      const gSrv = buildRoadRibbonGeometry(services, ground, 0.055, 0.3);
      if (gSrv) {
        const mSrv = new T.Mesh(gSrv, serviceRoadMat);
        mSrv.renderOrder = 2;
        hdLayer.add(mSrv);
        disposables.push(gSrv);
      }
      const gLoc = buildRoadRibbonGeometry(locals, ground, 0.07, 0.6);
      if (gLoc) {
        const mLoc = new T.Mesh(gLoc, localRoadMat);
        mLoc.renderOrder = 3;
        hdLayer.add(mLoc);
        disposables.push(gLoc);
      }
      const gArt = buildRoadRibbonGeometry(arterials, ground, 0.09, 0.9);
      if (gArt) {
        const mArt = new T.Mesh(gArt, arterialMat);
        mArt.renderOrder = 4;
        hdLayer.add(mArt);
        disposables.push(gArt);
      }

      const guardrails = buildGuardrailMesh(arterials, ground);
      if (guardrails) {
        hdLayer.add(guardrails.mesh);
        disposables.push(...guardrails.disposables);
      }

      const zebra = buildZebraCrossingMesh(data.crossings || [], ground);
      if (zebra) {
        hdLayer.add(zebra);
        disposables.push(zebra.geometry, zebra.material);
      }
    }

    const shrubs = buildParkShrubsMesh(data.greens || [], ground);
    if (shrubs) {
      hdLayer.add(shrubs.mesh);
      disposables.push(...shrubs.disposables);
    }

    // Instanced Chinese urban LED streetlights along arterial roads (skip duplicates when Blender 5km sculpted curved-arm lamps are active!)
    const lampPositions = [];
    if (!hasBlender5km) {
      for (const rd of arterials) {
        const pts = rd.p;
        if (!pts || pts.length < 2) continue;
        let lampAcc = 0;
        const offLamp = (rd.w || 10) * 0.5 + 1.55;
        for (let i = 1; i < pts.length; i++) {
          const [ax, az] = pts[i - 1], [bx, bz] = pts[i];
          const seg = Math.hypot(bx - ax, bz - az);
          if (seg < 6) continue;
          const dx = (bx - ax) / seg, dz = (bz - az) / seg;
          const nx = -dz, nz = dx;
          let d = 38 - lampAcc;
          while (d < seg && lampPositions.length < 160) {
            const t = d / seg;
            const lx = ax + (bx - ax) * t + nx * offLamp;
            const lz = az + (bz - az) * t + nz * offLamp;
            lampPositions.push([lx, lz, Math.atan2(-nz, -nx)]);
            d += 38;
          }
          lampAcc = (lampAcc + seg) % 38;
        }
      }
    }
    if (lampPositions.length) {
      const lamps = new T.InstancedMesh(lampGeo, lampMat, lampPositions.length);
      const dObj = new T.Object3D();
      for (let i = 0; i < lampPositions.length; i++) {
        const [lx, lz, rot] = lampPositions[i];
        dObj.position.set(lx, ground(lx, lz), lz);
        dObj.rotation.set(0, rot, 0);
        dObj.scale.set(1, 1, 1);
        dObj.updateMatrix();
        lamps.setMatrixAt(i, dObj.matrix);
      }
      lamps.instanceMatrix.needsUpdate = true;
      hdLayer.add(lamps);
      disposables.push(lamps);
    }

    // Instanced 3D Traffic signals (oriented perpendicular to nearest road arm so cantilever overhangs carriageway!)
    const sigs = (data.signals || []).slice(0, 110);
    if (sigs.length) {
      const bodies = new T.InstancedMesh(signalAssets.bodyGeo, signalAssets.bodyMat, sigs.length);
      const reds = new T.InstancedMesh(signalAssets.redGeo, signalAssets.redMat, sigs.length);
      const greens = new T.InstancedMesh(signalAssets.greenGeo, signalAssets.greenMat, sigs.length);
      const sigObj = new T.Object3D();
      const majorRds = surfaceRoads.filter((r) => r.c <= 2 && r.p?.length >= 2);
      for (let i = 0; i < sigs.length; i++) {
        const [sx, sz] = sigs[i];
        let bestD2 = 38 * 38;
        let armYaw = 0;
        for (const rd of majorRds) {
          const pts = rd.p;
          for (let k = 1; k < pts.length; k++) {
            const [ax, az] = pts[k - 1], [bx, bz] = pts[k];
            const vx = bx - ax, vz = bz - az;
            const l2 = vx * vx + vz * vz || 1;
            const t = Math.max(0, Math.min(1, ((sx - ax) * vx + (sz - az) * vz) / l2));
            const px = ax + vx * t, pz = az + vz * t;
            const d2 = (sx - px) ** 2 + (sz - pz) ** 2;
            if (d2 < bestD2) {
              bestD2 = d2;
              // Local +X is cantilever overhang arm (pointing toward road center px,pz), local +Z is lens face along road!
              const toRdX = px - sx;
              const toRdZ = pz - sz;
              if (toRdX * toRdX + toRdZ * toRdZ > 0.25) {
                armYaw = Math.atan2(-toRdZ, toRdX);
              } else {
                armYaw = Math.atan2(vx, vz);
              }
            }
          }
        }
        sigObj.position.set(sx, ground(sx, sz), sz);
        sigObj.rotation.set(0, armYaw, 0);
        sigObj.scale.set(1, 1, 1);
        sigObj.updateMatrix();
        bodies.setMatrixAt(i, sigObj.matrix);
        reds.setMatrixAt(i, sigObj.matrix);
        greens.setMatrixAt(i, sigObj.matrix);
      }
      bodies.instanceMatrix.needsUpdate = true;
      reds.instanceMatrix.needsUpdate = true;
      greens.instanceMatrix.needsUpdate = true;
      g.add(bodies, reds, greens);
      disposables.push(bodies, reds, greens);
    }

    g.userData = { disposables, hdLayer };
    return g;
  }

  async function loadStreetChunk(key) {
    if (loadedStreet.has(key) || loadingStreet.has(key)) return;
    const entry = stLookup.get(key);
    if (!entry) return;
    loadingStreet.add(key);
    try {
      const res = await fetchPackResource(`${basePath}${entry.file}`, signal);
      const raw = await gunzipBuffer(await res.arrayBuffer());
      if (dead || signal?.aborted) return;
      const data = JSON.parse(new TextDecoder().decode(raw));
      const group = buildStreetTileGroup(data);
      group.userData.cx = entry.x;
      group.userData.cz = entry.z;
      streetsGroup.add(group);
      loadedStreet.set(key, group);
      loadedStreetRawData.set(key, {
        roads: data.roads || [],
        trees: data.trees || [],
        water: data.water || [],
        greens: data.greens || [],
      });
      allLoadedPois.set(key, data.pois || []);
      cachedQuickCell = "";
      allLoadedSigns.set(key, data.signs || []);
      allLoadedRoads.set(key, (data.roads || []).filter((r) => r.n && isSurfaceRoad(r)));
      buildChunkSpatialIndex(key, data);
      if (!snappedToStreet && key === lastCellKey) {
        maybeSnapToNearestRoad(data.roads || []);
      }
      if (pendingNavTargetXZ && loadedStreetRawData.size >= 1) {
        const prevProgress = routeProgress;
        const refined = planLocalStreetRoute(
          [...loadedStreetRawData.values()],
          { x: player.x, z: player.z },
          pendingNavTargetXZ,
          project,
        );
        if (refined.localPoints.length >= 2) {
          rebuildRouteVisuals(refined.localPoints, refined.steps, routeTargetName);
          routeProgress = Math.min(totalRouteLen, prevProgress);
          cachedMinimap = null;
          const lookYaw = computeLookAheadRouteYaw();
          if (lookYaw !== null && !userMoved) player.yaw = lookYaw;
        }
        // Only stop re-refining once all queued street chunks have finished loading!
        if (loadingStreet.size <= 1) {
          pendingNavTargetXZ = null;
        }
      } else if (externalRouteNeedsRoadNames && localRoute.length >= 2 && chunkRoadBuckets.size >= 1) {
        const prevProgress = routeProgress;
        const wasAuto = autoWalk;
        rebuildRouteVisuals(localRoute, rawProvidedSteps, routeTargetName);
        routeProgress = Math.min(totalRouteLen, prevProgress);
        autoWalk = wasAuto;
      }
      rebuildNearbyTrees(true);
      shadowDirty = true;
      lastActiveAt = performance.now();
      syncNearby3DSigns(lastActiveAt, true);
    } catch {
      /* ignore */
    } finally {
      loadingStreet.delete(key);
    }
  }

  function enhanceBlenderMaterial(mat, { isSatGround = false, isRoadAsphalt = false, isWater = false, isFacade = false } = {}) {
    if (!mat || mat.userData?._blenderEnhanced) return;
    mat.userData = { ...(mat.userData || {}), _blenderEnhanced: true };
    // Pillar 5.2: Strict sRGB BaseColor vs Linear Non-Color Normal/Roughness/Metalness separation & zero transmission!
    if (mat.map) {
      mat.map.colorSpace = T.SRGBColorSpace;
      mat.map.anisotropy = Math.min(8, maxAniso);
      mat.map.needsUpdate = true;
    }
    if (mat.normalMap) {
      mat.normalMap.colorSpace = T.NoColorSpace;
      mat.normalMap.anisotropy = Math.min(4, maxAniso);
      mat.normalScale?.set(0.88, 0.88);
    }
    if (mat.roughnessMap) {
      mat.roughnessMap.colorSpace = T.NoColorSpace;
    }
    if (mat.metalnessMap) {
      mat.metalnessMap.colorSpace = T.NoColorSpace;
    }
    if ("transmission" in mat) mat.transmission = 0;

    if (isWater) {
      mat.color?.setRGB(0.09, 0.22, 0.23);
      mat.roughness = 0.08;
      mat.metalness = 0.22;
      mat.envMapIntensity = 1.28;
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uWaterTime = sharedUniforms.waterTime;
        shader.uniforms.uSkyHorizon = sharedUniforms.skyHorizon;
        shader.vertexShader = shader.vertexShader
          .replace("#include <common>", `#include <common>\nvarying vec3 vWaterWorldPos;`)
          .replace(
            "#include <begin_vertex>",
            `#include <begin_vertex>\nvWaterWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`,
          );
        shader.fragmentShader = shader.fragmentShader
          .replace(
            "#include <common>",
            `#include <common>\nuniform float uWaterTime;\nuniform vec3 uSkyHorizon;\nvarying vec3 vWaterWorldPos;`,
          )
          .replace(
            "#include <color_fragment>",
            `#include <color_fragment>
            vec3 vToEye = normalize(cameraPosition - vWaterWorldPos);
            float fres = pow(max(1.0 - max(dot(vToEye, vec3(0.0, 1.0, 0.0)), 0.0), 1e-5), 3.0);
            float rShade = 0.88 + 0.14 * sin(vWaterWorldPos.x * 0.55 + vWaterWorldPos.z * 0.42 + uWaterTime * 1.15);
            diffuseColor.rgb = mix(diffuseColor.rgb * rShade, uSkyHorizon * 0.66, clamp(fres * 0.72, 0.0, 0.74));`,
          )
          .replace(
            "#include <normal_fragment_maps>",
            `#include <normal_fragment_maps>
            float w1 = sin(vWaterWorldPos.x * 0.85 + vWaterWorldPos.z * 0.55 + uWaterTime * 1.45);
            float w2 = cos(vWaterWorldPos.x * 1.65 - vWaterWorldPos.z * 1.35 - uWaterTime * 1.15);
            float w3 = sin((vWaterWorldPos.x - vWaterWorldPos.z) * 3.1 + uWaterTime * 2.1);
            vec3 wWorldN = normalize(vec3(w1 * 0.055 + w2 * 0.04 + w3 * 0.022, 1.0, w1 * 0.045 - w2 * 0.05 + w3 * 0.022));
            normal = normalize((viewMatrix * vec4(wWorldN, 0.0)).xyz);`,
          );
      };
      return;
    }

    mat.envMapIntensity = isSatGround ? 0.16 : isRoadAsphalt ? 0.22 : 0.34;
    const PCF_SHADOW_GLSL = `
      float sampleSoftSunShadow(vec3 wp, vec3 wn, float distCam, sampler2D smap, mat4 smat, float sready) {
        if (sready < 0.5 || distCam > 142.0) return 1.0;
        vec4 sc = smat * vec4(wp + wn * 0.42, 1.0);
        vec3 pj = sc.xyz / max(sc.w, 1e-4);
        if (pj.x < 0.025 || pj.x > 0.975 || pj.y < 0.025 || pj.y > 0.975 || pj.z <= 0.002 || pj.z >= 0.998) return 1.0;
        float t = 1.35 / 1024.0;
        float bias = 0.0021;
        float lit = 0.0;
        lit += (pj.z - bias <= unpackRGBAToDepth(texture2D(smap, pj.xy + vec2(-t, -t)))) ? 0.25 : 0.0;
        lit += (pj.z - bias <= unpackRGBAToDepth(texture2D(smap, pj.xy + vec2( t, -t)))) ? 0.25 : 0.0;
        lit += (pj.z - bias <= unpackRGBAToDepth(texture2D(smap, pj.xy + vec2(-t,  t)))) ? 0.25 : 0.0;
        lit += (pj.z - bias <= unpackRGBAToDepth(texture2D(smap, pj.xy + vec2( t,  t)))) ? 0.25 : 0.0;
        float edge = smoothstep(0.025, 0.12, min(min(pj.x, 1.0 - pj.x), min(pj.y, 1.0 - pj.y)))
          * (1.0 - smoothstep(100.0, 142.0, distCam));
        return mix(1.0, lit, edge);
      }
      vec3 applyShanghaiHaze(vec3 col, float distCam, float wy, vec3 fogC, float fogD) {
        float eff = max(0.0, distCam - 150.0);
        float hFac = exp(-max(0.0, wy) * 0.0014);
        float fAmt = clamp(1.0 - exp(-eff * fogD * hFac), 0.0, 0.65);
        return mix(col, fogC, fAmt);
      }`;

    if (isRoadAsphalt) {
      // Dedicated seamless matte PBR asphalt receives soft 4-tap PCF sun & tree shadows + Shanghai aerial haze!
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uSunShadowMap = sharedUniforms.sunShadowMap;
        shader.uniforms.uSunShadowMatrix = sharedUniforms.sunShadowMatrix;
        shader.uniforms.uShadowReady = sharedUniforms.shadowReady;
        shader.uniforms.uFogColor = sharedUniforms.fogColor;
        shader.uniforms.uFogDensity = sharedUniforms.fogDensity;
        shader.vertexShader = shader.vertexShader
          .replace("#include <common>", `#include <common>\nvarying vec3 vAsphWorldPos;\nvarying vec3 vAsphWorldNorm;`)
          .replace(
            "#include <begin_vertex>",
            `#include <begin_vertex>\nvAsphWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvAsphWorldNorm = normalize(mat3(modelMatrix) * objectNormal);`,
          );
        shader.fragmentShader = shader.fragmentShader
          .replace(
            "#include <common>",
            `#include <common>
            #include <packing>
            uniform sampler2D uSunShadowMap;
            uniform mat4 uSunShadowMatrix;
            uniform float uShadowReady;
            uniform vec3 uFogColor;
            uniform float uFogDensity;
            varying vec3 vAsphWorldPos;
            varying vec3 vAsphWorldNorm;
            ${PCF_SHADOW_GLSL}`,
          )
          .replace(
            "#include <map_fragment>",
            `#include <map_fragment>
            float asphDist = length(cameraPosition - vAsphWorldPos);
            float asphLit = sampleSoftSunShadow(vAsphWorldPos, vAsphWorldNorm, asphDist, uSunShadowMap, uSunShadowMatrix, uShadowReady);
            diffuseColor.rgb *= mix(0.62, 1.0, asphLit);`,
          )
          .replace(
            "#include <tonemapping_fragment>",
            `gl_FragColor.rgb = applyShanghaiHaze(gl_FragColor.rgb, length(cameraPosition - vAsphWorldPos), vAsphWorldPos.y, uFogColor, uFogDensity);
            #include <tonemapping_fragment>`,
          );
      };
      return;
    }
    if (isFacade) {
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uNightMix = sharedUniforms.nightMix;
        shader.uniforms.uSunShadowMap = sharedUniforms.sunShadowMap;
        shader.uniforms.uSunShadowMatrix = sharedUniforms.sunShadowMatrix;
        shader.uniforms.uShadowReady = sharedUniforms.shadowReady;
        shader.uniforms.uFogColor = sharedUniforms.fogColor;
        shader.uniforms.uFogDensity = sharedUniforms.fogDensity;
        shader.vertexShader = shader.vertexShader
          .replace("#include <common>", `#include <common>\nvarying vec3 vFacWorldPos;\nvarying vec3 vFacWorldNorm;`)
          .replace(
            "#include <begin_vertex>",
            `#include <begin_vertex>\nvFacWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvFacWorldNorm = normalize(mat3(modelMatrix) * objectNormal);`,
          );
        shader.fragmentShader = shader.fragmentShader
          .replace(
            "#include <common>",
            `#include <common>
            #include <packing>
            uniform float uNightMix;
            uniform sampler2D uSunShadowMap;
            uniform mat4 uSunShadowMatrix;
            uniform float uShadowReady;
            uniform vec3 uFogColor;
            uniform float uFogDensity;
            varying vec3 vFacWorldPos;
            varying vec3 vFacWorldNorm;
            ${PCF_SHADOW_GLSL}`,
          )
          .replace(
            "#include <map_fragment>",
            `#include <map_fragment>
            float facDist = length(cameraPosition - vFacWorldPos);
            float facLit = sampleSoftSunShadow(vFacWorldPos, vFacWorldNorm, facDist, uSunShadowMap, uSunShadowMatrix, uShadowReady);
            diffuseColor.rgb *= mix(0.66, 1.0, facLit);`,
          )
          .replace(
            "#include <roughnessmap_fragment>",
            `#include <roughnessmap_fragment>
            if (uNightMix > 0.05 && roughnessFactor < 0.32 && abs(vFacWorldNorm.y) < 0.35 && vFacWorldPos.y > 0.6) {
              vec3 roomCell = floor(vFacWorldPos / vec3(3.5, 3.0, 3.5));
              float rHash = fract(sin(dot(roomCell, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
              if (rHash > 0.34) {
                vec3 warmGlow = mix(vec3(1.0, 0.80, 0.48), vec3(1.0, 0.91, 0.72), fract(rHash * 7.3));
                totalEmissiveRadiance += warmGlow * uNightMix * (0.72 + 0.48 * fract(rHash * 13.1));
              }
            }`,
          )
          .replace(
            "#include <tonemapping_fragment>",
            `gl_FragColor.rgb = applyShanghaiHaze(gl_FragColor.rgb, length(cameraPosition - vFacWorldPos), vFacWorldPos.y, uFogColor, uFogDensity);
            #include <tonemapping_fragment>`,
          );
      };
      return;
    }
    if (!isSatGround) return;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uSunShadowMap = sharedUniforms.sunShadowMap;
      shader.uniforms.uSunShadowMatrix = sharedUniforms.sunShadowMatrix;
      shader.uniforms.uShadowReady = sharedUniforms.shadowReady;
      shader.uniforms.uDetailMap = sharedUniforms.detailMap;
      shader.uniforms.uDetailRect = sharedUniforms.detailRect;
      shader.uniforms.uFogColor = sharedUniforms.fogColor;
      shader.uniforms.uFogDensity = sharedUniforms.fogDensity;
      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          `#include <common>\nvarying vec3 vBlWorldPos;\nvarying vec3 vBlWorldNorm;`,
        )
        .replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>\nvBlWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvBlWorldNorm = normalize(mat3(modelMatrix) * objectNormal);`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          `#include <common>
          #include <packing>
          uniform sampler2D uSunShadowMap;
          uniform mat4 uSunShadowMatrix;
          uniform float uShadowReady;
          uniform sampler2D uDetailMap;
          uniform vec4 uDetailRect;
          uniform vec3 uFogColor;
          uniform float uFogDensity;
          varying vec3 vBlWorldPos;
          varying vec3 vBlWorldNorm;
          float blHash12(vec2 p) {
            vec3 h = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
            h += dot(h, h.yzx + 33.33);
            return fract((h.x + h.y) * h.z);
          }
          float blNoise(vec2 p) {
            vec2 i = floor(p);
            vec2 f = fract(p);
            vec2 u = f * f * (3.0 - 2.0 * f);
            return mix(
              mix(blHash12(i), blHash12(i + vec2(1.0, 0.0)), u.x),
              mix(blHash12(i + vec2(0.0, 1.0)), blHash12(i + vec2(1.0, 1.0)), u.x),
              u.y
            );
          }
          ${PCF_SHADOW_GLSL}`,
        )
        .replace(
          "#include <map_fragment>",
          `#include <map_fragment>
          float blDist = length(cameraPosition - vBlWorldPos);
          // Blend live/cached z=19 (0.25m/px) ultra-crisp patch when available
          if (uDetailRect.z > 0.0 && vBlWorldNorm.y > 0.92 && vBlWorldPos.y < 12.0) {
            vec2 qd = (vBlWorldPos.xz - uDetailRect.xy) / uDetailRect.zw;
            if (all(greaterThanEqual(qd, vec2(0.04))) && all(lessThanEqual(qd, vec2(0.96)))) {
              vec4 hiD = texture2D(uDetailMap, qd);
              vec2 ef = smoothstep(vec2(0.04), vec2(0.11), qd) * smoothstep(vec2(0.04), vec2(0.11), 1.0 - qd);
              diffuseColor.rgb = mix(diffuseColor.rgb, hiD.rgb, hiD.a * ef.x * ef.y * 0.68);
            }
          }
          // Close-up procedural ground synthesis (<95m): kills blurry 0.97m/px satellite blobs with crisp grass blades or concrete courtyard pavers!
          float blClose = 1.0 - smoothstep(14.0, 95.0, blDist);
          if (blClose > 0.01 && vBlWorldNorm.y > 0.85) {
            float gEx = diffuseColor.g - max(diffuseColor.r, diffuseColor.b);
            float isGrass = smoothstep(0.008, 0.028, gEx);
            float nMacro = blNoise(vBlWorldPos.xz * 2.2) - 0.5;
            float nMid = blNoise(vBlWorldPos.xz * 12.5) - 0.5;
            float nFine = blNoise(vBlWorldPos.xz * 48.0) - 0.5;
            // Crisp turf blades + clover variation for green verges/parks
            vec3 turfCol = diffuseColor.rgb * (0.94 + nMacro * 0.16 + nMid * 0.22 + nFine * 0.26);
            turfCol += vec3(-0.008, 0.014, -0.010) * (nMid + 0.5);
            // Crisp concrete plaza slabs (1.4m joints + fine mineral aggregate) for courtyards & aprons
            vec2 slabUv = fract(vBlWorldPos.xz / 1.40);
            float joint = step(slabUv.x, 0.032) + step(slabUv.y, 0.032);
            float slabTone = blHash12(floor(vBlWorldPos.xz / 1.40)) * 0.055 - 0.028;
            vec3 concBase = mix(diffuseColor.rgb, vec3(dot(diffuseColor.rgb, vec3(0.30, 0.58, 0.12))), 0.28);
            vec3 concCol = concBase * (1.0 + slabTone + nMid * 0.06 + nFine * 0.11 - min(joint, 1.0) * 0.14);
            vec3 synthGround = mix(concCol, turfCol, isGrass);
            diffuseColor.rgb = mix(diffuseColor.rgb, synthGround, blClose * 0.72);
          }
          float blLit = sampleSoftSunShadow(vBlWorldPos, vBlWorldNorm, blDist, uSunShadowMap, uSunShadowMatrix, uShadowReady);
          diffuseColor.rgb *= mix(0.66, 1.0, blLit);`,
        )
        .replace(
          "#include <tonemapping_fragment>",
          `gl_FragColor.rgb = applyShanghaiHaze(gl_FragColor.rgb, length(cameraPosition - vBlWorldPos), vBlWorldPos.y, uFogColor, uFogDensity);
          #include <tonemapping_fragment>`,
        );
    };
  }

  function disposeBlenderChunk(root) {
    if (!root) return;
    const seenMats = new Set();
    const seenTex = new Set();
    for (const m of root.userData?.meshes || []) {
      m.geometry?.dispose();
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      for (const mat of mats) {
        if (!mat || seenMats.has(mat)) continue;
        seenMats.add(mat);
        for (const k of ["map", "normalMap", "roughnessMap", "metalnessMap", "aoMap", "emissiveMap"]) {
          if (mat[k] && !seenTex.has(mat[k])) {
            seenTex.add(mat[k]);
            mat[k].dispose?.();
          }
        }
        mat.dispose?.();
      }
    }
  }

  function blenderGridOf(x, z) {
    if (!blenderGrid) return [0, 0];
    const btx = T.MathUtils.clamp(
      Math.floor((x - blenderGrid.xMin) / blenderGrid.tileMeters),
      0,
      blenderGrid.n - 1,
    );
    const btz = T.MathUtils.clamp(
      Math.floor((z - blenderGrid.zMin) / blenderGrid.tileMeters),
      0,
      blenderGrid.n - 1,
    );
    return [btx, btz];
  }

  async function loadBlenderChunk(bKeyStr) {
    if (!gltfLoader || loadedBlender.has(bKeyStr) || loadingBlender.has(bKeyStr)) return;
    const entry = blenderLookup.get(bKeyStr);
    if (!entry) return;
    loadingBlender.add(bKeyStr);
    try {
      const res = await fetchPackResource(`${basePath}${entry.file}`, signal);
      const buf = await res.arrayBuffer();
      if (dead || signal?.aborted) return;
      const gltf = await gltfLoader.parseAsync(buf, basePath);
      if (dead || signal?.aborted) return;
      const root = gltf.scene;
      const meshes = [];
      root.traverse((obj) => {
        if (!obj.isMesh) return;
        const nm = obj.name || "";
        const isArch =
          nm.startsWith("BuildingFacades") ||
          nm.startsWith("SatRoofs") ||
          nm.startsWith("StreetCorridorAndFacades");
        const isSatGround =
          nm.startsWith("SatGround") ||
          nm.startsWith("SatRoofs") ||
          nm.startsWith("SatGroundAndRoofs");
        const isRoadAsphalt = nm.startsWith("RoadAsphalt");
        const isWater = nm.startsWith("CanalWater");
        const isFacade =
          nm.startsWith("BuildingFacades") ||
          nm.startsWith("StreetCorridor") ||
          nm.startsWith("StreetCorridorAndFacades");
        obj.userData.isArch = isArch;
        obj.userData.castsSunShadow = isArch;
        if (isArch) obj.visible = showBuildings;
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const mat of mats) {
          enhanceBlenderMaterial(mat, { isSatGround, isRoadAsphalt, isWater, isFacade });
        }
        obj.geometry?.computeBoundingSphere();
        meshes.push(obj);
      });
      root.userData = { cx: entry.cx, cz: entry.cz, meshes };
      blenderGroup.add(root);
      loadedBlender.set(bKeyStr, root);
      shadowDirty = true;
      lastActiveAt = performance.now();
    } catch {
      /* ignore aborted/missing chunk */
    } finally {
      loadingBlender.delete(bKeyStr);
    }
  }

  function ensureNearbyBlenderChunks() {
    if (!hasBlender5km || !blenderGrid) return;
    const [bx, bz] = blenderGridOf(player.x, player.z);
    const cellK = `${bx}-${bz}`;
    if (cellK === lastBlenderCellKey) return;
    lastBlenderCellKey = cellK;

    // Load center chunk first, then 8 neighbors in 3x3 ring (6km x 6km live window!)
    const ring = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const nx = bx + dx;
        const nz = bz + dz;
        if (nx >= 0 && nx < blenderGrid.n && nz >= 0 && nz < blenderGrid.n) {
          ring.push({ k: `${nx}-${nz}`, d: Math.hypot(dx, dz) });
        }
      }
    }
    ring.sort((a, b) => a.d - b.d);
    for (const item of ring) {
      void loadBlenderChunk(item.k);
    }

    for (const [k, root] of loadedBlender.entries()) {
      const [tx, tz] = k.split("-").map(Number);
      if (Math.max(Math.abs(tx - bx), Math.abs(tz - bz)) > 2) {
        blenderGroup.remove(root);
        disposeBlenderChunk(root);
        loadedBlender.delete(k);
      }
    }
  }

  function ensureNearbyChunks() {
    ensureNearbyBlenderChunks();
    const [cx, cz] = gridOf(player.x, player.z);
    const key = `${cx}-${cz}`;
    if (key === lastCellKey) return;
    lastCellKey = key;

    const needed = new Set();
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const nx = cx + dx,
          nz = cz + dz;
        if (nx >= 0 && nx < pack.tileGrid && nz >= 0 && nz < pack.tileGrid) {
          const k = `${nx}-${nz}`;
          needed.add(k);
          if (!hasBlender5km) {
            void loadBuildingChunk(k);
          }
          void loadStreetChunk(k);
        }
      }
    }
    // Unload distant building & streetscape chunks beyond Chebyshev distance 2 to keep GPU memory & tris lean
    for (const [k, mesh] of loadedBld.entries()) {
      const [gx, gz] = k.split("-").map(Number);
      if (Math.max(Math.abs(gx - cx), Math.abs(gz - cz)) > 2) {
        buildingsGroup.remove(mesh);
        mesh.geometry.dispose();
        loadedBld.delete(k);
      }
    }
    for (const [k, group] of loadedStreet.entries()) {
      const [gx, gz] = k.split("-").map(Number);
      if (Math.max(Math.abs(gx - cx), Math.abs(gz - cz)) > 2) {
        streetsGroup.remove(group);
        for (const d of group.userData.disposables || []) d.dispose?.();
        loadedStreet.delete(k);
        loadedStreetRawData.delete(k);
        allLoadedPois.delete(k);
        allLoadedSigns.delete(k);
        allLoadedRoads.delete(k);
        chunkPoiBuckets.delete(k);
        chunkSignBuckets.delete(k);
        chunkRoadBuckets.delete(k);
      }
    }
  }

  let dynamicScale = 1.0;
  let emaFrameMs = 16;
  let lastScaleChangeAt = 0;

  function applyRenderResolution() {
    const w = container.clientWidth || 360;
    const h = container.clientHeight || 480;
    // Pixel-budget DPR cap (<= ~1.35M base pixels -> prevents 4.67M px GPU stalls on 1080p/2K HiDPI laptops!)
    const budgetDpr = Math.sqrt(1_350_000 / Math.max(1, w * h));
    const baseDpr = T.MathUtils.clamp(Math.min(devicePixelRatio || 1, budgetDpr), 0.78, 1.15);
    renderer.setPixelRatio(Math.max(0.65, baseDpr * dynamicScale));
    renderer.setSize(w, h, false);
  }

  function resize() {
    const w = container.clientWidth || 360;
    const h = container.clientHeight || 480;
    applyRenderResolution();
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    cameraL.aspect = w / 2 / h;
    cameraL.updateProjectionMatrix();
    cameraR.aspect = w / 2 / h;
    cameraR.updateProjectionMatrix();
    lastActiveAt = performance.now();
  }

  function sampleRouteAt(distM) {
    if (localRoute.length < 2) return null;
    const clamped = T.MathUtils.clamp(distM, 0, totalRouteLen);
    let idx = routeCumulative.findIndex((s) => s >= clamped);
    if (idx <= 0) idx = 1;
    const a = localRoute[idx - 1],
      b = localRoute[idx];
    const seg = routeCumulative[idx] - routeCumulative[idx - 1] || 1;
    const t = (clamped - routeCumulative[idx - 1]) / seg;
    return {
      x: a.x + (b.x - a.x) * t,
      z: a.z + (b.z - a.z) * t,
      yaw: Math.atan2(b.x - a.x, -(b.z - a.z)),
      done: clamped >= totalRouteLen - 0.5,
    };
  }

  function computeLookAheadRouteYaw() {
    if (localRoute.length < 2 || totalRouteLen < 1) return null;
    let bestD2 = Infinity;
    let snapped = 0;
    for (let i = 1; i < localRoute.length; i++) {
      const ax = localRoute[i - 1].x,
        az = localRoute[i - 1].z;
      const bx = localRoute[i].x,
        bz = localRoute[i].z;
      const vx = bx - ax,
        vz = bz - az;
      const len2 = vx * vx + vz * vz || 1;
      const t = Math.max(0, Math.min(1, ((player.x - ax) * vx + (player.z - az) * vz) / len2));
      const px = ax + vx * t;
      const pz = az + vz * t;
      const d2 = (player.x - px) ** 2 + (player.z - pz) ** 2;
      if (d2 < bestD2) {
        bestD2 = d2;
        snapped = routeCumulative[i - 1] + t * (routeCumulative[i] - routeCumulative[i - 1]);
      }
    }
    const lookDist = Math.min(totalRouteLen, snapped + 16);
    const sample = sampleRouteAt(lookDist);
    if (!sample) return null;
    const dx = sample.x - player.x;
    const dz = sample.z - player.z;
    return Math.hypot(dx, dz) > 1.2 ? Math.atan2(dx, -dz) : sample.yaw;
  }

  function computeHudSnapshot() {
    const w = container.clientWidth || 360;
    const h = container.clientHeight || 480;
    const proj = new T.Vector3();
    const visiblePois = [];
    const nearbyShopsRaw = [];
    const nearbyBuildingsRaw = [];
    const nearbyAllForRoute = [];
    const seenQuick = new Set();
    let nearestSign = null;
    let nearestSignD = 180;

    for (const list of queryNearbyBuckets(chunkSignBuckets, player.x, player.z, 200)) {
      for (const sg of list) {
        const d = Math.hypot(sg.x - player.x, sg.z - player.z);
        if (d < nearestSignD) {
          nearestSignD = d;
          nearestSign = { ...sg, distance: Math.round(d) };
        }
      }
    }

    const currentRoad = findNearestRoadNameAt(player.x, player.z, 45);

    let nearestBus = null;
    let nearestBusD = 480;
    const hasActiveRoute = localRoute.length >= 2;
    const isNarrow = w < 640;
    const topSafe = hasActiveRoute ? (isNarrow ? 344 : 184) : isNarrow ? 268 : 142;
    const botSafe = isNarrow ? 284 : 158;
    const maxDist = player.elevated ? 850 : labelFilter === "all" ? 560 : 720;

    if (blenderShopBuckets.size > 0) {
      const sgx = Math.floor(player.x / BRIDGE_CELL);
      const sgz = Math.floor(player.z / BRIDGE_CELL);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          const sList = blenderShopBuckets.get(`${sgx + dx}:${sgz + dz}`);
          if (!sList) continue;
          for (let i = 0; i < sList.length; i++) {
            const sh = sList[i];
            if (!sh?.n) continue;
            const d = Math.hypot(sh.x - player.x, sh.z - player.z);
            if (d <= 220) {
              nearbyAllForRoute.push({
                id: sh.id,
                name: sh.n,
                type: sh.cat || "shop",
                pal: sh.pal || "",
                sub: sh.sub || "",
                x: sh.x,
                z: sh.z,
                distance: Math.round(d),
                ...project.toGeo(sh.x, sh.z),
              });
            }
          }
        }
      }
    }

    for (const list of queryNearbyBuckets(chunkPoiBuckets, player.x, player.z, Math.max(maxDist, 620))) {
      for (const rawPoi of list) {
        const poi = applyCustomLabel(packId, rawPoi, customLabelsMap);
        const d = Math.hypot(poi.x - player.x, poi.z - player.z);
        if ((poi.type === "bus" || poi.type === "metro") && d < nearestBusD) {
          nearestBusD = d;
          nearestBus = { ...poi, distance: Math.round(d) };
        }
        if (d <= 620 && poi.name && !poi.name.includes("侧楼")) {
          const enriched = {
            ...poi,
            ...(Number.isFinite(poi.lat) && Number.isFinite(poi.lon) ? {} : project.toGeo(poi.x, poi.z)),
            distance: Math.round(d),
          };
          if (d <= 220) nearbyAllForRoute.push(enriched);
          if (isShopPoi(poi.type)) {
            nearbyShopsRaw.push(enriched);
          } else if (isBuildingPoi(poi.type)) {
            nearbyBuildingsRaw.push(enriched);
          }
        }
        if (d > maxDist || d < 8) continue;
        if (!matchesLabelFilter(poi.type, labelFilter)) continue;

        // Eye-level smart vertical projection: keeps ground-floor shops & tall apartment numbers comfortably inside pedestrian sightline!
        const rawH = Number.isFinite(poi.h) ? poi.h : 8.5;
        const anchorH =
          player.elevated || player.viewMode === "elevated"
            ? rawH
            : isShopPoi(poi.type) || poi.type === "bus" || poi.type === "metro" || poi.type === "gate"
              ? Math.min(rawH, 4.2)
              : player.viewMode === "cruise"
                ? Math.min(rawH, 16 + d * 0.08)
                : Math.min(rawH, 4.8 + d * 0.12);
        proj.set(poi.x, ground(poi.x, poi.z) + anchorH, poi.z).project(camera);
        if (proj.z > 1 || proj.z < -1) continue;
        const sx = ((proj.x + 1) * w) / 2;
        const sy = ((1 - proj.y) * h) / 2;
        // Keep markers clear of top HUD / Senior Navigation Banner, right tool rail, bottom-left photo card & bottom dock
        const minTopY = hasActiveRoute ? (isNarrow ? 344 : 184) : isNarrow ? 268 : 72;
        if (sx < 44 || sx > w - 108 || sy < minTopY || sy > h - botSafe) continue;
        if (!isNarrow && sx < 340 && sy < topSafe) continue;
        if (!isNarrow && sx > w - 265 && sy < 86) continue;
        if (sx < 292 && sy > h - (isNarrow ? 290 : 224)) continue;

        const prio = poi.prio || 2;
        // Senior-focused LOD priority: bus/metro, storefront shops/pharmacies/markets, gates & numbered buildings rank highest!
        const typeBonus =
          poi.type === "bus" || poi.type === "metro"
            ? -55
            : isShopPoi(poi.type) || poi.type === "hospital"
              ? -44
              : poi.type === "gate"
                ? -42
                : poi.type === "building" && prio === 1
                  ? -45
                  : poi.type === "compound" || poi.type === "civic"
                    ? -30
                    : 0;
        const score = d + (prio - 1) * 78 + typeBonus;

        visiblePois.push({
          ...poi,
          distance: Math.round(d),
          screenX: Math.round(sx),
          screenY: Math.round(sy),
          _score: score,
        });
      }
    }
    visiblePois.sort((a, b) => a._score - b._score);
    // Sort by distance FIRST, then deduplicate so the nearest shop/building always wins!
    nearbyShopsRaw.sort((a, b) => a.distance - b.distance);
    nearbyBuildingsRaw.sort((a, b) => a.distance - b.distance);
    nearbyAllForRoute.sort(
      (a, b) => a.distance - b.distance || (b.pal ? 1 : 0) - (a.pal ? 1 : 0),
    );

    function dedupSortedPois(arr, cap) {
      const out = [];
      const seen = new Set();
      for (const item of arr) {
        const k = `${item.type}:${item.name}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(item);
        if (out.length >= cap) break;
      }
      return out;
    }
    const nearbyShops = dedupSortedPois(nearbyShopsRaw, 18);
    const nearbyBuildings = dedupSortedPois(nearbyBuildingsRaw, 22);
    const nearbyRouteRefs = dedupSortedPois(nearbyAllForRoute, 40);

    // Multi-tier Amap-3D spatial layout: exact per-label width/height AABB collision & edge safety (ZERO clipping or overlap!)
    const picked = [];
    const seenNames = new Set();
    const maxBadges = w < 640 ? 8 : 15;
    const badgeTopFloor = hasActiveRoute ? (isNarrow ? 338 : 176) : isNarrow ? 258 : 66;
    for (const item of visiblePois) {
      if (seenNames.has(item.name)) continue;
      const isNear = item.distance <= 210 && picked.length < (w < 640 ? 4 : 7);
      const hasSub =
        Boolean(item.sub) &&
        (isNear || item.type === "bus" || item.type === "metro" || isShopPoi(item.type)) &&
        !item.sub.includes("点此标楼号");
      const nameW = item.name.length * (isNear ? 14 : 13) + 84;
      const subW = hasSub ? Math.min(220, item.sub.length * 8.5 + 34) : 0;
      const estW = Math.min(252, Math.max(108, nameW, subW));
      const estH = hasSub ? 60 : 42;
      // Keep full badge box cleanly inside viewport margins and away from right tool rail & top banner
      if (item.screenX - estW * 0.5 < 10 || item.screenX + estW * 0.5 > w - 92) continue;
      if (item.screenY - estH - 14 < badgeTopFloor) continue;
      if (w >= 640 && item.screenX - estW * 0.5 < 344 && item.screenY < topSafe) continue;
      if (w >= 640 && item.screenX + estW * 0.5 > w - 260 && item.screenY < 88) continue;
      if (item.screenX - estW * 0.5 < 296 && item.screenY > h - (w < 640 ? 288 : 224)) continue;
      if (
        picked.some(
          (p) =>
            Math.abs(p.screenX - item.screenX) < (p._w + estW) * 0.5 + 8 &&
            Math.abs(p.screenY - item.screenY) < (p._h + estH) * 0.5 + 8,
        )
      ) {
        continue;
      }
      seenNames.add(item.name);
      picked.push({
        ...item,
        plan2d:
          isBuildingPoi(item.type) || isShopPoi(item.type) || item.type === "gate"
            ? lookupBuildingPlan(item)
            : null,
        tier: isNear ? "near" : "mid",
        _w: estW,
        _h: estH,
      });
      if (picked.length >= maxBadges) break;
    }

    // Find closest real-life photographed storefront / street intersection within 1.2 km
    let nearbyPhoto = null;
    let bestPhotoD = 1200;
    for (const p of localPhotoPlaces) {
      const d = Math.hypot(p.x - player.x, p.z - player.z);
      if (d < bestPhotoD) {
        bestPhotoD = d;
        nearbyPhoto = { ...p, distance: Math.round(d) };
      }
    }

    const rawGuidance = hasActiveRoute
      ? computeSeniorRouteGuidance({
          localRoute,
          routeCumulative,
          routeSteps,
          targetName: routeTargetName,
          playerX: player.x,
          playerZ: player.z,
          playerYaw: player.yaw,
          nearbyPois: nearbyRouteRefs,
        })
      : null;
    const navGuidance = rawGuidance
      ? {
          ...rawGuidance,
          targetGeo: project.toGeo(localRoute.at(-1).x, localRoute.at(-1).z),
        }
      : null;

    const headingDeg = (((player.yaw * 180) / Math.PI) % 360 + 360) % 360;
    const distFromCenter = Math.round(
      Math.hypot(player.x - playCenter.x, player.z - playCenter.z),
    );
    const quickDestinations = getQuickSeniorDestinations();
    return {
      geo: project.toGeo(player.x, player.z),
      x: player.x,
      z: player.z,
      yaw: player.yaw,
      headingDeg,
      distFromCenter,
      playCenterName: playCenter.name,
      hasBlender5km,
      loadedBlenderChunks: loadedBlender.size,
      playRadius,
      viewMode: player.viewMode,
      routeOverview: player.viewMode === "route_overview",
      currentRoad,
      nearestSign,
      nearestBus,
      nearbyPhoto,
      visiblePois: picked,
      nearbyShops,
      nearbyBuildings,
      quickDestinations,
      navGuidance,
      hasRoute: hasActiveRoute,
      routeTargetName,
      labelFilter,
      autoWalk,
      routePercent: navGuidance
        ? navGuidance.progressPct
        : totalRouteLen > 0
          ? Math.round((routeProgress / totalRouteLen) * 100)
          : 0,
      loadedBuildings: loadedBld.size,
      loadedStreets: loadedStreet.size,
      sceneStyle,
      showBuildings,
      liveSatelliteReady,
    };
  }

  function getQuickSeniorDestinations() {
    const cellKey = `${Math.round(player.x / 20)}:${Math.round(player.z / 20)}:${allLoadedPois.size}:${allLoadedPois.get("extra")?.length || 0}`;
    if (cachedQuickDest && cachedQuickCell === cellKey) {
      return cachedQuickDest;
    }
    const pool = [...blenderShopPois];
    if (hasBlender5km) {
      pool.push({
        id: "cur:gate-ruihe-e",
        name: "瑞和苑·东门",
        type: "gate",
        label: "5公里实景中心",
        sub: "周东南路出入口 · 近居委会/42号楼",
        x: 319.8,
        z: 12.8,
        lat: 31.0879,
        lon: 121.587729,
      });
    }
    for (const arr of allLoadedPois.values()) {
      for (const p of arr) {
        if (!p || !p.name) continue;
        if (Number.isFinite(p.x) && Number.isFinite(p.z)) {
          pool.push(Number.isFinite(p.lat) && Number.isFinite(p.lon) ? p : { ...p, ...project.toGeo(p.x, p.z) });
        } else if (Number.isFinite(p.lat) && Number.isFinite(p.lon)) {
          const loc = project.toLocal(p);
          pool.push({ ...p, x: loc.x, z: loc.z });
        }
      }
    }
    cachedQuickDest = pickSeniorQuickDestinations(pool, { x: player.x, z: player.z });
    cachedQuickCell = cellKey;
    return cachedQuickDest;
  }

  const raycaster = new T.Raycaster();
  let cachedMinimap = null;
  let lastMinimapAt = 0;
  let lastMinimapX = Infinity;
  let lastMinimapZ = Infinity;

  function getMinimapData(force = false) {
    const now = performance.now();
    if (
      !force &&
      cachedMinimap &&
      now - lastMinimapAt < 500 &&
      Math.hypot(player.x - lastMinimapX, player.z - lastMinimapZ) < 16
    ) {
      return { ...cachedMinimap, px: player.x, pz: player.z, yaw: player.yaw };
    }
    lastMinimapAt = now;
    lastMinimapX = player.x;
    lastMinimapZ = player.z;
    const base = extractMinimapData(loadedStreetRawData, player.x, player.z, localRoute, 320);
    // Fuse exact 2D building footprint polygons (`plan2d.json.gz`) & complete 5km canal geometry for Amap-style 2D plan minimap!
    const buildings2d = [];
    if (plan2dBuckets.size > 0) {
      const gx = Math.floor(player.x / PLAN2D_CELL);
      const gz = Math.floor(player.z / PLAN2D_CELL);
      const rCells = Math.ceil(330 / PLAN2D_CELL);
      const raw = [];
      for (let dx = -rCells; dx <= rCells; dx++) {
        for (let dz = -rCells; dz <= rCells; dz++) {
          const list = plan2dBuckets.get(`${gx + dx}:${gz + dz}`);
          if (!list) continue;
          for (let i = 0; i < list.length; i++) {
            const b = list[i];
            const d2 = (b.cx - player.x) ** 2 + (b.cz - player.z) ** 2;
            if (d2 <= 325 * 325) raw.push({ b, d2 });
          }
        }
      }
      raw.sort((a, b) => a.d2 - b.d2);
      const lim = Math.min(raw.length, 185);
      for (let i = 0; i < lim; i++) {
        const { b, d2 } = raw[i];
        buildings2d.push({
          cx: b.cx,
          cz: b.cz,
          n: b.n,
          f: b.f,
          p: b.p,
          d2,
        });
      }
    }
    const mergedWaters = [...(base.waters || [])];
    if (plan2dWaterBoxes.length > 0) {
      const xMin = player.x - 350, xMax = player.x + 350;
      const zMin = player.z - 350, zMax = player.z + 350;
      for (let i = 0; i < plan2dWaterBoxes.length; i++) {
        const wb = plan2dWaterBoxes[i];
        if (wb.maxX >= xMin && wb.minX <= xMax && wb.maxZ >= zMin && wb.minZ <= zMax) {
          mergedWaters.push(wb.ring);
        }
      }
    }
    cachedMinimap = { ...base, waters: mergedWaters, buildings2d };
    return { ...cachedMinimap, yaw: player.yaw };
  }

  let rafId = 0;
  let lastT = performance.now();
  let lastRenderAt = 0;
  let lastHudAt = 0;
  let signalTick = 0;

  function targetEyeHeight() {
    if (player.elevated || player.viewMode === "elevated") return 48.0;
    if (player.viewMode === "route_overview") return 22.0;
    if (player.viewMode === "cruise") return 14.5;
    return sceneStyle === "satellite" ? 12.5 : 2.15;
  }

  function animate(now) {
    if (dead) return;
    rafId = requestAnimationFrame(animate);
    const dt = Math.min(0.08, (now - lastT) / 1000);
    lastT = now;

    const tgtH = targetEyeHeight();
    const moving =
      autoWalk ||
      Boolean(player.walkTarget) ||
      player.moveForward !== 0 ||
      player.turnRate !== 0 ||
      Math.abs(tgtH - player.eyeHeight) > 0.06;
    if (moving) lastActiveAt = now;

    // Full 60fps while moving/interacting, smooth 15fps when completely stationary (cool GPU!)
    const isIdle = !moving && now - lastActiveAt > 900;
    if (isIdle && now - lastRenderAt < 66) return;
    const frameGap = lastRenderAt ? now - lastRenderAt : 16;
    lastRenderAt = now;

    // Adaptive Dynamic Resolution Scaling while actively moving: guarantees smooth FPS on integrated GPUs!
    if (!isIdle && frameGap < 250) {
      emaFrameMs = emaFrameMs * 0.85 + frameGap * 0.15;
      if (now - lastScaleChangeAt > 900) {
        if (emaFrameMs > 28 && dynamicScale > 0.72) {
          dynamicScale = Math.max(0.72, dynamicScale - 0.12);
          lastScaleChangeAt = now;
          applyRenderResolution();
        } else if (emaFrameMs < 18 && dynamicScale < 1.0) {
          dynamicScale = Math.min(1.0, dynamicScale + 0.08);
          lastScaleChangeAt = now;
          applyRenderResolution();
        }
      }
    } else if (isIdle && dynamicScale < 1.0 && now - lastScaleChangeAt > 1200) {
      dynamicScale = 1.0;
      lastScaleChangeAt = now;
      applyRenderResolution();
    }

    const timeSec = now * 0.001;
    waterMat.uniforms.time.value = timeSec;
    sharedUniforms.waterTime.value = timeSec;
    treeCanopy.windUniform.value = timeSec;
    walkReticle.pulse(timeSec);

    // Moving 3D vehicles intentionally disabled per user preference (keep street clear and calm for senior recognition!)
    const hdVisible = sceneStyle === "hd";
    treeStreamGroup.visible = hdVisible;
    livingTraffic.group.visible = false;

    signalTick += dt;
    if (signalTick > 0.5) {
      signalTick = 0;
      const greenPhase = Math.floor(now / 5000) % 2 === 0;
      signalAssets.greenMat.color.setHex(greenPhase ? 0x30e862 : 0x163820);
      signalAssets.redMat.color.setHex(greenPhase ? 0x421412 : 0xff3b30);
    }

    // Rotate nearby active 3D intersection signs/storefront/building boards to face the player (curbside bus shelters keep fixed curb alignment!)
    for (const sm of activeSignPool.values()) {
      if (sm.userData?.fixedCurbYaw || !sm.userData?.board) continue;
      sm.userData.board.rotation.y = Math.atan2(
        player.x - sm.position.x,
        player.z - sm.position.z,
      );
    }

    // Update animated 3D road-surface chevron carpet, raised 3D route arrows & live foreground compass arrow
    if (routeVisuals) {
      routeVisuals.update(timeSec, player.x, player.z);
      const lookYaw = computeLookAheadRouteYaw();
      const showGuideArrow =
        lookYaw !== null &&
        !player.elevated &&
        player.viewMode !== "elevated" &&
        player.viewMode !== "route_overview";
      if (showGuideArrow) {
        const fwdDist = player.viewMode === "cruise" ? 11.5 : 6.8;
        const ax = player.x + Math.sin(player.yaw) * fwdDist;
        const az = player.z - Math.cos(player.yaw) * fwdDist;
        playerGuideArrow.update(true, ax, ground(ax, az), az, lookYaw, timeSec);
      } else {
        playerGuideArrow.update(false, 0, 0, 0, 0, timeSec);
      }
    }

    let stepDist = 0;
    if (autoWalk && localRoute.length >= 2) {
      player.walkTarget = null;
      walkReticle.group.visible = false;
      const dStep = player.speed * 1.65 * dt;
      routeProgress = Math.min(totalRouteLen, routeProgress + dStep);
      stepDist = dStep;
      const sample = sampleRouteAt(routeProgress);
      if (sample) {
        [player.x, player.z] = clampPlay(sample.x, sample.z);
        let diff = sample.yaw - player.yaw;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        player.yaw += diff * Math.min(1, dt * 4.5);
        if (sample.done) autoWalk = false;
      }
    } else if (player.walkTarget) {
      const dx = player.walkTarget.x - player.x;
      const dz = player.walkTarget.z - player.z;
      const rem = Math.hypot(dx, dz);
      if (rem < 1.2) {
        player.walkTarget = null;
        walkReticle.group.visible = false;
      } else {
        const targetYaw = Math.atan2(dx, -dz);
        let diff = targetYaw - player.yaw;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        player.yaw += diff * Math.min(1, dt * 5.0);
        const glideSpeed = Math.max(player.speed * 2.1, Math.min(18, rem * 0.65));
        const dStep = Math.min(rem, glideSpeed * dt);
        [player.x, player.z] = clampPlay(
          player.x + (dx / rem) * dStep,
          player.z + (dz / rem) * dStep,
        );
        stepDist = dStep;
      }
    } else {
      if (player.turnRate) player.yaw += player.turnRate * dt;
      if (player.moveForward) {
        // Gentle route-assist steering during manual forward walking so elders smoothly follow curves along sidewalks
        if (player.moveForward > 0 && localRoute.length >= 2) {
          let bestD2 = 400.001; // 20m squared
          let segDx = 0;
          let segDz = 0;
          for (let i = 1; i < localRoute.length; i++) {
            const ax = localRoute[i - 1].x;
            const az = localRoute[i - 1].z;
            const bx = localRoute[i].x;
            const bz = localRoute[i].z;
            const vx = bx - ax;
            const vz = bz - az;
            const len2 = vx * vx + vz * vz;
            if (len2 < 0.25) continue;
            const t = Math.max(0, Math.min(1, ((player.x - ax) * vx + (player.z - az) * vz) / len2));
            const dx = player.x - (ax + vx * t);
            const dz = player.z - (az + vz * t);
            const d2 = dx * dx + dz * dz;
            if (d2 < bestD2) {
              bestD2 = d2;
              segDx = vx;
              segDz = vz;
            }
          }
          if (bestD2 <= 400 && (segDx !== 0 || segDz !== 0)) {
            const routeYaw = Math.atan2(segDx, -segDz);
            let diff = routeYaw - player.yaw;
            while (diff > Math.PI) diff -= Math.PI * 2;
            while (diff < -Math.PI) diff += Math.PI * 2;
            if (Math.abs(diff) < 0.95993) {
              player.yaw += diff * Math.min(1, dt * 1.15);
            }
          }
        }
        const dist = player.moveForward * player.speed * dt;
        [player.x, player.z] = clampPlay(
          player.x + Math.sin(player.yaw) * dist,
          player.z - Math.cos(player.yaw) * dist,
        );
        stepDist = Math.abs(dist);
      }
    }

    ensureNearbyChunks();
    syncNearby3DSigns(now);
    rebuildNearbyTrees();
    for (const grp of loadedStreet.values()) {
      if (grp.userData.hdLayer) {
        const dChunk = Math.hypot((grp.userData.cx || 0) - player.x, (grp.userData.cz || 0) - player.z);
        grp.userData.hdLayer.visible = hdVisible && dChunk < 2750;
      }
    }
    for (const mesh of loadedBld.values()) {
      const dB = Math.hypot((mesh.userData.cx || 0) - player.x, (mesh.userData.cz || 0) - player.z);
      mesh.visible = showBuildings && dB < 4800;
    }
    void refreshLiveSatellitePatch();
    bakeSunShadows();

    player.eyeHeight += (tgtH - player.eyeHeight) * Math.min(1, dt * 5.8);
    // Subtle natural walking cadence only in first-person walk mode (respects reduced motion)
    let bobY = 0;
    if (!prefersReducedMotion && player.viewMode === "walk" && !player.elevated && stepDist > 0.01) {
      player.walkPhase += stepDist * 1.65;
      bobY = Math.sin(player.walkPhase) * 0.045;
    }
    const py = ground(player.x, player.z) + player.eyeHeight + bobY;
    camera.position.set(player.x, py, player.z);
    const pitchBias =
      player.elevated || player.viewMode === "elevated"
        ? -0.40
        : player.viewMode === "route_overview"
          ? -0.34
          : player.viewMode === "cruise"
            ? -0.22
            : 0;
    const euler = new T.Euler(
      T.MathUtils.clamp(player.pitch + pitchBias, -1.08, 0.55),
      -player.yaw,
      0,
      "YXZ",
    );
    camera.quaternion.setFromEuler(euler);
    skyDome.position.copy(camera.position);

    const w = container.clientWidth || 360;
    const h = container.clientHeight || 480;
    if (player.stereo) {
      renderer.setScissorTest(true);
      const sep = 0.065;
      const rightX = Math.cos(player.yaw) * sep * 0.5;
      const rightZ = Math.sin(player.yaw) * sep * 0.5;
      cameraL.position.set(player.x - rightX, py, player.z - rightZ);
      cameraL.quaternion.copy(camera.quaternion);
      cameraR.position.set(player.x + rightX, py, player.z + rightZ);
      cameraR.quaternion.copy(camera.quaternion);

      renderer.setViewport(0, 0, w / 2, h);
      renderer.setScissor(0, 0, w / 2, h);
      renderer.render(scene, cameraL);

      renderer.setViewport(w / 2, 0, w / 2, h);
      renderer.setScissor(w / 2, 0, w / 2, h);
      renderer.render(scene, cameraR);
      renderer.setScissorTest(false);
    } else {
      renderer.setViewport(0, 0, w, h);
      renderer.render(scene, camera);
    }

    if (now - lastHudAt > 340) {
      lastHudAt = now;
      onHudUpdate?.(computeHudSnapshot());
    }
  }

  resize();
  if (hasBlender5km) {
    const [initBx, initBz] = blenderGridOf(player.x, player.z);
    await loadBlenderChunk(`${initBx}-${initBz}`);
  }
  ensureNearbyChunks();
  rafId = requestAnimationFrame(animate);

  return {
    pack,
    resize,
    setMove(forward) {
      if (forward !== 0) {
        autoWalk = false;
        player.walkTarget = null;
        walkReticle.group.visible = false;
        userMoved = true;
      }
      player.moveForward = forward;
      lastActiveAt = performance.now();
    },
    setTurn(rate) {
      if (rate !== 0) userMoved = true;
      player.turnRate = rate;
      lastActiveAt = performance.now();
    },
    turnBy(deg) {
      userMoved = true;
      player.yaw += deg * RAD;
      lastActiveAt = performance.now();
    },
    lookDelta(dx, dy) {
      userMoved = true;
      player.yaw -= dx * 0.0045;
      player.pitch = T.MathUtils.clamp(player.pitch - dy * 0.0035, -0.65, 0.52);
      lastActiveAt = performance.now();
    },
    setAbsoluteHeading(deg, pitchRad = null) {
      player.yaw = deg * RAD;
      if (pitchRad !== null) {
        player.pitch = T.MathUtils.clamp(pitchRad, -0.55, 0.45);
      }
      lastActiveAt = performance.now();
    },
    toggleElevated() {
      player.elevated = !player.elevated;
      player.viewMode = player.elevated ? "elevated" : "walk";
      lastActiveAt = performance.now();
      return player.elevated;
    },
    toggleCruise() {
      if (player.viewMode === "cruise") {
        player.viewMode = "walk";
        player.elevated = false;
      } else {
        player.viewMode = "cruise";
        player.elevated = false;
      }
      lastActiveAt = performance.now();
      return player.viewMode;
    },
    walkToScreenPoint(ndcX, ndcY) {
      raycaster.setFromCamera(new T.Vector2(ndcX, ndcY), camera);
      const dir = raycaster.ray.direction;
      if (dir.y >= -0.025) return null;
      const gY = ground(player.x, player.z);
      const t = (gY - raycaster.ray.origin.y) / dir.y;
      if (!Number.isFinite(t) || t < 3.5 || t > 240) return null;
      const rawX = raycaster.ray.origin.x + dir.x * t;
      const rawZ = raycaster.ray.origin.z + dir.z * t;
      const [tx, tz] = clampPlay(rawX, rawZ);
      autoWalk = false;
      userMoved = true;
      player.walkTarget = { x: tx, z: tz };
      walkReticle.group.position.set(tx, ground(tx, tz), tz);
      walkReticle.group.visible = true;
      lastActiveAt = performance.now();
      return { x: tx, z: tz, distance: Math.round(Math.hypot(tx - player.x, tz - player.z)) };
    },
    setSceneStyle(nextStyle) {
      sceneStyle = nextStyle === "satellite" ? "satellite" : "hd";
      for (const group of loadedStreet.values()) {
        if (group.userData.hdLayer) {
          group.userData.hdLayer.visible = sceneStyle === "hd";
        }
      }
      treeStreamGroup.visible = sceneStyle === "hd";
      livingTraffic.group.visible = false;
      if (!userMoved) {
        player.pitch = sceneStyle === "satellite" ? -0.28 : -0.04;
      }
      lastActiveAt = performance.now();
      syncNearby3DSigns(lastActiveAt, true);
      void refreshLiveSatellitePatch(true);
      return sceneStyle;
    },
    toggleBuildings() {
      showBuildings = !showBuildings;
      buildingsGroup.visible = showBuildings;
      shopFasciaGroup.visible = showBuildings;
      for (const grp of loadedBlender.values()) {
        for (const m of grp.userData.meshes || []) {
          if (m.userData.isArch) m.visible = showBuildings;
        }
      }
      shadowDirty = true;
      lastActiveAt = performance.now();
      if (showBuildings) syncNearbyShopFascias(lastActiveAt, true);
      return showBuildings;
    },
    setLabelFilter(next) {
      labelFilter = next || "all";
      syncNearby3DSigns(performance.now(), true);
      onHudUpdate?.(computeHudSnapshot());
      return labelFilter;
    },
    updateSupplementalPois({
      extraPois: nextExtra,
      photoPlaces: nextPhotos,
      customLabels: nextCustom,
    } = {}) {
      if (nextPhotos !== undefined) syncLocalPhotoPlaces(nextPhotos);
      if (nextExtra !== undefined || nextPhotos !== undefined) {
        rebuildExtraPoiIndex(nextExtra, nextPhotos);
      }
      if (nextCustom !== undefined) {
        customLabelsMap = nextCustom || {};
      }
      lastActiveAt = performance.now();
      syncNearby3DSigns(lastActiveAt, true);
      onHudUpdate?.(computeHudSnapshot());
    },
    navigateTo(targetPoi, { autoAlign = true, startAutoWalk = false } = {}) {
      if (!targetPoi) return null;
      const targetXZ =
        Number.isFinite(targetPoi.x) && Number.isFinite(targetPoi.z)
          ? { x: targetPoi.x, z: targetPoi.z }
          : Number.isFinite(targetPoi.lat) && Number.isFinite(targetPoi.lon)
            ? project.toLocal(targetPoi)
            : null;
      if (!targetXZ) return null;
      const [tx, tz] = clampPlay(targetXZ.x, targetXZ.z);
      pendingNavTargetXZ =
        loadedStreetRawData.size === 0 || loadingStreet.size > 0 ? { x: tx, z: tz } : null;
      const planned = planLocalStreetRoute(
        [...loadedStreetRawData.values()],
        { x: player.x, z: player.z },
        { x: tx, z: tz },
        project,
      );
      rebuildRouteVisuals(planned.localPoints, planned.steps, targetPoi.name || "目的地");
      cachedMinimap = null;
      player.walkTarget = null;
      walkReticle.group.visible = false;
      if (autoAlign) {
        player.elevated = false;
        if (player.viewMode === "elevated" || player.viewMode === "route_overview") {
          player.viewMode = "walk";
        }
        const lookYaw = computeLookAheadRouteYaw();
        if (lookYaw !== null) player.yaw = lookYaw;
      }
      autoWalk = Boolean(startAutoWalk) && localRoute.length >= 2;
      lastActiveAt = performance.now();
      onHudUpdate?.(computeHudSnapshot());
      return { ...planned, targetName: targetPoi.name || "目的地" };
    },
    setRoute(routeObj, targetName = "目的地", { snapToStart = false } = {}) {
      if (!routeObj?.coords || routeObj.coords.length < 2) {
        rebuildRouteVisuals([], [], "");
        cachedMinimap = null;
        onHudUpdate?.(computeHudSnapshot());
        return false;
      }
      const pts = routeObj.coords.map((p) => project.toLocal(p));
      rebuildRouteVisuals(pts, routeObj.steps || [], targetName);
      cachedMinimap = null;
      if (snapToStart && localRoute.length >= 2) {
        [player.x, player.z] = clampPlay(localRoute[0].x, localRoute[0].z);
        player.yaw = Math.atan2(
          localRoute[1].x - localRoute[0].x,
          -(localRoute[1].z - localRoute[0].z),
        );
      }
      lastActiveAt = performance.now();
      onHudUpdate?.(computeHudSnapshot());
      return true;
    },
    clearRoute() {
      pendingNavTargetXZ = null;
      rebuildRouteVisuals([], [], "");
      if (player.viewMode === "route_overview") {
        player.viewMode = "walk";
        player.pitch = sceneStyle === "satellite" ? -0.28 : -0.04;
      }
      cachedMinimap = null;
      lastActiveAt = performance.now();
      onHudUpdate?.(computeHudSnapshot());
    },
    alignToRoute() {
      const lookYaw = computeLookAheadRouteYaw();
      if (lookYaw === null) return false;
      player.yaw = lookYaw;
      player.elevated = false;
      if (player.viewMode === "elevated" || player.viewMode === "route_overview") {
        player.viewMode = "walk";
        player.pitch = sceneStyle === "satellite" ? -0.28 : -0.04;
      }
      userMoved = true;
      lastActiveAt = performance.now();
      onHudUpdate?.(computeHudSnapshot());
      return true;
    },
    getActiveRouteOverview() {
      return {
        active: player.viewMode === "route_overview",
        hasRoute: localRoute.length >= 2,
        routeTargetName,
        totalDistanceM: Math.round(totalRouteLen),
      };
    },
    toggleRouteOverview() {
      if (player.viewMode === "route_overview") {
        player.viewMode = "walk";
        player.elevated = false;
        player.pitch = sceneStyle === "satellite" ? -0.28 : -0.04;
      } else {
        player.viewMode = "route_overview";
        player.elevated = false;
        const lookYaw = computeLookAheadRouteYaw();
        if (lookYaw !== null) player.yaw = lookYaw;
      }
      lastActiveAt = performance.now();
      onHudUpdate?.(computeHudSnapshot());
      return player.viewMode === "route_overview";
    },
    syncLiveLocation(geo, headingDeg = null) {
      if (!geo || !Number.isFinite(geo.lat) || !Number.isFinite(geo.lon)) {
        return { offRouteRerouted: false, distM: 0, inBounds: false };
      }
      const loc = project.toLocal(geo);
      const distFromCenter = Math.hypot(loc.x - playCenter.x, loc.z - playCenter.z);
      const inBounds = distFromCenter <= playRadius;
      const [tx, tz] = clampPlay(loc.x, loc.z);
      const distM = Math.round(Math.hypot(tx - player.x, tz - player.z));

      if (distM > 120) {
        player.x = tx;
        player.z = tz;
      } else {
        player.x += (tx - player.x) * 0.45;
        player.z += (tz - player.z) * 0.45;
      }
      autoWalk = false;
      player.walkTarget = null;
      walkReticle.group.visible = false;
      userMoved = true;

      if (Number.isFinite(headingDeg) && headingDeg >= 0) {
        let diff = headingDeg * RAD - player.yaw;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        player.yaw += diff * 0.4;
      }

      const now = performance.now();
      lastActiveAt = now;
      ensureNearbyChunks();
      rebuildNearbyTrees(distM > 60);
      syncNearby3DSigns(now, distM > 60);

      let offRouteRerouted = false;
      if (localRoute.length >= 2) {
        let bestD2 = Infinity;
        for (let i = 1; i < localRoute.length; i++) {
          const ax = localRoute[i - 1].x;
          const az = localRoute[i - 1].z;
          const bx = localRoute[i].x;
          const bz = localRoute[i].z;
          const vx = bx - ax;
          const vz = bz - az;
          const len2 = vx * vx + vz * vz || 1;
          const t = Math.max(0, Math.min(1, ((player.x - ax) * vx + (player.z - az) * vz) / len2));
          const d2 = (player.x - (ax + vx * t)) ** 2 + (player.z - (az + vz * t)) ** 2;
          if (d2 < bestD2) bestD2 = d2;
        }
        const offRouteM = Math.sqrt(bestD2);
        if (offRouteM > 38 && now - lastAutoRerouteAt >= 8000) {
          lastAutoRerouteAt = now;
          const endPt = pendingNavTargetXZ || localRoute.at(-1);
          if (endPt) {
            const planned = planLocalStreetRoute(
              [...loadedStreetRawData.values()],
              { x: player.x, z: player.z },
              { x: endPt.x, z: endPt.z },
              project,
            );
            rebuildRouteVisuals(planned.localPoints, planned.steps, routeTargetName);
            cachedMinimap = null;
            offRouteRerouted = true;
          }
        }
      }

      onHudUpdate?.(computeHudSnapshot());
      return { offRouteRerouted, distM, inBounds };
    },
    getQuickSeniorDestinations,
    toggleStereo() {
      player.stereo = !player.stereo;
      lastActiveAt = performance.now();
      return player.stereo;
    },
    toggleAutoWalk() {
      if (localRoute.length < 2) return false;
      if (routeProgress >= totalRouteLen - 1) routeProgress = 0;
      autoWalk = !autoWalk;
      if (autoWalk) {
        player.walkTarget = null;
        walkReticle.group.visible = false;
      }
      lastActiveAt = performance.now();
      return autoWalk;
    },
    setSpeed(mult) {
      player.speed = (sceneStyle === "satellite" ? 5.8 : 4.2) * mult;
    },
    setLighting(key) {
      const applied = applyLightingPreset(sharedUniforms, key);
      currentLighting = applied.id;
      scene.background = applied.fogColor.clone();
      const night = applied.nightMix || 0;
      hemiLight.intensity = 0.92 * (1 - night * 0.52);
      sunLight.intensity = 2.05 * (1 - night * 0.64);
      sunLight.color.copy(applied.sunColor);
      for (const fm of activeShopFasciaPool.values()) {
        for (const m of fm.userData?.ownMats || []) {
          if ("emissiveIntensity" in m) m.emissiveIntensity = 0.16 + night * 0.62;
        }
      }
      bakeSkyEnvironment(night);
      shadowDirty = true;
      lastActiveAt = performance.now();
      return currentLighting;
    },
    setViewPose({ x, z, yaw, pitch, viewMode } = {}) {
      if (Number.isFinite(x) && Number.isFinite(z)) {
        [player.x, player.z] = clampPlay(x, z);
      }
      if (Number.isFinite(yaw)) player.yaw = yaw;
      if (Number.isFinite(pitch)) player.pitch = T.MathUtils.clamp(pitch, -1.0, 0.52);
      if (viewMode === "cruise" || viewMode === "elevated" || viewMode === "walk") {
        player.viewMode = viewMode;
        player.elevated = viewMode === "elevated";
        player.eyeHeight = targetEyeHeight();
      }
      autoWalk = false;
      player.walkTarget = null;
      walkReticle.group.visible = false;
      userMoved = true;
      shadowDirty = true;
      lastActiveAt = performance.now();
      ensureNearbyChunks();
      rebuildNearbyTrees(true);
      syncNearby3DSigns(lastActiveAt, true);
      void refreshLiveSatellitePatch(true);
      onHudUpdate?.(computeHudSnapshot());
    },
    lookupBuildingPlan,
    lighting: () => currentLighting,
    teleportTo(geo) {
      const loc = project.toLocal(geo);
      [player.x, player.z] = clampPlay(loc.x, loc.z);
      autoWalk = false;
      player.walkTarget = null;
      walkReticle.group.visible = false;
      userMoved = true;
      shadowDirty = true;
      lastActiveAt = performance.now();
      ensureNearbyChunks();
      rebuildNearbyTrees(true);
      syncNearby3DSigns(lastActiveAt, true);
      void refreshLiveSatellitePatch(true);
    },
    teleportLocal(x, z) {
      [player.x, player.z] = clampPlay(x, z);
      autoWalk = false;
      player.walkTarget = null;
      walkReticle.group.visible = false;
      userMoved = true;
      shadowDirty = true;
      lastActiveAt = performance.now();
      ensureNearbyChunks();
      rebuildNearbyTrees(true);
      syncNearby3DSigns(lastActiveAt, true);
      void refreshLiveSatellitePatch(true);
    },
    teleportToEastGate() {
      if (!hasBlender5km) return false;
      [player.x, player.z] = clampPlay(319.8, 12.8);
      player.yaw = -0.48;
      player.pitch = -0.04;
      player.elevated = false;
      player.viewMode = "walk";
      autoWalk = false;
      player.walkTarget = null;
      walkReticle.group.visible = false;
      userMoved = true;
      shadowDirty = true;
      lastActiveAt = performance.now();
      ensureNearbyChunks();
      rebuildNearbyTrees(true);
      syncNearby3DSigns(lastActiveAt, true);
      void refreshLiveSatellitePatch(true);
      onHudUpdate?.(computeHudSnapshot());
      return true;
    },
    getMinimapData,
    getLoadedPois() {
      const out = [];
      for (const arr of allLoadedPois.values()) {
        for (const p of arr) {
          if (Number.isFinite(p.lat) && Number.isFinite(p.lon)) out.push(p);
          else out.push({ ...p, ...project.toGeo(p.x, p.z) });
        }
      }
      return out;
    },
    hasRoute: () => localRoute.length >= 2,
    getSnapshot: computeHudSnapshot,
    dispose() {
      dead = true;
      cancelAnimationFrame(rafId);
      for (const m of loadedBld.values()) m.geometry.dispose();
      for (const root of loadedBlender.values()) {
        blenderGroup.remove(root);
        disposeBlenderChunk(root);
      }
      loadedBlender.clear();
      for (const g of loadedStreet.values()) {
        for (const d of g.userData.disposables || []) d.dispose?.();
      }
      for (const sm of activeSignPool.values()) {
        nearbySignsGroup.remove(sm);
        disposeSignGroup(sm);
      }
      activeSignPool.clear();
      for (const fm of activeShopFasciaPool.values()) {
        shopFasciaGroup.remove(fm);
        disposeSpatialSignMesh(fm);
      }
      activeShopFasciaPool.clear();
      if (routeVisuals) {
        routeGroup.remove(routeVisuals.group);
        routeVisuals.dispose();
        routeVisuals = null;
      }
      playerGuideArrow.dispose();
      shadowRT.dispose();
      shadowDepthMat.dispose();
      livingTraffic.dispose();
      walkReticle.dispose();
      terrainPlane.dispose();
      terrainMat.dispose();
      buildingMat.dispose();
      arterialMat.dispose();
      localRoadMat.dispose();
      serviceRoadMat.dispose();
      footwayMat.dispose();
      waterMat.dispose();
      trunkGeo.dispose();
      treeCanopy.geo.dispose();
      treeCanopy.map.dispose();
      treeCanopy.mat.dispose();
      treeCanopy.depthMat.dispose();
      shrubAssets.bushGeo.dispose();
      shrubAssets.ballGeo.dispose();
      shrubAssets.mat.dispose();
      shrubAssets.map.dispose();
      treeShadow.geo.dispose();
      treeShadow.mat.dispose();
      treeShadow.tex.dispose();
      lampGeo.dispose();
      lampMat.dispose();
      trunkMat.dispose();
      signalAssets.bodyGeo.dispose();
      signalAssets.redGeo.dispose();
      signalAssets.greenGeo.dispose();
      signalAssets.bodyMat.dispose();
      signalAssets.redMat.dispose();
      signalAssets.greenMat.dispose();
      skyDome.geometry.dispose();
      skyDome.material.dispose();
      envSkyDome.geometry.dispose();
      envSkyDome.material.dispose();
      envRenderTarget?.dispose();
      pmremGenerator.dispose();
      satTex.dispose();
      if (coreBitmap) coreTex.dispose();
      livePatchAbort?.abort();
      midPatchAbort?.abort();
      livePatchTex?.dispose();
      midPatchTex?.dispose();
      satBitmap.close();
      coreBitmap?.close();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    },
  };
}
