// High-precision 10 km offline 3D streetscape world engine for VR first-person senior navigation.
// Streams 6x6 spatial chunks (LoD2 buildings + classified asphalt/brick roads + lane markings +
// zebra crossings + 3D traffic lights + Chinese blue street-name signs + animated water + street trees).

import * as T from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { gunzipBuffer } from "../map/meshDecoder.js";
import { decodeBuildingAsync } from "../map/workerPool.js";
import {
  applyLightingPreset,
  createAtmosphereUniforms,
  createRealisticBuildingMaterial,
  createRealisticTerrainMaterial,
  createSkyDome,
} from "../map/realisticShaders.js";
import { fetchPackResource, loadPackManifest } from "../offline/packManager.js";
import { loadTileBitmap } from "../map/tileCache.js";
import { resolveTileUrls } from "../map/runtimeConfig.js";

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

function createRoadShaderMaterial(isPath, hasDoubleYellow) {
  return new T.ShaderMaterial({
    side: T.DoubleSide,
    vertexShader: `
      varying vec2 vUv;
      varying vec3 vWorld;
      void main() {
        vUv = uv;
        vWorld = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      varying vec2 vUv;
      varying vec3 vWorld;
      float hash(vec2 p) {
        vec3 h = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
        h += dot(h, h.yzx + 33.33);
        return fract((h.x + h.y) * h.z);
      }
      void main() {
        float u = vUv.x; // 0..1 across width
        float distM = vUv.y; // meters along road
        ${
          isPath
            ? `
          // Warm pedestrian sidewalk paving tiles
          float gx = smoothstep(0.06, 0.0, abs(fract(vWorld.x * 1.6) - 0.5) * 2.0);
          float gz = smoothstep(0.06, 0.0, abs(fract(vWorld.z * 1.6) - 0.5) * 2.0);
          float grain = (hash(floor(vWorld.xz * 7.0)) - 0.5) * 0.08;
          vec3 base = vec3(0.66, 0.62, 0.54) + grain;
          base = mix(base, vec3(0.45, 0.43, 0.38), max(gx, gz) * 0.42);
          gl_FragColor = vec4(base, 1.0);
        `
            : `
          // Realistic dark asphalt with subtle mineral grain + curb edge + Chinese yellow/white lane markings
          float grain = (hash(floor(vWorld.xz * 9.0)) - 0.5) * 0.055;
          vec3 col = vec3(0.21, 0.225, 0.24) + grain;
          // Subtle tire wear tracks
          float wear = exp(-pow((abs(u - 0.5) - 0.23) * 9.0, 2.0)) * 0.035;
          col -= wear;
          // Raised light concrete curb shoulder on outer 6%
          float curb = 1.0 - smoothstep(0.04, 0.075, min(u, 1.0 - u));
          col = mix(col, vec3(0.68, 0.67, 0.63), curb);
          // White shoulder edge stripe
          float edgeLine = smoothstep(0.018, 0.006, abs(min(u, 1.0 - u) - 0.095));
          col = mix(col, vec3(0.88, 0.89, 0.86), edgeLine * 0.82);
          ${
            hasDoubleYellow
              ? `
            // Double yellow center divider on arterials + dashed white lane dividers
            float y1 = smoothstep(0.012, 0.004, abs(u - 0.486));
            float y2 = smoothstep(0.012, 0.004, abs(u - 0.514));
            col = mix(col, vec3(0.92, 0.72, 0.16), max(y1, y2) * 0.92);
            float dash = step(0.42, fract(distM / 11.0));
            float l1 = smoothstep(0.012, 0.004, abs(u - 0.27)) * dash;
            float l2 = smoothstep(0.012, 0.004, abs(u - 0.73)) * dash;
            col = mix(col, vec3(0.88, 0.89, 0.87), max(l1, l2) * 0.78);
          `
              : `
            // Dashed center line on neighborhood streets
            float dash = step(0.45, fract(distM / 9.0));
            float center = smoothstep(0.015, 0.005, abs(u - 0.5)) * dash;
            col = mix(col, vec3(0.86, 0.86, 0.82), center * 0.72);
          `
          }
          gl_FragColor = vec4(col, 1.0);
        `
        }
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
}

function createWaterShaderMaterial(atmosphere) {
  return new T.ShaderMaterial({
    uniforms: {
      time: { value: 0 },
      sunDir: atmosphere.sunDir,
      sunColor: atmosphere.sunColor,
      skyHorizon: atmosphere.skyHorizon,
      skyZenith: atmosphere.skyZenith,
    },
    side: T.DoubleSide,
    vertexShader: `
      varying vec3 vWorld;
      void main() {
        vWorld = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float time;
      uniform vec3 sunDir;
      uniform vec3 sunColor;
      uniform vec3 skyHorizon;
      uniform vec3 skyZenith;
      varying vec3 vWorld;
      void main() {
        vec2 p = vWorld.xz * 0.18;
        float w1 = sin(p.x * 1.9 + time * 1.1) * cos(p.y * 1.5 - time * 0.8);
        float w2 = sin((p.x + p.y) * 3.1 - time * 1.4) * 0.5;
        vec3 N = normalize(vec3((w1 + w2) * 0.045, 1.0, (w1 - w2) * 0.045));
        vec3 V = normalize(cameraPosition - vWorld);
        vec3 L = normalize(sunDir);
        float fresnel = pow(1.0 - max(dot(V, N), 0.0), 3.2);
        vec3 deep = vec3(0.11, 0.24, 0.25);
        vec3 sky = mix(skyHorizon, skyZenith, 0.35);
        vec3 H = normalize(L + V);
        float spec = pow(max(dot(N, H), 0.0), 96.0) * 0.75;
        vec3 col = mix(deep, sky * 0.82, clamp(fresnel * 0.75 + 0.15, 0.0, 0.88)) + sunColor * spec;
        gl_FragColor = vec4(col, 0.96);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
  });
}

function buildRoadRibbonGeometry(roads, ground, elevation) {
  const positions = [];
  const uvs = [];
  const indices = [];
  for (const rd of roads) {
    const way = rd.p;
    if (!way || way.length < 2) continue;
    const width = rd.w || 6;
    const pts = [way[0]];
    for (let i = 1; i < way.length; i++) {
      const [ax, az] = way[i - 1];
      const [bx, bz] = way[i];
      const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 14));
      for (let j = 1; j <= steps; j++) {
        pts.push([ax + ((bx - ax) * j) / steps, az + ((bz - az) * j) / steps]);
      }
    }
    let accDist = 0;
    for (let i = 0; i < pts.length; i++) {
      if (i > 0) {
        accDist += Math.hypot(
          pts[i][0] - pts[i - 1][0],
          pts[i][1] - pts[i - 1][1],
        );
      }
      const before = pts[Math.max(0, i - 1)];
      const after = pts[Math.min(i + 1, pts.length - 1)];
      const dx = after[0] - before[0];
      const dz = after[1] - before[1];
      const len = Math.hypot(dx, dz) || 1;
      const baseIndex = positions.length / 3;
      const lx = pts[i][0] + (0.5 * width * dz) / len;
      const lz = pts[i][1] - (0.5 * width * dx) / len;
      const rx = pts[i][0] - (0.5 * width * dz) / len;
      const rz = pts[i][1] + (0.5 * width * dx) / len;
      positions.push(lx, ground(lx, lz) + elevation, lz);
      positions.push(rx, ground(rx, rz) + elevation, rz);
      uvs.push(0, accDist, 1, accDist);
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
    const waterY = avgH / Math.max(1, pos.count) + 0.16;
    for (let i = 0; i < pos.count; i++) pos.setY(i, waterY);
    parts.push(g);
  }
  if (!parts.length) return null;
  const merged = mergeGeometries(parts, false);
  parts.forEach((p) => p.dispose());
  return merged;
}

function buildCrownGeometry() {
  const lobes = [
    [0, 4.4, 0, 1.85, 2.1],
    [0.95, 3.7, 0.4, 1.45, 1.5],
    [-0.9, 3.9, 0.55, 1.4, 1.6],
    [-0.3, 3.8, -0.95, 1.45, 1.55],
    [0.55, 5.0, -0.35, 1.25, 1.5],
  ];
  const parts = lobes.map(([x, y, z, r, h], k) => {
    const geo = new T.IcosahedronGeometry(1, 1);
    const pos = geo.attributes.position;
    const colors = [];
    for (let i = 0; i < pos.count; i++) {
      const a = pos.getX(i),
        b = pos.getY(i),
        c = pos.getZ(i);
      const wave = 0.08 * Math.sin(7 * a + 3 * c + k);
      pos.setXYZ(i, x + a * r * (1 + wave), y + b * h * (1 + wave), z + c * r * (1 + wave));
      const shade = 0.78 + b * 0.22;
      colors.push(shade * 0.42, shade * 0.62, shade * 0.34);
    }
    geo.setAttribute("color", new T.Float32BufferAttribute(colors, 3));
    return geo;
  });
  const merged = mergeGeometries(parts, false);
  parts.forEach((p) => p.dispose());
  merged.computeVertexNormals();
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

function createTrafficSignalTemplate() {
  const poleMat = new T.MeshStandardMaterial({ color: 0x3b4248, roughness: 0.5, metalness: 0.4 });
  const boxMat = new T.MeshStandardMaterial({ color: 0x1e2226, roughness: 0.6 });
  const redMat = new T.MeshBasicMaterial({ color: 0xff3b30 });
  const greenMat = new T.MeshBasicMaterial({ color: 0x2fd158 });

  const g = new T.Group();
  const post = new T.Mesh(new T.CylinderGeometry(0.11, 0.14, 5.4, 8), poleMat);
  post.position.y = 2.7;
  const arm = new T.Mesh(new T.CylinderGeometry(0.08, 0.09, 3.0, 6), poleMat);
  arm.rotation.z = Math.PI / 2;
  arm.position.set(1.4, 5.1, 0);
  const housing = new T.Mesh(new T.BoxGeometry(0.42, 1.05, 0.34), boxMat);
  housing.position.set(2.3, 4.9, 0);
  const redLens = new T.Mesh(new T.SphereGeometry(0.13, 10, 10), redMat);
  redLens.position.set(2.3, 5.2, 0.16);
  const greenLens = new T.Mesh(new T.SphereGeometry(0.13, 10, 10), greenMat);
  greenLens.position.set(2.3, 4.62, 0.16);
  g.add(post, arm, housing, redLens, greenLens);
  return { group: g, redMat, greenMat };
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
        positions.push(px, ground(px, pz) + 0.29, pz);
      }
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }
  if (!positions.length) return null;
  const geo = new T.BufferGeometry();
  geo.setAttribute("position", new T.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeBoundingSphere();
  return new T.Mesh(
    geo,
    new T.MeshBasicMaterial({ color: 0xf4f5f0, side: T.DoubleSide }),
  );
}

export async function createImmersiveWorld({
  container,
  packId,
  initialGeo,
  routeCoords,
  lighting = "day",
  sceneStyle: initialSceneStyle = "satellite",
  signal,
  onHudUpdate,
}) {
  const pack = await loadPackManifest(packId, signal);
  const project = packProjection(pack);
  const basePath = `/models/immersive/${packId}/`;

  // Load terrain + 10km aerial + 3.6km high-res core orthophoto concurrently (offline-first!)
  const [demBuf, satBlob, coreBlob] = await Promise.all([
    fetchPackResource(`${basePath}terrain.i16.gz`, signal)
      .then((r) => r.arrayBuffer())
      .then((buf) => gunzipBuffer(buf)),
    fetchPackResource(`${basePath}satellite_10km.webp`, signal).then((r) => r.blob()),
    fetchPackResource(`${basePath}core_hires.webp`, signal)
      .then((r) => r.blob())
      .catch(() => null),
  ]);
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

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

  const heights = new Int16Array(demBuf);
  const n = pack.gridSize;
  const half = pack.halfWidth;
  function ground(x, z) {
    const c = T.MathUtils.clamp(((x + half) / (2 * half)) * (n - 1), 0, n - 1.001);
    const r = T.MathUtils.clamp(((z + half) / (2 * half)) * (n - 1), 0, n - 1.001);
    const j = Math.floor(r),
      i = Math.floor(c),
      k = j * n + i,
      u = c - i,
      v = r - j;
    return (
      0.1 *
      ((heights[k] * (1 - u) + heights[k + 1] * u) * (1 - v) +
        (heights[k + n] * (1 - u) + heights[k + n + 1] * u) * v)
    );
  }

  const renderer = new T.WebGLRenderer({
    antialias: true,
    alpha: false,
    powerPreference: "high-performance",
  });
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;
  container.append(renderer.domElement);

  const scene = new T.Scene();
  const atmosphere = createAtmosphereUniforms(lighting);
  scene.background = atmosphere.fogColor.value.clone();
  const skyDome = createSkyDome(atmosphere, 42000);
  scene.add(skyDome);

  // Subtle sunlight + sky fill for 3D trees, traffic signals, street signs & route chevrons
  const hemiLight = new T.HemisphereLight(0xeef6ff, 0x8f8876, 1.35);
  const sunLight = new T.DirectionalLight(0xfff5e2, 1.65);
  sunLight.position.set(-140, 210, 95);
  scene.add(hemiLight, sunLight);

  const satTex = new T.Texture(satBitmap);
  satTex.colorSpace = T.SRGBColorSpace;
  satTex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  satTex.needsUpdate = true;

  const coreTex = coreBitmap ? new T.Texture(coreBitmap) : satTex;
  if (coreBitmap) {
    coreTex.colorSpace = T.SRGBColorSpace;
    coreTex.anisotropy = satTex.anisotropy;
    coreTex.needsUpdate = true;
  }
  const coreHalf = pack.coreImagery?.halfWidth || 1800;

  const coreRectVec = coreBitmap
    ? new T.Vector4(-coreHalf, -coreHalf, coreHalf * 2, coreHalf * 2)
    : new T.Vector4(0, 0, -1, -1);

  const sharedUniforms = {
    ...atmosphere,
    baseMap: { value: satTex },
    prevDetailMap: { value: coreTex },
    prevDetailRect: { value: coreRectVec.clone() },
    detailMap: { value: coreTex },
    detailRect: { value: coreRectVec.clone() },
    halfWidth: { value: half },
  };

  // Live streaming z18 (~0.5 m/px) ultra-sharp satellite orthophoto refinement around player!
  let livePatchTex = null;
  let livePatchKey = "";
  let livePatchAbort = null;
  let liveSatelliteReady = false;
  const useArchiveImagery = pack.anchorId === "ruiheyuan";

  async function refreshLiveSatellitePatch(force = false) {
    if (dead || signal?.aborted || navigator.onLine === false) return;
    const geo = project.toGeo(player.x, player.z);
    const z = 19; // ~0.26 m/px ultra-HD satellite photography (4x sharper than z18)
    const gridN = 2 ** z;
    const cx = Math.floor(((geo.lon + 180) / 360) * gridN);
    const cy = Math.floor(
      ((1 - Math.log(Math.tan(geo.lat * RAD) + 1 / Math.cos(geo.lat * RAD)) / Math.PI) / 2) *
        gridN,
    );
    // Re-center 7x7 (~460m x 460m) z19 patch whenever player moves by 2 tiles (~130m)
    const bucketKey = `${z}:${Math.floor(cx / 2)}:${Math.floor(cy / 2)}`;
    if (!force && bucketKey === livePatchKey) return;
    livePatchKey = bucketKey;

    livePatchAbort?.abort();
    const patchCtl = new AbortController();
    livePatchAbort = patchCtl;
    const linkedAbort = () => patchCtl.abort();
    signal?.addEventListener("abort", linkedAbort, { once: true });

    const radiusTiles = 3; // 7x7 tiles = 1792x1792 px (~460m x 460m at 0.26 m/px)
    const span = radiusTiles * 2 + 1;
    const tx0 = cx - radiusTiles;
    const ty0 = cy - radiusTiles;
    const canvas = document.createElement("canvas");
    canvas.width = span * 256;
    canvas.height = span * 256;
    const ctx = canvas.getContext("2d");
    // Transparent canvas so any tile that fails leaves the crisp offline core_hires.webp visible underneath!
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
          dist: Math.hypot(dx - radiusTiles, dy - radiusTiles),
          urls,
        });
      }
    }
    // Load closest tiles around the player first for immediate high-res visual sharpness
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
        patchTexture.flipY = false; // row 0 (North) maps directly to q.y = 0.0
        patchTexture.colorSpace = T.SRGBColorSpace;
        patchTexture.anisotropy = satTex.anisotropy;
        const oldTex = livePatchTex;
        livePatchTex = patchTexture;
        sharedUniforms.detailMap.value = patchTexture;
        sharedUniforms.detailRect.value.set(nw.x, nw.z, se.x - nw.x, se.z - nw.z);
        if (oldTex) oldTex.dispose();
      }
      patchTexture.needsUpdate = true;
      uploaded = okTiles;
      liveSatelliteReady = true;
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
          if (!uploaded) publishProgressive();
          else if (!flushTimer) flushTimer = setTimeout(publishProgressive, 120);
        } catch {
          /* offline or single tile unavailable: transparent pixel falls back to core_hires.webp */
        }
      }
    }

    await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
    clearTimeout(flushTimer);
    signal?.removeEventListener("abort", linkedAbort);
    publishProgressive();
  }

  const terrainPlane = new T.PlaneGeometry(2 * half, 2 * half, n - 1, n - 1);
  terrainPlane.rotateX(-Math.PI / 2);
  const tPos = terrainPlane.attributes.position;
  for (let i = 0; i < tPos.count; i++) tPos.setY(i, heights[i] * 0.1);
  terrainPlane.computeVertexNormals();
  const terrainMat = createRealisticTerrainMaterial(sharedUniforms);
  const buildingMat = createRealisticBuildingMaterial(sharedUniforms);
  const surface = new T.Mesh(terrainPlane, terrainMat);
  scene.add(surface);

  const buildingsGroup = new T.Group();
  const streetsGroup = new T.Group();
  const routeGroup = new T.Group();
  scene.add(buildingsGroup, streetsGroup, routeGroup);

  // Shared materials for streetscape chunks
  const arterialMat = createRoadShaderMaterial(false, true);
  const localRoadMat = createRoadShaderMaterial(false, false);
  const footwayMat = createRoadShaderMaterial(true, false);
  const waterMat = createWaterShaderMaterial(atmosphere);
  const trunkGeo = new T.CylinderGeometry(0.14, 0.24, 3.2, 6).translate(0, 1.6, 0);
  const crownGeo = buildCrownGeometry();
  const trunkMat = new T.MeshStandardMaterial({ color: 0x6b5a46, roughness: 0.95 });
  const crownMat = new T.MeshStandardMaterial({
    vertexColors: true,
    color: 0xffffff,
    roughness: 0.92,
  });
  const signalProto = createTrafficSignalTemplate();

  // Route AR-like glowing walkway guide ribbon + directional floor chevrons
  let localRoute = [];
  if (Array.isArray(routeCoords) && routeCoords.length >= 2) {
    localRoute = routeCoords.map((p) => project.toLocal(p));
    const ribbonGeo = buildRoadRibbonGeometry(
      [{ p: localRoute.map((v) => [v.x, v.z]), w: 2.2 }],
      ground,
      0.38,
    );
    if (ribbonGeo) {
      routeGroup.add(
        new T.Mesh(
          ribbonGeo,
          new T.MeshBasicMaterial({
            color: 0x1fb36b,
            transparent: true,
            opacity: 0.72,
            side: T.DoubleSide,
          }),
        ),
      );
    }
    // Floating directional beacons every 35 m along route
    const beaconGeo = new T.ConeGeometry(0.65, 1.4, 4);
    beaconGeo.rotateX(Math.PI / 2);
    const beaconMat = new T.MeshBasicMaterial({ color: 0xfff08a });
    let acc = 0;
    for (let i = 1; i < localRoute.length; i++) {
      const a = localRoute[i - 1],
        b = localRoute[i];
      const seg = Math.hypot(b.x - a.x, b.z - a.z);
      let d = 24 - acc;
      while (d < seg) {
        const t = d / seg;
        const bx = a.x + (b.x - a.x) * t;
        const bz = a.z + (b.z - a.z) * t;
        const m = new T.Mesh(beaconGeo, beaconMat);
        m.position.set(bx, ground(bx, bz) + 1.05, bz);
        m.rotation.y = Math.atan2(b.x - a.x, b.z - a.z);
        routeGroup.add(m);
        d += 35;
      }
      acc = (acc + seg) % 35;
    }
  }

  // Player / Camera state
  // In "satellite" reality mode, a gentle 7.5m low-altitude street perspective keeps real orthophotos razor-sharp
  // while preserving authentic human street scale; "model" mode uses 1.65m eye height.
  let sceneStyle = initialSceneStyle === "model" ? "model" : "satellite";
  let showBuildings = true;
  const startLocal = initialGeo ? project.toLocal(initialGeo) : { x: 0, z: 0 };
  const player = {
    x: T.MathUtils.clamp(startLocal.x, -half + 200, half - 200),
    z: T.MathUtils.clamp(startLocal.z, -half + 200, half - 200),
    yaw: 0, // radians: 0 = facing North (-Z), +PI/2 = East (+X)
    pitch: sceneStyle === "satellite" ? -0.28 : -0.04,
    eyeHeight: sceneStyle === "satellite" ? 11.5 : 1.65,
    elevated: false,
    stereo: false,
    moveForward: 0,
    turnRate: 0,
    speed: sceneStyle === "satellite" ? 5.8 : 3.4,
  };
  if (localRoute.length >= 2) {
    player.x = localRoute[0].x;
    player.z = localRoute[0].z;
    player.yaw = Math.atan2(
      localRoute[1].x - localRoute[0].x,
      -(localRoute[1].z - localRoute[0].z),
    );
  }

  const camera = new T.PerspectiveCamera(68, 1, 0.25, 18000);
  const cameraL = new T.PerspectiveCamera(68, 1, 0.25, 18000);
  const cameraR = new T.PerspectiveCamera(68, 1, 0.25, 18000);

  // Spatial chunk caches (key = "gx-gz")
  const loadedBld = new Map();
  const loadingBld = new Set();
  const loadedStreet = new Map();
  const loadingStreet = new Set();
  const bldLookup = new Map(pack.buildingChunks.map((c) => [`${c.gx}-${c.gz}`, c]));
  const stLookup = new Map(pack.streetChunks.map((c) => [`${c.gx}-${c.gz}`, c]));
  const allLoadedPois = new Map();
  const allLoadedSigns = new Map();
  const allLoadedRoads = new Map();

  let dead = false;
  let currentLighting = lighting;
  let lastCellKey = "";
  let snappedToStreet = localRoute.length >= 2;
  let userMoved = false;

  function maybeSnapToNearestRoad(roads) {
    if (snappedToStreet || userMoved || !Array.isArray(roads) || !roads.length) return;
    let bestD2 = 260 * 260;
    let bestPt = null;
    let bestYaw = player.yaw;
    for (const rd of roads) {
      if (rd.c > 2 || !rd.p || rd.p.length < 2) continue;
      for (let i = 0; i < rd.p.length - 1; i++) {
        const [ax, az] = rd.p[i];
        const [bx, bz] = rd.p[i + 1];
        const mx = (ax + bx) * 0.5;
        const mz = (az + bz) * 0.5;
        const d2 = (mx - player.x) ** 2 + (mz - player.z) ** 2;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestPt = [mx, mz];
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
      geo.setIndex(new T.BufferAttribute(decoded.indices, 1));
      geo.computeBoundingSphere();
      const mesh = new T.Mesh(geo, buildingMat);
      buildingsGroup.add(mesh);
      loadedBld.set(key, mesh);
    } catch {
      /* ignore missing chunk */
    } finally {
      loadingBld.delete(key);
    }
  }

  function buildStreetTileGroup(data) {
    const g = new T.Group();
    const modelLayer = new T.Group();
    modelLayer.visible = sceneStyle === "model";
    g.add(modelLayer);
    const disposables = [];

    const arterials = (data.roads || []).filter((r) => r.c <= 1);
    const locals = (data.roads || []).filter((r) => r.c === 2 || r.c === 3);
    const paths = (data.roads || []).filter((r) => r.c >= 4);

    const gArt = buildRoadRibbonGeometry(arterials, ground, 0.24);
    if (gArt) {
      modelLayer.add(new T.Mesh(gArt, arterialMat));
      disposables.push(gArt);
    }
    const gLoc = buildRoadRibbonGeometry(locals, ground, 0.21);
    if (gLoc) {
      modelLayer.add(new T.Mesh(gLoc, localRoadMat));
      disposables.push(gLoc);
    }
    const gPath = buildRoadRibbonGeometry(paths, ground, 0.27);
    if (gPath) {
      modelLayer.add(new T.Mesh(gPath, footwayMat));
      disposables.push(gPath);
    }

    const zebra = buildZebraCrossingMesh(data.crossings || [], ground);
    if (zebra) {
      modelLayer.add(zebra);
      disposables.push(zebra.geometry, zebra.material);
    }

    const waterGeo = buildWaterGeometry(data.water || [], ground);
    if (waterGeo) {
      modelLayer.add(new T.Mesh(waterGeo, waterMat));
      disposables.push(waterGeo);
    }

    // 3D Street trees (visible in procedural street-model mode; hidden in pure satellite reality so real aerial trees show cleanly)
    const trees = (data.trees || []).slice(0, 900);
    if (trees.length) {
      const trunks = new T.InstancedMesh(trunkGeo, trunkMat, trees.length);
      const crowns = new T.InstancedMesh(crownGeo, crownMat, trees.length);
      const dummy = new T.Object3D();
      const tint = new T.Color();
      for (let i = 0; i < trees.length; i++) {
        const [tx, tz] = trees[i];
        const seed = Math.abs(Math.sin(tx * 12.9898 + tz * 78.233) * 43758.5453) % 1;
        dummy.position.set(tx, ground(tx, tz) - 0.1, tz);
        dummy.rotation.y = seed * Math.PI * 2;
        const sc = 0.85 + seed * 0.55;
        dummy.scale.set(sc, sc * (0.9 + seed * 0.25), sc);
        dummy.updateMatrix();
        trunks.setMatrixAt(i, dummy.matrix);
        crowns.setMatrixAt(i, dummy.matrix);
        tint.setHSL(0.24 + seed * 0.05, 0.34 + seed * 0.12, 0.36 + seed * 0.12);
        crowns.setColorAt(i, tint);
      }
      trunks.instanceMatrix.needsUpdate = true;
      crowns.instanceMatrix.needsUpdate = true;
      if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;
      modelLayer.add(trunks, crowns);
    }

    // 3D Traffic signals (always visible as real-world intersection landmarks in both Satellite VR & Street Model VR)
    for (const [sx, sz] of (data.signals || []).slice(0, 110)) {
      const clone = signalProto.group.clone();
      clone.position.set(sx, ground(sx, sz), sz);
      g.add(clone);
    }

    // 3D Chinese blue street-name signs at major intersections (always visible for easy wayfinding)
    const signMeshes = [];
    for (const sg of (data.signs || []).slice(0, 48)) {
      const sm = createStreetSignMesh(sg.r1, sg.r2, sg.x + 2.5, ground(sg.x, sg.z), sg.z + 2.5);
      g.add(sm);
      signMeshes.push(sm);
    }
    g.userData = { disposables, signMeshes, modelLayer };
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
      streetsGroup.add(group);
      loadedStreet.set(key, group);
      allLoadedPois.set(key, data.pois || []);
      allLoadedSigns.set(key, data.signs || []);
      allLoadedRoads.set(key, (data.roads || []).filter((r) => r.n));
      if (!snappedToStreet && key === lastCellKey) {
        maybeSnapToNearestRoad(data.roads || []);
      }
    } catch {
      /* ignore */
    } finally {
      loadingStreet.delete(key);
    }
  }

  function ensureNearbyChunks() {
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
          void loadBuildingChunk(k);
          void loadStreetChunk(k);
        }
      }
    }
    // Unload distant streetscape chunks beyond Chebyshev distance 2 to keep mobile memory lean
    for (const [k, group] of loadedStreet.entries()) {
      const [gx, gz] = k.split("-").map(Number);
      if (Math.max(Math.abs(gx - cx), Math.abs(gz - cz)) > 2) {
        streetsGroup.remove(group);
        for (const d of group.userData.disposables || []) d.dispose?.();
        for (const sm of group.userData.signMeshes || []) {
          sm.userData.tex?.dispose();
          sm.userData.board?.geometry?.dispose();
          sm.userData.board?.material?.dispose();
        }
        loadedStreet.delete(k);
        allLoadedPois.delete(k);
        allLoadedSigns.delete(k);
        allLoadedRoads.delete(k);
      }
    }
  }

  function resize() {
    const w = container.clientWidth || 360;
    const h = container.clientHeight || 480;
    renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    cameraL.aspect = w / 2 / h;
    cameraL.updateProjectionMatrix();
    cameraR.aspect = w / 2 / h;
    cameraR.updateProjectionMatrix();
  }

  // Auto-walk along planned navigation route
  let autoWalk = false;
  let routeProgress = 0;
  let routeCumulative = [0];
  for (let i = 1; i < localRoute.length; i++) {
    routeCumulative.push(
      routeCumulative[i - 1] +
        Math.hypot(
          localRoute[i].x - localRoute[i - 1].x,
          localRoute[i].z - localRoute[i - 1].z,
        ),
    );
  }
  const totalRouteLen = routeCumulative.at(-1) || 0;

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

  function computeHudSnapshot() {
    const w = container.clientWidth || 360;
    const h = container.clientHeight || 480;
    const proj = new T.Vector3();
    const visiblePois = [];
    let nearestSign = null;
    let nearestSignD = 180;

    for (const list of allLoadedSigns.values()) {
      for (const sg of list) {
        const d = Math.hypot(sg.x - player.x, sg.z - player.z);
        if (d < nearestSignD) {
          nearestSignD = d;
          nearestSign = { ...sg, distance: Math.round(d) };
        }
      }
    }

    let currentRoad = "";
    let bestRoadD = 45;
    for (const list of allLoadedRoads.values()) {
      for (const rd of list) {
        for (let i = 0; i < rd.p.length; i += 2) {
          const d = Math.hypot(rd.p[i][0] - player.x, rd.p[i][1] - player.z);
          if (d < bestRoadD) {
            bestRoadD = d;
            currentRoad = rd.n;
          }
        }
      }
    }

    for (const list of allLoadedPois.values()) {
      for (const poi of list) {
        const d = Math.hypot(poi.x - player.x, poi.z - player.z);
        if (d > 420 || d < 8) continue;
        proj.set(poi.x, ground(poi.x, poi.z) + 12, poi.z).project(camera);
        if (proj.z > 1 || proj.z < -1) continue;
        const sx = ((proj.x + 1) * w) / 2;
        const sy = ((1 - proj.y) * h) / 2;
        if (sx < 36 || sx > w - 36 || sy < 52 || sy > h - 130) continue;
        visiblePois.push({
          ...poi,
          distance: Math.round(d),
          screenX: Math.round(sx),
          screenY: Math.round(sy),
        });
      }
    }
    visiblePois.sort((a, b) => a.distance - b.distance);
    // Keep up to 5 non-overlapping floating AR/VR signs in field of view (true 2D bounding-box spacing)
    const picked = [];
    for (const item of visiblePois) {
      if (
        picked.some(
          (p) =>
            Math.abs(p.screenX - item.screenX) < 176 &&
            Math.abs(p.screenY - item.screenY) < 46,
        )
      ) {
        continue;
      }
      picked.push(item);
      if (picked.length >= 5) break;
    }

    const headingDeg = (((player.yaw * 180) / Math.PI) % 360 + 360) % 360;
    return {
      geo: project.toGeo(player.x, player.z),
      x: player.x,
      z: player.z,
      headingDeg,
      currentRoad,
      nearestSign,
      visiblePois: picked,
      autoWalk,
      routePercent: totalRouteLen > 0 ? Math.round((routeProgress / totalRouteLen) * 100) : 0,
      loadedBuildings: loadedBld.size,
      loadedStreets: loadedStreet.size,
      sceneStyle,
      showBuildings,
      liveSatelliteReady,
    };
  }

  let rafId = 0;
  let lastT = performance.now();
  let lastHudAt = 0;
  let signalTick = 0;

  function animate(now) {
    if (dead) return;
    rafId = requestAnimationFrame(animate);
    const dt = Math.min(0.08, (now - lastT) / 1000);
    lastT = now;

    // Update water ripple & realistic traffic light cycle
    waterMat.uniforms.time.value = now * 0.001;
    signalTick += dt;
    if (signalTick > 0.5) {
      signalTick = 0;
      const greenPhase = Math.floor(now / 5000) % 2 === 0;
      signalProto.greenMat.color.setHex(greenPhase ? 0x30e862 : 0x163820);
      signalProto.redMat.color.setHex(greenPhase ? 0x421412 : 0xff3b30);
    }

    // Rotate street-name signs smoothly to face player for easy reading by seniors
    for (const group of loadedStreet.values()) {
      for (const sm of group.userData.signMeshes || []) {
        sm.userData.board.rotation.y = Math.atan2(
          player.x - sm.position.x,
          player.z - sm.position.z,
        );
      }
    }

    if (autoWalk && localRoute.length >= 2) {
      routeProgress = Math.min(totalRouteLen, routeProgress + player.speed * 1.65 * dt);
      const sample = sampleRouteAt(routeProgress);
      if (sample) {
        player.x = sample.x;
        player.z = sample.z;
        // Smoothly steer yaw toward walking direction
        let diff = sample.yaw - player.yaw;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        player.yaw += diff * Math.min(1, dt * 4.5);
        if (sample.done) autoWalk = false;
      }
    } else {
      if (player.turnRate) player.yaw += player.turnRate * dt;
      if (player.moveForward) {
        const dist = player.moveForward * player.speed * dt;
        player.x = T.MathUtils.clamp(
          player.x + Math.sin(player.yaw) * dist,
          -half + 150,
          half - 150,
        );
        player.z = T.MathUtils.clamp(
          player.z - Math.cos(player.yaw) * dist,
          -half + 150,
          half - 150,
        );
      }
    }

    ensureNearbyChunks();
    void refreshLiveSatellitePatch();

    const baseHeight = sceneStyle === "satellite" ? 11.5 : 1.65;
    const targetHeight = player.elevated ? 36.0 : baseHeight;
    player.eyeHeight += (targetHeight - player.eyeHeight) * Math.min(1, dt * 6);
    const py = ground(player.x, player.z) + player.eyeHeight;
    camera.position.set(player.x, py, player.z);
    const euler = new T.Euler(
      T.MathUtils.clamp(player.pitch + (player.elevated ? -0.35 : 0), -1.05, 0.55),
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
      const sep = 0.065; // interpupillary distance (6.5cm)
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

    if (now - lastHudAt > 120) {
      lastHudAt = now;
      onHudUpdate?.(computeHudSnapshot());
    }
  }

  resize();
  ensureNearbyChunks();
  rafId = requestAnimationFrame(animate);

  return {
    pack,
    resize,
    setMove(forward) {
      if (forward !== 0) {
        autoWalk = false;
        userMoved = true;
      }
      player.moveForward = forward;
    },
    setTurn(rate) {
      if (rate !== 0) userMoved = true;
      player.turnRate = rate;
    },
    turnBy(deg) {
      userMoved = true;
      player.yaw += deg * RAD;
    },
    lookDelta(dx, dy) {
      userMoved = true;
      player.yaw -= dx * 0.0045;
      player.pitch = T.MathUtils.clamp(player.pitch - dy * 0.0035, -0.65, 0.52);
    },
    setAbsoluteHeading(deg, pitchRad = null) {
      player.yaw = deg * RAD;
      if (pitchRad !== null) {
        player.pitch = T.MathUtils.clamp(pitchRad, -0.55, 0.45);
      }
    },
    toggleElevated() {
      player.elevated = !player.elevated;
      return player.elevated;
    },
    setSceneStyle(nextStyle) {
      sceneStyle = nextStyle === "model" ? "model" : "satellite";
      for (const group of loadedStreet.values()) {
        if (group.userData.modelLayer) {
          group.userData.modelLayer.visible = sceneStyle === "model";
        }
      }
      if (!userMoved) {
        player.pitch = sceneStyle === "satellite" ? -0.28 : -0.04;
      }
      if (sceneStyle === "satellite") void refreshLiveSatellitePatch(true);
      return sceneStyle;
    },
    toggleBuildings() {
      showBuildings = !showBuildings;
      buildingsGroup.visible = showBuildings;
      return showBuildings;
    },
    toggleStereo() {
      player.stereo = !player.stereo;
      return player.stereo;
    },
    toggleAutoWalk() {
      if (localRoute.length < 2) return false;
      if (routeProgress >= totalRouteLen - 1) routeProgress = 0;
      autoWalk = !autoWalk;
      return autoWalk;
    },
    setSpeed(mult) {
      player.speed = (sceneStyle === "satellite" ? 5.2 : 3.4) * mult;
    },
    setLighting(key) {
      const applied = applyLightingPreset(sharedUniforms, key);
      currentLighting = applied.id;
      scene.background = applied.fogColor.clone();
      return currentLighting;
    },
    lighting: () => currentLighting,
    teleportTo(geo) {
      const loc = project.toLocal(geo);
      player.x = T.MathUtils.clamp(loc.x, -half + 150, half - 150);
      player.z = T.MathUtils.clamp(loc.z, -half + 150, half - 150);
      autoWalk = false;
      ensureNearbyChunks();
    },
    hasRoute: () => localRoute.length >= 2,
    getSnapshot: computeHudSnapshot,
    dispose() {
      dead = true;
      cancelAnimationFrame(rafId);
      for (const m of loadedBld.values()) m.geometry.dispose();
      for (const g of loadedStreet.values()) {
        for (const d of g.userData.disposables || []) d.dispose?.();
        for (const sm of g.userData.signMeshes || []) {
          sm.userData.tex?.dispose();
          sm.userData.board?.geometry?.dispose();
          sm.userData.board?.material?.dispose();
        }
      }
      routeGroup.traverse((o) => {
        o.geometry?.dispose?.();
        o.material?.dispose?.();
      });
      terrainPlane.dispose();
      terrainMat.dispose();
      buildingMat.dispose();
      arterialMat.dispose();
      localRoadMat.dispose();
      footwayMat.dispose();
      waterMat.dispose();
      trunkGeo.dispose();
      crownGeo.dispose();
      trunkMat.dispose();
      crownMat.dispose();
      skyDome.geometry.dispose();
      skyDome.material.dispose();
      satTex.dispose();
      if (coreBitmap) coreTex.dispose();
      livePatchAbort?.abort();
      livePatchTex?.dispose();
      satBitmap.close();
      coreBitmap?.close();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    },
  };
}
