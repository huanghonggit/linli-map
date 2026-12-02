import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const ROOT = path.resolve(import.meta.dirname, "..");
const PACK_DIR = path.join(ROOT, "public/models/immersive/ruiheyuan-10km");
const BLENDER_DIR = path.join(PACK_DIR, "blender_5km");

test("Blender 5km roadside real-scene manifest & 25 glTF 2.0 .glb chunks centered on 瑞和苑东门", () => {
  const manPath = path.join(BLENDER_DIR, "manifest.json");
  assert.ok(fs.existsSync(manPath), "blender_5km/manifest.json must exist");
  const man = JSON.parse(fs.readFileSync(manPath, "utf8"));

  assert.ok(man.generator.startsWith("Blender 4.2"), `Expected Blender 4.2 generator, got ${man.generator}`);
  assert.equal(man.center.name, "瑞和苑东门");
  assert.ok(Math.abs(man.center.lon - 121.587729) < 0.001, "East Gate longitude must match 周东南路 entrance");
  assert.ok(Math.abs(man.center.lat - 31.0879) < 0.001, "East Gate latitude must match 周东南路 entrance");
  assert.equal(man.grid.n, 5);
  assert.equal(man.grid.tileMeters, 2000);
  assert.equal(man.grid.radiusMeters, 5000);
  assert.equal(man.chunks.length, 25);
  assert.ok(man.totalTriangles > 400_000, "5km roadside 3D scene must contain full streetscape & building geometry");
  assert.ok(man.totalMB < 450, `Expected 5km GLB pack < 450 MB for mobile budget, got ${man.totalMB} MB`);
  assert.ok(Array.isArray(man.bridges) && man.bridges.length >= 20, "Must include Pudong canal bridge elevation spans");
  assert.ok(Array.isArray(man.treePits) && man.treePits.length >= 1000, "Must export sidewalk granite tree pits for camphor avenues");
  assert.ok(Array.isArray(man.shrubs) && man.shrubs.length >= 5000, "Must export organic roadside shrub anchors");
  assert.ok(Array.isArray(man.elevated) && man.elevated.length >= 1, "Must export S32 elevated expressway spans for tree clearance");
  assert.ok(Array.isArray(man.shops) && man.shops.length >= 200, "Must export >=200 modeled 3D roadside shops");
  assert.ok(man.shops.some((s) => s.n?.includes("益丰大药房")), "Must include modeled 益丰大药房 3D storefront");
  assert.ok(man.shops.some((s) => s.n?.includes("吉祥里生鲜超市")), "Must include modeled 吉祥里生鲜超市 3D storefront");
  assert.ok(man.shops.some((s) => s.n?.includes("巴比馒头")), "Must include modeled 巴比馒头 3D storefront");

  for (const chunk of man.chunks) {
    const glbPath = path.join(PACK_DIR, chunk.file);
    assert.ok(fs.existsSync(glbPath), `Missing GLB chunk: ${chunk.file}`);
    const fd = fs.openSync(glbPath, "r");
    const header = Buffer.alloc(20);
    fs.readSync(fd, header, 0, 20, 0);
    fs.closeSync(fd);
    // glTF 2.0 binary magic = 0x46546C67 ("glTF"), version = 2
    assert.equal(header.toString("ascii", 0, 4), "glTF", `${chunk.file} must have glTF binary header`);
    assert.equal(header.readUInt32LE(4), 2, `${chunk.file} must be glTF version 2`);
    assert.equal(header.readUInt32LE(8), chunk.bytes, `${chunk.file} byte length header must match file size`);
  }

  // Verify 瑞和苑·东门 is present in pack.json and annotations.json.gz
  const pack = JSON.parse(fs.readFileSync(path.join(PACK_DIR, "pack.json"), "utf8"));
  assert.equal(pack.blender5km?.manifestFile, "blender_5km/manifest.json");

  const anns = JSON.parse(
    zlib.gunzipSync(fs.readFileSync(path.join(PACK_DIR, "annotations.json.gz"))).toString("utf8"),
  );
  const eastGate = anns.find((a) => a.id === "cur:gate-ruihe-e" || a.name === "瑞和苑·东门");
  assert.ok(eastGate, "annotations.json.gz must include 瑞和苑·东门");
});

