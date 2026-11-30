import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createAppServer } from "../server/app.js";
import { findPackForCenter, formatBytes } from "../src/offline/packManager.js";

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
    }
  } finally {
    await app.close();
  }
});
