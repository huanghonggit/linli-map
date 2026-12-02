// Crisp offline-capable Amap-style vector building & street map engine (Leaflet + Canvas).
// Renders real OSM building footprints with subtle 2.5D depth, waterways, green zones,
// multi-class roads, real intersection traffic lights, route lines, and direct building click hit-testing.
import L from "leaflet";
import { meters } from "../geo.js";
import { modelPath } from "../modelAreas.js";
import { gunzipBuffer } from "./meshDecoder.js";
import { fetchPackResource, loadPackManifest } from "../offline/packManager.js";

const EARTH = 6378137;
const RAD = Math.PI / 180;
const HALF_M = 10800;

const footprintCache = new Map();
const streetChunkCache = new Map();

function asinClamp(x) {
  return Math.max(-85, Math.min(85, x));
}
function latLng(p) {
  return [asinClamp(p.lat), p.lon];
}
function copyLatLng(pt) {
  return { lon: pt.lng, lat: pt.lat };
}

function makePackProjector(pack) {
  const scale = Math.cos(pack.lat * RAD);
  const y0 = Math.asinh(Math.tan(pack.lat * RAD));
  return {
    toGeo(x, z) {
      return [
        Math.atan(Math.sinh(y0 - z / (EARTH * scale))) / RAD,
        pack.lon + x / (EARTH * scale * RAD),
      ];
    },
    toLocal(lat, lon) {
      return [
        EARTH * scale * (lon - pack.lon) * RAD,
        EARTH * scale * (y0 - Math.asinh(Math.tan(lat * RAD))),
      ];
    },
  };
}

async function loadFootprints(area, signal) {
  const key = area.id;
  if (footprintCache.has(key)) return footprintCache.get(key);
  const url = modelPath(area) + "footprints.geojson.gz";
  const res = await fetch(url, { signal });
  if (!res.ok) throw Error(`建筑轮廓加载失败 (${res.status})`);
  const raw = await gunzipBuffer(await res.arrayBuffer());
  const gj = JSON.parse(new TextDecoder().decode(raw));
  const list = [];
  for (const feat of gj.features || []) {
    const g = feat.geometry;
    if (!g) continue;
    const rings =
      g.type === "Polygon"
        ? [g.coordinates[0]]
        : g.type === "MultiPolygon"
          ? g.coordinates.map((p) => p[0])
          : [];
    if (!rings.length || rings[0].length < 3) continue;
    const ring = rings[0];
    let minLon = Infinity,
      maxLon = -Infinity,
      minLat = Infinity,
      maxLat = -Infinity,
      sumLon = 0,
      sumLat = 0;
    const pts = [];
    for (const c of ring) {
      const lon = c[0],
        lat = c[1];
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      sumLon += lon;
      sumLat += lat;
      pts.push([lat, lon]);
    }
    const props = feat.properties || {};
    list.push({
      osm: props.osm || "",
      h: Number(props.height_m) || 14,
      lat: sumLat / ring.length,
      lon: sumLon / ring.length,
      minLat,
      maxLat,
      minLon,
      maxLon,
      pts,
    });
  }
  footprintCache.set(key, list);
  return list;
}

async function loadStreetChunkGeo(pack, sc, projector, signal) {
  const key = `${pack.id}/${sc.file}`;
  if (streetChunkCache.has(key)) return streetChunkCache.get(key);
  const res = await fetchPackResource(
    `/models/immersive/${pack.id}/${sc.file}`,
    signal,
  );
  const raw = await gunzipBuffer(await res.arrayBuffer());
  const data = JSON.parse(new TextDecoder().decode(raw));

  const convertPolyList = (arr) => {
    const out = [];
    for (const poly of arr || []) {
      if (!Array.isArray(poly) || poly.length < 3) continue;
      let minLat = Infinity,
        maxLat = -Infinity,
        minLon = Infinity,
        maxLon = -Infinity;
      const pts = [];
      for (const p of poly) {
        const [lat, lon] = projector.toGeo(p[0], p[1]);
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        pts.push([lat, lon]);
      }
      out.push({ minLat, maxLat, minLon, maxLon, pts });
    }
    return out;
  };

  const roads = [];
  for (const r of data.roads || []) {
    const rawPts = r.p || [];
    if (rawPts.length < 2) continue;
    let minLat = Infinity,
      maxLat = -Infinity,
      minLon = Infinity,
      maxLon = -Infinity;
    const pts = [];
    for (const p of rawPts) {
      const [lat, lon] = projector.toGeo(p[0], p[1]);
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      pts.push([lat, lon]);
    }
    roads.push({
      c: Number(r.c) || 0,
      w: Number(r.w) || 5,
      n: r.n || "",
      minLat,
      maxLat,
      minLon,
      maxLon,
      pts,
    });
  }

  const signals = (data.signals || []).map((s) => projector.toGeo(s[0], s[1]));
  const parsed = {
    water: convertPolyList(data.water),
    greens: convertPolyList(data.greens),
    roads,
    signals,
  };
  streetChunkCache.set(key, parsed);
  return parsed;
}

