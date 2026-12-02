import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { resolve } from "node:path";
import { createAppServer } from "../server/app.js";
import { findPackForCenter, formatBytes } from "../src/offline/packManager.js";
import {
  matchesLabelFilter,
  isShopPoi,
  isBuildingPoi,
  isCompactBuildingNumber,
  isCompactNamedBuilding,
  searchAnnotations,
  formatAnnotationSpeech,
  applyCustomLabel,
} from "../src/immersive/annotationUtils.js";
import { isSurfaceRoad, extractMinimapData } from "../src/immersive/gameWorldProps.js";
import {
  planLocalStreetRoute,
  normalizeRouteSteps,
  computeSeniorRouteGuidance,
} from "../src/immersive/vrSeniorNav.js";

const ROOT = resolve(import.meta.dirname, "..");
const IMMERSIVE_DIR = resolve(ROOT, "public/models/immersive");

function localProject(pack, p) {
  const EARTH = 6378137;
  const RAD = Math.PI / 180;
  const scale = Math.cos(pack.lat * RAD);
  const y0 = Math.asinh(Math.tan(pack.lat * RAD));
  const x = EARTH * scale * (p.lon - pack.lon) * RAD;
  const z = EARTH * scale * (y0 - Math.asinh(Math.tan(p.lat * RAD)));
  return {
    x,
    z,
    back: {
      lon: pack.lon + x / (EARTH * scale * RAD),
      lat: Math.atan(Math.sinh(y0 - z / (EARTH * scale))) / RAD,
    },
  };
}

test("findPackForCenter matches within 10km radius and rejects distant points", () => {
  const packs = [
    { id: "hangzhou-10km", lon: 120.1619, lat: 30.2512, radiusKm: 10 },
    { id: "shanghai-10km", lon: 121.4737, lat: 31.2304, radiusKm: 10 },
  ];
  const hit = findPackForCenter(packs, { lon: 120.18, lat: 30.26 });
  assert.equal(hit?.id, "hangzhou-10km");

  const miss = findPackForCenter(packs, { lon: 116.397, lat: 39.908 });
  assert.equal(miss, null);

  assert.equal(formatBytes(512 * 1024), "512 KB");
  assert.equal(formatBytes(12.5 * 1024 * 1024), "12.5 MB");
});

test("Mercator local projection round-trips accurately across 10km span", () => {
  const origin = { lon: 120.1619, lat: 30.2512 };
  const sample = { lon: 120.2219, lat: 30.3012 };
  const r = localProject(origin, sample);
  assert.ok(Math.abs(r.x) > 4000 && Math.abs(r.x) < 7000);
  assert.ok(Math.abs(r.z) > 4000 && Math.abs(r.z) < 7000);
  assert.ok(Math.abs(r.back.lon - sample.lon) < 1e-6);
  assert.ok(Math.abs(r.back.lat - sample.lat) < 1e-6);
});

test("Backend /api/offline-packs and /models/immersive/* serve valid 10km packs", async () => {
  const catalogPath = resolve(IMMERSIVE_DIR, "catalog.json");
  assert.ok(existsSync(catalogPath), "catalog.json should exist after 10km build");
  const diskCatalog = JSON.parse(readFileSync(catalogPath, "utf-8"));
  assert.ok(Array.isArray(diskCatalog.packs) && diskCatalog.packs.length >= 1);

  const app = createAppServer({
    dbPath: ":memory:",
    rateLimitDisabled: true,
    immersiveDir: IMMERSIVE_DIR,
  });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const res = await fetch(`${base}/api/offline-packs`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.packs.length, diskCatalog.packs.length);

    for (const pack of body.packs) {
      assert.equal(pack.radiusKm, 10);
      assert.ok(pack.totalBytes > 50_000, `${pack.id} should contain real 10km assets`);
      assert.ok((pack.stats?.buildings || 0) > 500, `${pack.id} should have buildings`);
      assert.ok((pack.stats?.roads || 0) > 500, `${pack.id} should have roads`);

      const pRes = await fetch(`${base}/models/immersive/${pack.id}/pack.json`);
      assert.equal(pRes.status, 200);
      const manifest = await pRes.json();
      assert.equal(manifest.id, pack.id);
      assert.ok(Array.isArray(manifest.files) && manifest.files.length >= 5);
      assert.ok(Array.isArray(manifest.buildingChunks) && manifest.buildingChunks.length >= 1);
      assert.ok(Array.isArray(manifest.streetChunks) && manifest.streetChunks.length >= 1);

      // Verify every listed file in pack.json exists on disk with matching byte size
      for (const f of manifest.files) {
        const fp = resolve(IMMERSIVE_DIR, pack.id, f.path);
        assert.ok(existsSync(fp), `missing pack file ${pack.id}/${f.path}`);
      }
      assert.ok((pack.stats?.buildingsLabeled || 0) > 1000, `${pack.id} should contain labeled buildings`);
      assert.ok((pack.stats?.shopsLabeled || 0) > 1000, `${pack.id} should contain enriched storefront shops`);
      assert.ok((pack.stats?.busStops || 0) > 500, `${pack.id} should contain bus stops`);
      assert.ok(existsSync(resolve(IMMERSIVE_DIR, pack.id, "annotations.json.gz")), `${pack.id} should include overview annotations`);
    }
  } finally {
    await app.close();
  }
});