test("2D building blueprint data (plan2d.json.gz, eastgate_2d_plan.svg) & PBR normal/roughness separation", () => {
  const planGzPath = path.join(BLENDER_DIR, "plan2d.json.gz");
  assert.ok(fs.existsSync(planGzPath), "blender_5km/plan2d.json.gz must exist");
  const plan2d = JSON.parse(zlib.gunzipSync(fs.readFileSync(planGzPath)).toString("utf8"));
  assert.ok(Array.isArray(plan2d.buildings) && plan2d.buildings.length >= 3900, "Must include >=3900 2D building footprints");
  assert.ok(Array.isArray(plan2d.water) && plan2d.water.length >= 20, "Must include 2D canal polygons");
  const sampleNamed = plan2d.buildings.find((b) => b.c?.includes("瑞和苑") && b.f >= 4 && b.p?.length >= 4);
  assert.ok(sampleNamed, "Must include enriched 瑞和苑 multi-story 2D building footprint");

  const svgPath = path.join(BLENDER_DIR, "eastgate_2d_plan.svg");
  assert.ok(fs.existsSync(svgPath), "eastgate_2d_plan.svg master plan must exist");
  const specPath = path.join(ROOT, "docs/SPEC_RUIHE_5KM.md");
  assert.ok(fs.existsSync(specPath), "docs/SPEC_RUIHE_5KM.md spatial ledger must exist");

  // Parse glTF 2.0 JSON chunk of central chunk_2_2.glb to verify true PBR normal + roughness maps & zero transmission!
  const glbBuf = fs.readFileSync(path.join(BLENDER_DIR, "chunk_2_2.glb"));
  const jsonLen = glbBuf.readUInt32LE(12);
  const jsonType = glbBuf.readUInt32LE(16);
  assert.equal(jsonType, 0x4e4f534a, "First GLB chunk must be JSON");
  const gltfJson = JSON.parse(glbBuf.subarray(20, 20 + jsonLen).toString("utf8"));

  const extUsed = gltfJson.extensionsUsed || [];
  assert.ok(
    !extUsed.includes("KHR_materials_transmission"),
    "V4 Hard Gate: real-time WebGL chunks must NOT use KHR_materials_transmission",
  );
  const archMat = (gltfJson.materials || []).find((m) => m.name?.startsWith("StreetArchMat"));
  assert.ok(archMat, "StreetArchMat PBR material must exist in chunk_2_2.glb");
  assert.ok(archMat.pbrMetallicRoughness?.baseColorTexture, "StreetArchMat must have sRGB baseColorTexture");
  assert.ok(archMat.normalTexture, "StreetArchMat must have linear normalTexture (_nor)");
  assert.ok(
    archMat.pbrMetallicRoughness?.metallicRoughnessTexture,
    "StreetArchMat must have linear metallicRoughnessTexture (_rough)",
  );
  const meshNames = (gltfJson.meshes || []).map((m) => m.name);
  assert.ok(meshNames.some((n) => n?.startsWith("RoadAsphalt")), "Must include dedicated RoadAsphalt PBR mesh");
  assert.ok(meshNames.some((n) => n?.startsWith("SatRoofs")), "Must separate SatRoofs mesh for clean 纯航拍 toggle");
  assert.ok(meshNames.some((n) => n?.startsWith("BuildingFacades")), "Must separate BuildingFacades mesh for clean 纯航拍 toggle");
  const roadMat = (gltfJson.materials || []).find((m) => m.name?.startsWith("RoadAsphaltMat"));
  assert.ok(roadMat?.pbrMetallicRoughness?.baseColorTexture, "RoadAsphaltMat must have seamless sRGB asphalt texture");
  assert.ok(roadMat?.normalTexture, "RoadAsphaltMat must have linear normalTexture");
});