function pointInRing(lat, lon, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const yi = pts[i][0],
      xi = pts[i][1];
    const yj = pts[j][0],
      xj = pts[j][1];
    const intersect =
      yi > lat !== yj > lat &&
      lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export async function vectorMap(container, area, pack, initial, cb, signal) {
  container.innerHTML = "";
  const mapHost = document.createElement("div");
  mapHost.className = "vector-map-host";
  mapHost.style.cssText = "position:absolute;inset:0;width:100%;height:100%;";
  container.appendChild(mapHost);

  const map = L.map(mapHost, {
    attributionControl: false,
    zoomControl: false,
    zoomSnap: 0.1,
    zoomDelta: 0.75,
    minZoom: 12,
    maxZoom: 19.2,
    preferCanvas: true,
    keyboard: false,
  }).setView(latLng(initial), 16.5);

  const canvas = document.createElement("canvas");
  canvas.style.cssText =
    "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:2;";
  mapHost.appendChild(canvas);
  const ctx = canvas.getContext("2d");

  const shapes = L.layerGroup().addTo(map);

  let footprints = [];
  let manifest = null;
  const loadedChunks = new Map();
  const loadingChunks = new Set();
  const projector = pack ? makePackProjector(pack) : null;
  let hoveredOsm = "";
  let selectedOsm = "";
  let disposed = false;
  let rafId = 0;

  function syncCanvasSize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, mapHost.clientWidth);
    const h = Math.max(1, mapHost.clientHeight);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w, h };
  }

  function ensureVisibleChunks() {
    if (!manifest || !projector || disposed) return;
    const b = map.getBounds();
    const blockW = manifest.blockWidth || 3600;
    const [x1, z1] = projector.toLocal(b.getNorth(), b.getWest());
    const [x2, z2] = projector.toLocal(b.getSouth(), b.getEast());
    const gxMin = Math.max(0, Math.floor((Math.min(x1, x2) + HALF_M) / blockW));
    const gxMax = Math.min(5, Math.floor((Math.max(x1, x2) + HALF_M) / blockW));
    const gzMin = Math.max(0, Math.floor((Math.min(z1, z2) + HALF_M) / blockW));
    const gzMax = Math.min(5, Math.floor((Math.max(z1, z2) + HALF_M) / blockW));

    for (const sc of manifest.streetChunks || []) {
      if (sc.gx < gxMin || sc.gx > gxMax || sc.gz < gzMin || sc.gz > gzMax) continue;
      const key = `${sc.gx}:${sc.gz}`;
      if (loadedChunks.has(key) || loadingChunks.has(key)) continue;
      loadingChunks.add(key);
      loadStreetChunkGeo(pack, sc, projector, signal)
        .then((parsed) => {
          loadingChunks.delete(key);
          if (disposed || signal?.aborted) return;
          loadedChunks.set(key, parsed);
          scheduleRender();
        })
        .catch(() => {
          loadingChunks.delete(key);
        });
    }
  }

  function renderCanvas() {
    rafId = 0;
    if (disposed) return;
    const { w, h } = syncCanvasSize();
    const b = map.getBounds();
    const minLat = b.getSouth() - 0.0015;
    const maxLat = b.getNorth() + 0.0015;
    const minLon = b.getWest() - 0.0015;
    const maxLon = b.getEast() + 0.0015;
    const zoom = map.getZoom();
    const mpp =
      (156543.03392 * Math.cos((map.getCenter().lat * Math.PI) / 180)) /
      Math.pow(2, zoom);

    // 1. Amap crisp light alabaster ground
    ctx.fillStyle = "#f1f4f7";
    ctx.fillRect(0, 0, w, h);

    const projectPt = (lat, lon) => map.latLngToContainerPoint([lat, lon]);
    const inView = (item) =>
      !(
        item.maxLat < minLat ||
        item.minLat > maxLat ||
        item.maxLon < minLon ||
        item.minLon > maxLon
      );

    // 2. Green zones (parks & green residential compounds)
    ctx.fillStyle = "#c3e9af";
    ctx.strokeStyle = "#addb96";
    ctx.lineWidth = 1;
    for (const chunk of loadedChunks.values()) {
      for (const gr of chunk.greens) {
        if (!inView(gr)) continue;
        ctx.beginPath();
        for (let i = 0; i < gr.pts.length; i++) {
          const p = projectPt(gr.pts[i][0], gr.pts[i][1]);
          if (i === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        }
        ctx.closePath();
        ctx.fill();
        if (zoom >= 15) ctx.stroke();
      }
    }

    // 3. Waterways (rivers, canals, West Lake)
    ctx.fillStyle = "#8cd3f7";
    ctx.strokeStyle = "#72c2ea";
    ctx.lineWidth = 1.2;
    for (const chunk of loadedChunks.values()) {
      for (const wt of chunk.water) {
        if (!inView(wt)) continue;
        ctx.beginPath();
        for (let i = 0; i < wt.pts.length; i++) {
          const p = projectPt(wt.pts[i][0], wt.pts[i][1]);
          if (i === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        }
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
    }

    // 4. Roads (sorted minor -> major -> expressway; two-pass casing + inner fill matching Amap crisp road network)
    const visibleRoads = [];
    for (const chunk of loadedChunks.values()) {
      for (const rd of chunk.roads) {
        if (zoom < 14.5 && rd.w < 7) continue;
        if (!inView(rd)) continue;
        visibleRoads.push(rd);
      }
    }
    visibleRoads.sort((a, b) => a.w - b.w);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    // Pass 4a: road casings
    for (const rd of visibleRoads) {
      const pxW = Math.max(2.2, Math.min(28, rd.w / mpp));
      const isExpress = rd.c === 0 && rd.w >= 13;
      ctx.strokeStyle = isExpress ? "#e2b55c" : "#cfd7df";
      ctx.lineWidth = pxW + (pxW >= 5 ? 2.2 : 1.4);
      ctx.beginPath();
      for (let i = 0; i < rd.pts.length; i++) {
        const p = projectPt(rd.pts[i][0], rd.pts[i][1]);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
    }

    // Pass 4b: road inner fills
    for (const rd of visibleRoads) {
      const pxW = Math.max(1.8, Math.min(26, rd.w / mpp));
      const isExpress = rd.c === 0 && rd.w >= 13;
      ctx.strokeStyle = isExpress ? "#ffe7a8" : rd.w >= 7 ? "#ffffff" : "#f8fafb";
      ctx.lineWidth = pxW;
      ctx.beginPath();
      for (let i = 0; i < rd.pts.length; i++) {
        const p = projectPt(rd.pts[i][0], rd.pts[i][1]);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
      // Subtle center lane divider on wide boulevards when zoomed in (matching Amap dual-carriageway look)
      if (zoom >= 16.3 && rd.w >= 14) {
        ctx.strokeStyle = isExpress ? "#d9a94b" : "#d9e0e7";
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let i = 0; i < rd.pts.length; i++) {
          const p = projectPt(rd.pts[i][0], rd.pts[i][1]);
          if (i === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        }
        ctx.stroke();
      }
    }

    // 5. Building Footprints with subtle Amap 2.5D south-east depth + selection highlight
    if (zoom >= 13.8 && footprints.length) {
      const showDepth = zoom >= 15.6;
      const showOutline = zoom >= 14.6;
      for (const f of footprints) {
        if (!inView(f)) continue;
        const isSel = f.osm && (f.osm === selectedOsm || f.osm === hoveredOsm);
        const screenPts = f.pts.map(([lat, lon]) => projectPt(lat, lon));

        if (showDepth) {
          const d = f.h >= 28 ? 3.2 : 2.1;
          ctx.fillStyle = isSel ? "#8ebca4" : "#c7d1da";
          ctx.beginPath();
          for (let i = 0; i < screenPts.length; i++) {
            const p = screenPts[i];
            if (i === 0) ctx.moveTo(p.x + d, p.y + d);
            else ctx.lineTo(p.x + d, p.y + d);
          }
          ctx.closePath();
          ctx.fill();
        }

        ctx.fillStyle = isSel
          ? "#cde7d8"
          : f.h >= 30
            ? "#e5ecf2"
            : "#dce3ea";
        ctx.beginPath();
        for (let i = 0; i < screenPts.length; i++) {
          const p = screenPts[i];
          if (i === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        }
        ctx.closePath();
        ctx.fill();

        if (showOutline || isSel) {
          ctx.strokeStyle = isSel ? "#1b5d40" : "#b3bfc9";
          ctx.lineWidth = isSel ? 2 : 1;
          ctx.stroke();
        }
      }
    }

    // 6. Traffic Signals at intersections when zoomed in (matching Amap tiny traffic light icons)
    if (zoom >= 15.8) {
      for (const chunk of loadedChunks.values()) {
        for (const [lat, lon] of chunk.signals) {
          if (lat < minLat || lat > maxLat || lon < minLon || lon > maxLon) continue;
          const p = projectPt(lat, lon);
          ctx.fillStyle = "#2b3932";
          ctx.beginPath();
          ctx.roundRect(p.x - 3.5, p.y - 7, 7, 14, 3);
          ctx.fill();
          ctx.fillStyle = "#e74c3c";
          ctx.beginPath();
          ctx.arc(p.x, p.y - 4, 1.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#f1c40f";
          ctx.beginPath();
          ctx.arc(p.x, p.y, 1.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#2ecc71";
          ctx.beginPath();
          ctx.arc(p.x, p.y + 4, 1.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
  }

  function scheduleRender() {
    if (disposed || rafId) return;
    rafId = requestAnimationFrame(renderCanvas);
  }

  function findFootprintAt(lat, lon) {
    for (const f of footprints) {
      if (lat < f.minLat || lat > f.maxLat || lon < f.minLon || lon > f.maxLon) continue;
      if (pointInRing(lat, lon, f.pts)) return f;
    }
    return null;
  }

  map.on("move zoom resize viewreset", () => {
    ensureVisibleChunks();
    scheduleRender();
    cb.draw();
  });

  map.on("mousemove", (e) => {
    if (map.getZoom() < 15.2) {
      if (hoveredOsm) {
        hoveredOsm = "";
        mapHost.style.cursor = "";
        scheduleRender();
      }
      return;
    }
    const hit = findFootprintAt(e.latlng.lat, e.latlng.lng);
    const next = hit?.osm || "";
    if (next !== hoveredOsm) {
      hoveredOsm = next;
      mapHost.style.cursor = next ? "pointer" : "";
      scheduleRender();
    }
  });

  map.on("click", (e) => {
    const pt = copyLatLng(e.latlng);
    if (cb.isPicking?.()) {
      cb.pick(pt);
      return;
    }
    const hit = findFootprintAt(pt.lat, pt.lon);
    if (hit && cb.onFootprintClick) {
      selectedOsm = hit.osm;
      scheduleRender();
      cb.onFootprintClick(hit);
      return;
    }
    cb.pick(pt);
  });

  // Load footprints & street chunk manifest asynchronously (instant from cache on subsequent toggles)
  cb.imagery?.("loading");
  Promise.all([
    area ? loadFootprints(area, signal).catch(() => []) : Promise.resolve([]),
    pack ? loadPackManifest(pack.id, signal).catch(() => null) : Promise.resolve(null),
  ]).then(([fps, man]) => {
    if (disposed || signal?.aborted) return;
    footprints = fps;
    manifest = man;
    ensureVisibleChunks();
    scheduleRender();
    cb.imagery?.("ready");
    cb.draw();
  });

  const api = {
    mode: "vector",
    area,
    project(p) {
      const pt = map.latLngToContainerPoint(latLng(p));
      return { x: pt.x, y: pt.y };
    },
    center() {
      return copyLatLng(map.getCenter());
    },
    heading() {
      return 0;
    },
    range() {
      const c = api.center();
      const edge = copyLatLng(
        map.containerPointToLatLng([map.getSize().x, map.getSize().y / 2]),
      );
      return meters(c, edge) * 2;
    },
    view(p, span = 1400) {
      const w = Math.max(250, container.clientWidth);
      const z = Math.log2(
        (156543.03392 * Math.cos((asinClamp(p.lat) * Math.PI) / 180) * w) /
          Math.max(120, span),
      );
      map.setView(latLng(p), Math.max(12, Math.min(19, z)), { animate: false });
      ensureVisibleChunks();
      scheduleRender();
    },
    zoom(by) {
      map.setZoom(map.getZoom() + by * 0.78, { animate: false });
    },
    north() {},
    setSelectedBuilding(osmId) {
      selectedOsm = osmId || "";
      scheduleRender();
    },
    lines(grid, route) {
      shapes.clearLayers();
      grid.forEach((line) =>
        L.polyline(line.map(latLng), {
          weight: 2,
          color: "#1b5d40",
          dashArray: "7 6",
          opacity: 0.55,
          interactive: false,
        }).addTo(shapes),
      );
      if (route?.length) {
        L.polyline(route.map(latLng), {
          weight: 9,
          color: "#ffffff",
          opacity: 0.96,
          interactive: false,
        }).addTo(shapes);
        L.polyline(route.map(latLng), {
          weight: 5,
          color: "#1b5d40",
          interactive: false,
        }).addTo(shapes);
      }
    },
    resize() {
      map.invalidateSize();
      scheduleRender();
    },
    dispose() {
      disposed = true;
      if (rafId) cancelAnimationFrame(rafId);
      map.remove();
      container.innerHTML = "";
    },
  };
  api.view(initial, 1200);
  return api;
}