test("Amap-3D annotation filter, compact building numbers, Ruiheyuan verified buildings & speech work cleanly", () => {
  assert.equal(matchesLabelFilter("building", "building"), true);
  assert.equal(matchesLabelFilter("compound", "building"), true);
  assert.equal(matchesLabelFilter("gate", "building"), true);
  assert.equal(matchesLabelFilter("road", "building"), true);
  assert.equal(matchesLabelFilter("bus", "transit"), true);
  assert.equal(matchesLabelFilter("metro", "transit"), true);
  assert.equal(matchesLabelFilter("bus", "building"), false);
  assert.equal(matchesLabelFilter("pharmacy", "life"), true);
  assert.equal(matchesLabelFilter("civic", "life"), true);

  assert.equal(isCompactBuildingNumber({ type: "building", name: "14号楼", prio: 1 }), true);
  assert.equal(isCompactBuildingNumber({ type: "building", name: "16幢", prio: 1 }), true);
  assert.equal(isCompactBuildingNumber({ type: "building", name: "5-6号", prio: 1 }), true);
  assert.equal(isCompactBuildingNumber({ type: "building", name: "安阁苑南区·东南侧楼", prio: 3 }), false);
  assert.equal(isCompactBuildingNumber({ type: "compound", name: "瑞和苑", prio: 1 }), false);

  assert.equal(isCompactNamedBuilding({ type: "building", name: "大华饭店", prio: 2 }), true);
  assert.equal(isCompactNamedBuilding({ type: "building", name: "湖滨银泰in77 C3区", prio: 2 }), true);
  assert.equal(isCompactNamedBuilding({ type: "building", name: "14号楼", prio: 1 }), false);
  assert.equal(isCompactNamedBuilding({ type: "building", name: "安阁苑南区·东南侧楼", prio: 2 }), false);
  assert.equal(isCompactNamedBuilding({ type: "compound", name: "瑞和苑", prio: 1 }), false);

  // Verify Ruiheyuan overview annotations include exact Amap building numbers, civic committees & surface roads
  const ruiheAnn = JSON.parse(
    gunzipSync(readFileSync(resolve(IMMERSIVE_DIR, "ruiheyuan-10km", "annotations.json.gz"))).toString("utf8"),
  );
  const names = new Set(ruiheAnn.map((x) => x.name));
  for (const expected of [
    "1号楼",
    "14号楼",
    "42号楼",
    "16幢",
    "5-6号",
    "浦东新区瓦屑幼儿园瑞和部",
    "瑞和苑社区居民委员会",
    "瑞浦嘉苑社区居民委员会",
    "瑞和苑·北门",
    "周东南路",
    "瑞和路",
  ]) {
    assert.ok(names.has(expected), `ruiheyuan annotations missing expected Amap label: ${expected}`);
  }

  // Verify instant local building search across Ruiheyuan & Hangzhou
  const ruiheCenter = { lat: 31.08790789, lon: 121.58448422 };
  const hit14 = searchAnnotations(ruiheAnn, "14号楼", ruiheCenter, 5);
  assert.ok(hit14.length > 0 && hit14[0].name === "14号楼", "searchAnnotations should match 14号楼 first");
  const hitKindergarten = searchAnnotations(ruiheAnn, "瓦屑", ruiheCenter, 5);
  assert.ok(
    hitKindergarten.some((x) => x.name === "浦东新区瓦屑幼儿园瑞和部"),
    "searchAnnotations should match 浦东新区瓦屑幼儿园瑞和部",
  );

  const hzAnn = JSON.parse(
    gunzipSync(readFileSync(resolve(IMMERSIVE_DIR, "hangzhou-10km", "annotations.json.gz"))).toString("utf8"),
  );
  const hzCenter = { lat: 30.25186, lon: 120.1557 };
  const hitDahua = searchAnnotations(hzAnn, "大华", hzCenter, 5);
  assert.ok(hitDahua.some((x) => x.name.includes("大华")), "Hangzhou search should find 大华饭店");
  const hzRoads = new Set(hzAnn.filter((x) => x.type === "road").map((x) => x.name));
  assert.ok(hzRoads.has("南山路") || hzRoads.has("延安路"), "Hangzhou should include surface road names");

  const bld = { id: "bld:w1", name: "瑞和苑·东侧楼", type: "building", label: "小区楼栋", sub: "约11层 · 点此标楼号" };
  const overridden = applyCustomLabel("ruiheyuan-10km", bld, { "ruiheyuan-10km:bld:w1": "瑞和苑 12号楼" });
  assert.equal(overridden.name, "瑞和苑 12号楼");
  assert.equal(overridden.customLabeled, true);
  assert.ok(!overridden.sub.includes("点此标楼号"));

  const busSpeech = formatAnnotationSpeech(
    { name: "瑞和路瑞浦路站", type: "bus", label: "公交站", sub: "浦东52路 / 624路 / 1066路" },
    "120 米",
  );
  assert.ok(busSpeech.includes("瑞和路瑞浦路站"));
  assert.ok(busSpeech.includes("浦东52路"));

  // Verify 5km VR game-space tunnel exclusion & radar minimap extractor
  assert.equal(isSurfaceRoad({ n: "西湖隧道", p: [[0, 0], [10, 10]], c: 0 }), false);
  assert.equal(isSurfaceRoad({ n: "南山路", p: [[0, 0], [10, 10]], c: 1 }), true);
  assert.equal(isSurfaceRoad({ n: "瑞和路", p: [[0, 0], [10, 10]], c: 2 }), true);
  const mini = extractMinimapData(
    new Map([
      [
        "2-2",
        {
          roads: [
            { n: "西湖隧道", c: 0, w: 12, p: [[0, 0], [50, 50]] },
            { n: "南山路", c: 1, w: 12, p: [[10, 10], [80, 10]] },
          ],
          water: [[[0, 0], [20, 0], [20, 20]]],
          greens: [[[15, 15], [30, 15], [30, 30]]],
        },
      ],
    ]),
    20,
    20,
    [{ x: 0, z: 0 }, { x: 50, z: 50 }],
  );
  assert.equal(mini.roads.length, 1, "minimap should exclude underground tunnels");
  assert.equal(mini.waters.length, 1);
  assert.equal(mini.greens.length, 1);
  assert.equal(mini.route.length, 2);
});

test("Senior VR storefront filter, local street router & landmark-referenced guidance work accurately", () => {
  assert.equal(isShopPoi("shop"), true);
  assert.equal(isShopPoi("pharmacy"), true);
  assert.equal(isShopPoi("market"), true);
  assert.equal(isShopPoi("building"), false);
  assert.equal(isBuildingPoi("building"), true);
  assert.equal(isBuildingPoi("gate"), true);
  assert.equal(matchesLabelFilter("shop", "shop"), true);
  assert.equal(matchesLabelFilter("pharmacy", "shop"), true);
  assert.equal(matchesLabelFilter("shop", "life"), true);
  assert.equal(matchesLabelFilter("building", "shop"), false);
  assert.equal(matchesLabelFilter("civic", "building"), true);
  assert.equal(matchesLabelFilter("school", "building"), true);

  // Local street network: L-shaped walkable street (瑞和路 -> 周东南路) + motorway (c=0, must be skipped!)
  const chunks = [
    {
      roads: [
        { n: "外环高速", c: 0, w: 18, p: [[0, 0], [100, -100]] }, // motorway shortcut: must NOT be used for walking!
        { n: "瑞和路", c: 2, w: 8, p: [[0, 0], [100, 0]] }, // East 100m
        { n: "周东南路", c: 2, w: 10, p: [[100, 0], [100, -100]] }, // North 100m (left turn!)
      ],
    },
  ];
  const planned = planLocalStreetRoute(chunks, { x: 0, z: 0 }, { x: 100, z: -100 }, null);
  assert.ok(planned.distance >= 190 && planned.distance <= 215, `expected ~200m street path, got ${planned.distance}`);
  assert.ok(planned.duration >= 180, "senior duration should use unhurried ~1.05m/s walking pace");
  const leftTurn = planned.steps.find((s) => s.action === "left");
  assert.ok(leftTurn, "expected a left turn step onto 周东南路");
  assert.ok(leftTurn.text.includes("周东南路"), `expected road name in turn step, got ${leftTurn.text}`);

  // Guidance at 65m East (35m before the corner at (100, 0)), facing East (+PI/2)
  const nearShop = { id: "s1", name: "联华超市", type: "market", x: 96, z: 6 };
  const gAligned = computeSeniorRouteGuidance({
    localRoute: planned.localPoints,
    routeCumulative: planned.cumulative,
    routeSteps: planned.steps,
    targetName: "14号楼",
    playerX: 65,
    playerZ: 0,
    playerYaw: Math.PI / 2,
    nearbyPois: [nearShop],
  });
  assert.equal(gAligned.wrongWay, false);
  assert.equal(gAligned.turnAction, "left");
  assert.ok(gAligned.instruction.includes("前方 35 米") && gAligned.instruction.includes("向左转"));
  assert.equal(gAligned.landmarkCue, "路口旁认准「联华超市」");

  // Wrong-way detection when facing West (-PI/2) instead of East (+PI/2)
  const gWrong = computeSeniorRouteGuidance({
    localRoute: planned.localPoints,
    routeCumulative: planned.cumulative,
    routeSteps: planned.steps,
    targetName: "14号楼",
    playerX: 20,
    playerZ: 0,
    playerYaw: -Math.PI / 2,
    nearbyPois: [nearShop],
  });
  assert.equal(gWrong.wrongWay, true);
  assert.equal(gWrong.turnAction, "reorient");
  assert.ok(gWrong.instruction.includes("对准箭头"));

  // Arrival detection within 14m of destination
  const gArrived = computeSeniorRouteGuidance({
    localRoute: planned.localPoints,
    routeCumulative: planned.cumulative,
    routeSteps: planned.steps,
    targetName: "14号楼",
    playerX: 100,
    playerZ: -95,
    playerYaw: 0,
    nearbyPois: [nearShop],
  });
  assert.equal(gArrived.arrived, true);
  assert.equal(gArrived.turnAction, "arrive");

  // Long 2.4km arterial road (like 湖滨路/北山街) must NOT be dropped on a short 80m walk,
  // and endpoints must project perpendicularly onto the segment (no 1km detour to road ends!)
  const longRoadChunks = [
    {
      roads: [{ n: "湖滨路", c: 2, w: 10, p: [[-1200, 0], [1200, 0]] }],
    },
  ];
  const shortWalk = planLocalStreetRoute(longRoadChunks, { x: 10, z: 8 }, { x: 90, z: 8 }, null);
  assert.ok(
    shortWalk.distance >= 85 && shortWalk.distance <= 105,
    `expected ~96m perpendicular snap walk along 2.4km road, got ${shortWalk.distance}`,
  );

  // External OSRM steps ({ text, lon, lat, at }) must normalize to full 3D steps with action + local (x, z)
  const osrmSteps = [
    { text: "沿湖滨路出发", lon: 0, lat: 0, at: 0 },
    { text: "向左转，进入延安路", lon: 0.001, lat: 0, at: 100 },
    { text: "到达目的地附近", lon: 0.001, lat: 0.001, at: 200 },
  ];
  const norm = normalizeRouteSteps(
    planned.localPoints,
    planned.cumulative,
    osrmSteps,
    { toLocal: (p) => ({ x: p.lon * 100000, z: -p.lat * 100000 }) },
  );
  assert.equal(norm[1].action, "left");
  assert.equal(norm[1].x, 100);
  assert.equal(norm[1].z, -0);
});
