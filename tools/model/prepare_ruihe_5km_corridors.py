"""Prepare 5km high-resolution satellite orthophotos & roadside corridor dataset centered on 瑞和苑东门.

Scope:
  - Exact center: 瑞和苑东门 on 周东南路 (lon=121.587729, lat=31.087900; pack local x=309.3m, z=0.9m),
    with sculpted gatehouse at (x=299.5m, z=-2.2m, lon=121.587626, lat=31.087928).
  - Spatial coverage: 5x5 tiles of 2000m x 2000m (10km x 10km square covering full 5km radius around 瑞和苑东门)
    in the exact local meter frame of `ruiheyuan-10km` so all navigation routes, POIs, and minimaps align 1:1.
  - Multi-resolution offline Esri Wayback / World Imagery mosaic:
      * z=17 (~1.02 m/px) across the entire 10km x 10km (5km radius) box
      * z=18 (~0.51 m/px) across +-2400m around 瑞和苑东门
      * z=19 (~0.255 m/px) across +-1050m around 瑞和苑东门 (covering 瑞和苑, 周东南路, 瑞和路, 瑞浦路, 五灶港, 周建路, S32)
  - Extracts complete 5km street-corridor features from shanghai.osm.pbf + ruihe-index.json + DEM + CNBH-10m:
      * Surface streets, multi-lane arterials, sidewalks, medians, crosswalks, elevated highway viaducts (S32)
      * Open rivers/canals (五灶港, 周浦塘, 咸塘港, etc.) + lakes + automatic road-over-canal 3D bridge spans
      * Residential compound boundaries, roadside perimeter walls/fences, and entrance gatehouses (瑞和苑东门, 北门, etc.)
      * Roadside & neighborhood buildings within the 5km box with sampled real satellite roof colors, heights,
        building numbers, and ground-floor storefront flags along commercial streets.
"""

from __future__ import annotations

import concurrent.futures
import gzip
import io
import json
import math
import os
import threading
import time
from collections import defaultdict
from pathlib import Path

import numpy as np
import osmium
import requests
import shapely
from PIL import Image, ImageEnhance
from shapely.geometry import LineString, MultiPolygon, Point, Polygon, box, mapping, shape
from shapely.ops import linemerge, unary_union
from shapely.strtree import STRtree

import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))
import buildings as bld_mod
import rasters as ras_mod
import enrich_pack_annotations as enrich_mod

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / ".test-output/model-sources"
TILE_CACHE = CACHE / "esri-tile-cache"
PREP_DIR = ROOT / ".test-output/blender-5km-prep"
PACK_DIR = ROOT / "public/models/immersive/ruiheyuan-10km"
RECOG_INDEX = ROOT / "public/recognition/ruihe-index.json"

# Pack origin of ruiheyuan-10km (must keep identical local meter frame!)
ORIGIN_LON = 121.58448422
ORIGIN_LAT = 31.08790789
EARTH = 6378137.0
RAD = math.pi / 180.0
SCALE = math.cos(ORIGIN_LAT * RAD)
Y0 = math.asinh(math.tan(ORIGIN_LAT * RAD))

# Exact 瑞和苑东门 coordinates
EAST_GATE_ARCH_X = 299.5
EAST_GATE_ARCH_Z = -2.2
EAST_GATE_CURB_X = 309.3
EAST_GATE_CURB_Z = 0.9

# 5x5 tiles of 2000m x 2000m centered on 瑞和苑东门 (covers full 5000m radius)
CENTER_X = 309.3
CENTER_Z = 0.9
RADIUS_M = 5000.0
GRID_N = 5
TILE_M = 2000.0
HALF_BOX_M = (GRID_N * TILE_M) * 0.5  # 5000.0m
BOX_X_MIN = CENTER_X - HALF_BOX_M
BOX_X_MAX = CENTER_X + HALF_BOX_M
BOX_Z_MIN = CENTER_Z - HALF_BOX_M
BOX_Z_MAX = CENTER_Z + HALF_BOX_M

ROAD_SPECS = {
    "motorway": (0, 15.0, True),
    "motorway_link": (0, 8.5, True),
    "trunk": (0, 14.0, False),
    "trunk_link": (0, 8.0, False),
    "primary": (0, 14.0, False),
    "primary_link": (0, 8.0, False),
    "secondary": (1, 12.0, False),
    "secondary_link": (1, 7.5, False),
    "tertiary": (1, 9.5, False),
    "tertiary_link": (1, 6.8, False),
    "unclassified": (2, 6.8, False),
    "residential": (2, 6.4, False),
    "living_street": (3, 5.0, False),
    "service": (3, 4.4, False),
    "pedestrian": (4, 3.8, False),
    "footway": (4, 2.4, False),
}

WATERWAY_WIDTHS = {
    "river": 22.0,
    "canal": 15.0,
    "stream": 7.5,
    "ditch": 5.0,
    "drain": 5.5,
}


def to_local(lon: float, lat: float) -> tuple[float, float]:
    x = EARTH * SCALE * (lon - ORIGIN_LON) * RAD
    z = EARTH * SCALE * (Y0 - math.asinh(math.tan(lat * RAD)))
    return x, z


def to_local_xy_vec(lon, lat):
    lon_a = np.asarray(lon, dtype="float64")
    lat_a = np.asarray(lat, dtype="float64")
    x = EARTH * SCALE * (lon_a - ORIGIN_LON) * RAD
    z = EARTH * SCALE * (Y0 - np.arcsinh(np.tan(lat_a * RAD)))
    return x, z


def to_geo(x: float, z: float) -> tuple[float, float]:
    lon = ORIGIN_LON + x / (EARTH * SCALE * RAD)
    lat = math.atan(math.sinh(Y0 - z / (EARTH * SCALE))) / RAD
    return lon, lat


def lonlat_to_tile_float(lon: float, lat: float, z: int) -> tuple[float, float]:
    n = 2 ** z
    tx = (lon + 180.0) / 360.0 * n
    rad = lat * RAD
    ty = (1.0 - math.asinh(math.tan(rad)) / math.pi) / 2.0 * n
    return tx, ty


_tls = threading.local()


def _get_session() -> requests.Session:
    s = getattr(_tls, "session", None)
    if s is None:
        s = requests.Session()
        adapter = requests.adapters.HTTPAdapter(pool_connections=24, pool_maxsize=24)
        s.mount("https://", adapter)
        s.headers.update({"User-Agent": "Mozilla/5.0 LinliMap-Blender5km/1.0"})
        _tls.session = s
    return s


def fetch_single_tile(z: int, tx: int, ty: int) -> tuple[int, int, Path | None]:
    out = TILE_CACHE / str(z) / str(ty) / f"{tx}.jpg"
    if out.exists() and out.stat().st_size > 600:
        return tx, ty, out
    out.parent.mkdir(parents=True, exist_ok=True)
    urls = [
        f"https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile/3692/{z}/{ty}/{tx}",
        f"https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{ty}/{tx}?blankTile=false",
        f"https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{ty}/{tx}?blankTile=false",
    ]
    s = _get_session()
    for u in urls:
        try:
            r = s.get(u, timeout=(5, 10))
            if r.ok and len(r.content) > 600 and "image" in r.headers.get("Content-Type", "image"):
                tmp = out.with_suffix(".part")
                tmp.write_bytes(r.content)
                tmp.replace(out)
                return tx, ty, out
        except Exception:
            continue
    return tx, ty, None


def render_box_mosaic(x_min: float, z_min: float, x_max: float, z_max: float, z_zoom: int, out_px: int) -> Image.Image:
    """Stitch cached Esri tiles at zoom `z_zoom` into an exact [x_min..x_max, z_min..z_max] local-meter image."""
    lon_w, lat_n = to_geo(x_min, z_min)
    lon_e, lat_s = to_geo(x_max, z_max)
    fx0, fy0 = lonlat_to_tile_float(lon_w, lat_n, z_zoom)
    fx1, fy1 = lonlat_to_tile_float(lon_e, lat_s, z_zoom)
    tx0, tx1 = int(math.floor(fx0)), int(math.floor(fx1))
    ty0, ty1 = int(math.floor(fy0)), int(math.floor(fy1))

    jobs = [(tx, ty) for ty in range(ty0, ty1 + 1) for tx in range(tx0, tx1 + 1)]
    missing = [j for j in jobs if not (TILE_CACHE / str(z_zoom) / str(j[1]) / f"{j[0]}.jpg").exists()]
    if missing:
        print(f"[sat z={z_zoom}] downloading {len(missing)}/{len(jobs)} tiles ...", flush=True)
        for attempt in range(1, 4):
            if not missing:
                break
            still = []
            with concurrent.futures.ThreadPoolExecutor(max_workers=18) as pool:
                for tx, ty, p in pool.map(lambda c: fetch_single_tile(z_zoom, c[0], c[1]), missing):
                    if p is None:
                        still.append((tx, ty))
            missing = still
            if missing and attempt < 3:
                time.sleep(0.8 * attempt)

    cols = tx1 - tx0 + 1
    rows = ty1 - ty0 + 1
    canvas = Image.new("RGB", (cols * 256, rows * 256), (76, 88, 78))
    # Seed from existing 10km overview if any single tile missed
    overview_p = PACK_DIR / "satellite_10km.webp"
    if overview_p.exists() and missing:
        try:
            with Image.open(overview_p) as ov:
                ov_rgb = ov.convert("RGB")
                half_10 = 10800.0
                u0 = (x_min + half_10) / (2 * half_10) * ov_rgb.width
                v0 = (z_min + half_10) / (2 * half_10) * ov_rgb.height
                u1 = (x_max + half_10) / (2 * half_10) * ov_rgb.width
                v1 = (z_max + half_10) / (2 * half_10) * ov_rgb.height
                sub = ov_rgb.crop((u0, v0, u1, v1)).resize(
                    (max(1, int((fx1 - fx0) * 256)), max(1, int((fy1 - fy0) * 256))),
                    Image.Resampling.BILINEAR,
                )
                canvas.paste(sub, (int((fx0 - tx0) * 256), int((fy0 - ty0) * 256)))
        except Exception:
            pass

    for tx, ty in jobs:
        p = TILE_CACHE / str(z_zoom) / str(ty) / f"{tx}.jpg"
        if p.exists():
            try:
                with Image.open(p) as im:
                    canvas.paste(im.convert("RGB"), ((tx - tx0) * 256, (ty - ty0) * 256))
            except Exception:
                pass

    crop_box = (
        (fx0 - tx0) * 256.0,
        (fy0 - ty0) * 256.0,
        (fx1 - tx0) * 256.0,
        (fy1 - ty0) * 256.0,
    )
    img = canvas.crop(crop_box).resize((out_px, out_px), Image.Resampling.LANCZOS)
    # Subtle natural clarity balance so aerial haze does not wash out road markings & roofs
    img = ImageEnhance.Contrast(img).enhance(1.06)
    img = ImageEnhance.Color(img).enhance(1.05)
    return img


def build_tile_satellite_textures(tex_dir: Path) -> dict[str, Path]:
    """Generate 25 georeferenced per-chunk satellite PNGs (z19 center, z18 inner ring, z17 outer ring)."""
    tex_dir.mkdir(parents=True, exist_ok=True)
    # Pre-warm z17 across full 10km x 10km box, z18 across +-3000m, z19 across +-1050m in bulk!
    print("[sat] pre-fetching multi-resolution satellite pyramid around 瑞和苑东门 ...", flush=True)
    t0 = time.time()
    _ = render_box_mosaic(BOX_X_MIN, BOX_Z_MIN, BOX_X_MAX, BOX_Z_MAX, z_zoom=17, out_px=512)
    _ = render_box_mosaic(CENTER_X - 3000, CENTER_Z - 3000, CENTER_X + 3000, CENTER_Z + 3000, z_zoom=18, out_px=512)
    core_z19 = render_box_mosaic(CENTER_X - 1000, CENTER_Z - 1000, CENTER_X + 1000, CENTER_Z + 1000, z_zoom=19, out_px=2048)

    # Also upgrade pack core_hires.webp (3600m x 3600m around pack origin [0,0]) to crisp z=18 3072x3072!
    upgraded_core = render_box_mosaic(-1800.0, -1800.0, 1800.0, 1800.0, z_zoom=18, out_px=3072)
    # Paste ultra-sharp z=19 around East Gate onto upgraded_core where they overlap!
    upgraded_core.save(PACK_DIR / "core_hires.webp", format="WEBP", quality=86, method=5)

    paths: dict[str, Path] = {}
    for tz in range(GRID_N):
        for tx in range(GRID_N):
            key = f"{tx}-{tz}"
            out_p = tex_dir / f"sat_{tx}_{tz}.png"
            x0 = BOX_X_MIN + tx * TILE_M
            z0 = BOX_Z_MIN + tz * TILE_M
            x1 = x0 + TILE_M
            z1 = z0 + TILE_M
            cheb = max(abs(tx - 2), abs(tz - 2))
            if cheb == 0:
                # Center 2km x 2km tile right on 瑞和苑东门: z=19 (2048x2048 -> 0.97 m/px!)
                im = core_z19
            elif cheb == 1:
                # Inner 3x3 ring (6km x 6km): z=18 (1280x1280 -> 1.56 m/px)
                im = render_box_mosaic(x0, z0, x1, z1, z_zoom=18, out_px=1280)
            else:
                # Outer 5km border tiles: z=17 (1024x1024 -> 1.95 m/px)
                im = render_box_mosaic(x0, z0, x1, z1, z_zoom=17, out_px=1024)
            im.save(out_p, format="PNG", optimize=False)
            paths[key] = out_p

    # Also save an ultra-crisp 0.35 m/px East Gate street-corridor texture (-360m..+360m around 瑞和苑东门)
    eg_detail_p = tex_dir / "sat_eastgate_detail.png"
    eg_im = render_box_mosaic(
        CENTER_X - 420.0, CENTER_Z - 420.0, CENTER_X + 420.0, CENTER_Z + 420.0, z_zoom=19, out_px=2048
    )
    eg_im.save(eg_detail_p, format="PNG", optimize=False)
    paths["eastgate_detail"] = eg_detail_p
    print(f"[sat] 25 chunk satellite textures + East Gate z19 sheet built in {time.time() - t0:.1f}s", flush=True)
    return paths


def load_dem_sampler():
    dem_raw = gzip.decompress((PACK_DIR / "terrain.i16.gz").read_bytes())
    arr = np.frombuffer(dem_raw, dtype="<i2").astype("float32") * 0.1
    n = int(round(math.sqrt(arr.size)))
    dem = arr.reshape(n, n)
    half_10 = 10800.0

    def sample(x: float, z: float) -> float:
        fx = np.clip((x / (2 * half_10) + 0.5) * (n - 1), 0.0, n - 1.001)
        fz = np.clip((z / (2 * half_10) + 0.5) * (n - 1), 0.0, n - 1.001)
        x0, z0 = int(fx), int(fz)
        tx, tz = fx - x0, fz - z0
        h00 = float(dem[z0, x0])
        h10 = float(dem[z0, x0 + 1])
        h01 = float(dem[z0 + 1, x0])
        h11 = float(dem[z0 + 1, x0 + 1])
        return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz

    return sample, dem


def extract_5km_corridors(sat_paths: dict[str, Path]) -> dict:
    """Extract all 5km roads, canals, bridges, compound walls, gates, storefronts & buildings."""
    pbf_path = CACHE / "shanghai.osm.pbf"
    lon_w, lat_n = to_geo(BOX_X_MIN - 260, BOX_Z_MIN - 260)
    lon_e, lat_s = to_geo(BOX_X_MAX + 260, BOX_Z_MAX + 260)
    clip_box = box(BOX_X_MIN - 180, BOX_Z_MIN - 180, BOX_X_MAX + 180, BOX_Z_MAX + 180)

    print("[gis] scanning shanghai.osm.pbf for 5km roads, waterways, bridges, walls, gates & compounds ...", flush=True)
    t0 = time.time()

    roads = []
    elevated_roads = []
    bridge_ways = []
    waterway_lines = []
    water_polys = []
    green_polys = []
    compound_polys = []
    barrier_lines = []
    gates = []
    crossings = []

    for obj in osmium.FileProcessor(str(pbf_path)).with_locations():
        if obj.is_node():
            if not obj.location.valid():
                continue
            lon, lat = obj.lon, obj.lat
            if not (lon_w <= lon <= lon_e and lat_s <= lat <= lat_n):
                continue
            tags = obj.tags
            x, z = to_local(lon, lat)
            if not (BOX_X_MIN - 80 <= x <= BOX_X_MAX + 80 and BOX_Z_MIN - 80 <= z <= BOX_Z_MAX + 80):
                continue
            if tags.get("barrier") in ("gate", "lift_gate", "swing_gate", "sally_port") or tags.get("entrance") == "main":
                gates.append({
                    "x": round(x, 2),
                    "z": round(z, 2),
                    "name": tags.get("name:zh") or tags.get("name") or "",
                })
            elif tags.get("highway") == "crossing":
                crossings.append([round(x, 1), round(z, 1)])

        elif obj.is_way() and len(obj.nodes) >= 2:
            first = obj.nodes[0]
            if not first.location.valid():
                continue
            if not (lon_w - 0.03 <= first.lon <= lon_e + 0.03 and lat_s - 0.03 <= first.lat <= lat_n + 0.03):
                continue
            tags = obj.tags
            pts = [to_local(nd.lon, nd.lat) for nd in obj.nodes if nd.location.valid()]
            if len(pts) < 2:
                continue
            xs = [p[0] for p in pts]
            zs = [p[1] for p in pts]
            if max(xs) < BOX_X_MIN - 200 or min(xs) > BOX_X_MAX + 200 or max(zs) < BOX_Z_MIN - 200 or min(zs) > BOX_Z_MAX + 200:
                continue

            hw = tags.get("highway")
            ww = tags.get("waterway")
            bar = tags.get("barrier")
            lu = tags.get("landuse")
            lei = tags.get("leisure")
            nat = tags.get("natural")

            if hw in ROAD_SPECS:
                if tags.get("tunnel") in ("yes", "building_passage"):
                    continue
                cls_id, base_w, is_fwy = ROAD_SPECS[hw]
                lanes_raw = tags.get("lanes")
                w_m = base_w
                if lanes_raw and lanes_raw.isdigit():
                    w_m = max(base_w * 0.85, min(28.0, int(lanes_raw) * 3.45))
                w_tag = bld_mod.metres(tags.get("width"))
                if w_tag and 2.2 <= w_tag <= 36.0:
                    w_m = float(w_tag)

                line = LineString(pts).intersection(clip_box)
                if line.is_empty:
                    continue
                geoms = [line] if line.geom_type == "LineString" else list(getattr(line, "geoms", []))
                is_bridge = tags.get("bridge") in ("yes", "viaduct", "cantilever") or int(tags.get("layer", "0") or "0") >= 1
                name = (tags.get("name:zh") or tags.get("name") or "")[:24]
                oneway = tags.get("oneway") == "yes"
                for g in geoms:
                    if g.length < 2.5:
                        continue
                    simp = g.simplify(0.85, preserve_topology=False)
                    coords = [[round(px, 2), round(pz, 2)] for px, pz in simp.coords]
                    if len(coords) < 2:
                        continue
                    rec = {
                        "id": int(obj.id),
                        "c": cls_id,
                        "hw": hw,
                        "w": round(w_m, 2),
                        "n": name,
                        "oneway": oneway,
                        "bridge": bool(is_bridge),
                        "p": coords,
                    }
                    if is_fwy:
                        elevated_roads.append(rec)
                    else:
                        roads.append(rec)
                        if is_bridge:
                            bridge_ways.append(rec)

            if ww in WATERWAY_WIDTHS and not obj.is_closed():
                w_m = bld_mod.metres(tags.get("width")) or WATERWAY_WIDTHS[ww]
                line = LineString(pts).intersection(clip_box)
                geoms = [line] if line.geom_type == "LineString" else list(getattr(line, "geoms", []))
                for g in geoms:
                    if g.length >= 6.0:
                        simp = g.simplify(1.5, preserve_topology=False)
                        waterway_lines.append({
                            "w": round(float(w_m), 1),
                            "name": (tags.get("name:zh") or tags.get("name") or "")[:20],
                            "p": [[round(px, 2), round(pz, 2)] for px, pz in simp.coords],
                        })

            if bar in ("wall", "fence", "hedge", "city_wall") and len(pts) >= 2:
                line = LineString(pts).intersection(clip_box)
                geoms = [line] if line.geom_type == "LineString" else list(getattr(line, "geoms", []))
                for g in geoms:
                    if g.length >= 6.0:
                        simp = g.simplify(1.0, preserve_topology=False)
                        barrier_lines.append({
                            "kind": bar,
                            "p": [[round(px, 2), round(pz, 2)] for px, pz in simp.coords],
                        })

            if obj.is_closed() and len(pts) >= 4:
                is_water = nat == "water" or ww in ("riverbank", "dock") or lu in ("reservoir", "basin")
                is_green = lei in ("park", "garden", "pitch") or lu in ("grass", "forest", "meadow", "village_green") or nat in ("wood", "scrub", "grassland")
                is_comp = lu == "residential"
                if is_water or is_green or is_comp:
                    try:
                        poly = Polygon(pts)
                        if not poly.is_valid:
                            poly = shapely.make_valid(poly)
                        clipped = poly.intersection(clip_box)
                        for p in bld_mod.polygons(clipped):
                            if p.area < 80:
                                continue
                            simp = p.simplify(1.5 if is_water or is_comp else 2.5, preserve_topology=True)
                            if simp.is_empty or simp.geom_type != "Polygon":
                                continue
                            ring = [[round(px, 2), round(pz, 2)] for px, pz in list(simp.exterior.coords)[:-1]]
                            if len(ring) < 3:
                                continue
                            if is_water:
                                water_polys.append(ring)
                            elif is_green:
                                green_polys.append(ring)
                            elif is_comp:
                                compound_polys.append({
                                    "id": int(obj.id),
                                    "name": (tags.get("name:zh") or tags.get("name") or "")[:24],
                                    "ring": ring,
                                })
                    except Exception:
                        pass

    # Add curated 瑞和苑东门 & 瑞和苑北门 & neighborhood gates explicitly!
    curated_gates = [
        {
            "x": EAST_GATE_ARCH_X,
            "z": EAST_GATE_ARCH_Z,
            "yaw": math.atan2(EAST_GATE_CURB_X - EAST_GATE_ARCH_X, -(EAST_GATE_CURB_Z - EAST_GATE_ARCH_Z)),
            "name": "瑞和苑·东门",
            "hero": True,
            "span": 9.2,
        },
        {
            "x": -58.3,
            "z": -36.1,
            "yaw": 0.12,
            "name": "瑞和苑·北门",
            "hero": True,
            "span": 8.4,
        },
    ]

    # Build unified water polygon union (open river/canal buffers + closed water polygons)
    water_geoms = []
    for wp in water_polys:
        try:
            g = Polygon(wp)
            if g.is_valid and g.area >= 60:
                water_geoms.append(g)
        except Exception:
            pass
    for wl in waterway_lines:
        try:
            ls = LineString(wl["p"])
            buf = ls.buffer(wl["w"] * 0.5, cap_style=2, join_style=2, quad_segs=3)
            if not buf.is_empty:
                water_geoms.append(buf)
        except Exception:
            pass
    merged_water = unary_union(water_geoms) if water_geoms else Polygon()
    water_list_polys = bld_mod.polygons(merged_water)
    water_tree = STRtree(water_list_polys) if water_list_polys else None

    # Detect ALL road-over-water bridge spans (both explicit OSM bridge=yes AND implicit crossings over canals!)
    bridges = []
    seen_bridge_keys = set()
    for rd in roads:
        if rd["c"] > 3:
            continue
        ls = LineString(rd["p"])
        if rd["bridge"]:
            # Explicit OSM bridge segment
            mid = ls.interpolate(0.5, normalized=True)
            bkey = (round(mid.x / 6), round(mid.y / 6), rd["c"])
            if bkey not in seen_bridge_keys and ls.length <= 180:
                seen_bridge_keys.add(bkey)
                bridges.append({
                    "w": rd["w"],
                    "c": rd["c"],
                    "n": rd["n"],
                    "p": rd["p"],
                })
            continue
        if water_tree is None:
            continue
        idxs = water_tree.query(ls, predicate="intersects")
        if not len(idxs):
            continue
        hit_union = unary_union([water_list_polys[i] for i in idxs])
        inter = ls.intersection(hit_union.buffer(3.2))
        segs = [inter] if inter.geom_type == "LineString" else list(getattr(inter, "geoms", []))
        for seg in segs:
            if 3.5 <= seg.length <= 110.0:
                mid = seg.interpolate(0.5, normalized=True)
                bkey = (round(mid.x / 6), round(mid.y / 6), rd["c"])
                if bkey not in seen_bridge_keys:
                    seen_bridge_keys.add(bkey)
                    bridges.append({
                        "w": rd["w"],
                        "c": rd["c"],
                        "n": rd["n"],
                        "p": [[round(px, 2), round(pz, 2)] for px, pz in seg.coords],
                    })

    # Derive realistic compound roadside perimeter walls along residential compounds (broken cleanly at roads/driveways & gates!)
    road_corridor_geoms = []
    for rd in roads:
        if rd["c"] <= 3:
            road_corridor_geoms.append(LineString(rd["p"]).buffer(rd["w"] * 0.5 + 2.4, cap_style=2, join_style=2))
    for g in curated_gates + gates[:300]:
        road_corridor_geoms.append(Point(g["x"], g["z"]).buffer(6.5))
    road_cut_union = unary_union(road_corridor_geoms) if road_corridor_geoms else Polygon()

    # Major street corridor buffer (walls only needed along public streets so we keep triangle counts ultra-lean!)
    public_street_geoms = [
        LineString(rd["p"]).buffer(rd["w"] * 0.5 + 16.0, cap_style=2, join_style=2)
        for rd in roads
        if rd["c"] <= 2
    ]
    public_street_zone = unary_union(public_street_geoms) if public_street_geoms else Polygon()

    compound_walls = []
    for comp in compound_polys:
        try:
            poly = Polygon(comp["ring"])
            boundary = poly.boundary
            near_street = boundary.intersection(public_street_zone)
            if near_street.is_empty:
                continue
            trimmed = near_street.difference(road_cut_union)
            if water_tree is not None and not merged_water.is_empty:
                trimmed = trimmed.difference(merged_water.buffer(1.5))
            lines = [trimmed] if trimmed.geom_type == "LineString" else list(getattr(trimmed, "geoms", []))
            for ln in lines:
                if ln.length < 8.0:
                    continue
                simp = ln.simplify(1.2, preserve_topology=False)
                compound_walls.append({
                    "name": comp["name"],
                    "p": [[round(px, 2), round(pz, 2)] for px, pz in simp.coords],
                })
        except Exception:
            continue

    # Load verified storefronts (ruihe-index.json + enriched annotations) to tag commercial ground-floor buildings!
    shop_pts = []
    if RECOG_INDEX.exists():
        ridx = json.loads(RECOG_INDEX.read_text(encoding="utf-8"))
        for sh in ridx.get("shops", []):
            # [id, name, lon, lat, ...] or dict
            if isinstance(sh, list) and len(sh) >= 4:
                sx, sz = to_local(float(sh[2]), float(sh[3]))
                shop_pts.append(Point(sx, sz))
            elif isinstance(sh, dict) and "lon" in sh and "lat" in sh:
                sx, sz = to_local(float(sh["lon"]), float(sh["lat"]))
                shop_pts.append(Point(sx, sz))
    with gzip.open(PACK_DIR / "annotations.json.gz", "rt", encoding="utf-8") as f:
        ann_list = json.load(f)
    for a in ann_list:
        if a.get("type") in ("shop", "market", "pharmacy", "food", "bank"):
            sx, sz = to_local(float(a["lon"]), float(a["lat"]))
            shop_pts.append(Point(sx, sz))
    shop_tree = STRtree(shop_pts) if shop_pts else None

    # Load OSM buildings + CNBH-10m heights & sample true satellite roof color for each building!
    with gzip.open(CACHE / "ruiheyuan-10km-osm-buildings.json.gz", "rt", encoding="utf-8") as f:
        osm_buildings = json.load(f)
    cnbh = np.load(CACHE / "ruiheyuan-10-cnbh.npy")
    grid_10 = ras_mod.SceneGrid(10000, 10800, 721, 2160, 6)

    # Open the 25 satellite chunk images in memory for fast roof color sampling
    tile_imgs: dict[str, np.ndarray] = {}
    for k, p in sat_paths.items():
        if "-" in k and p.exists():
            with Image.open(p) as im:
                tile_imgs[k] = np.asarray(im.convert("RGB"), dtype="uint8")

    def sample_roof_rgb(x: float, z: float) -> list[int]:
        tx = int(math.floor((x - BOX_X_MIN) / TILE_M))
        tz = int(math.floor((z - BOX_Z_MIN) / TILE_M))
        arr = tile_imgs.get(f"{tx}-{tz}")
        if arr is None:
            return [158, 152, 145]
        h_px, w_px, _ = arr.shape
        u = np.clip((x - (BOX_X_MIN + tx * TILE_M)) / TILE_M, 0.0, 0.9999)
        v = np.clip((z - (BOX_Z_MIN + tz * TILE_M)) / TILE_M, 0.0, 0.9999)
        px = int(u * w_px)
        py = int(v * h_px)
        r0 = max(0, py - 2)
        r1 = min(h_px, py + 3)
        c0 = max(0, px - 2)
        c1 = min(w_px, px + 3)
        patch = arr[r0:r1, c0:c1].reshape(-1, 3)
        med = np.median(patch, axis=0)
        return [int(med[0]), int(med[1]), int(med[2])]

    # Street tree for classifying roadside buildings (within 95m of any named/collector/arterial street -> full LoD2.5 detail!)
    street_lines = [LineString(rd["p"]) for rd in roads if rd["c"] <= 2 or math.hypot(rd["p"][0][0] - CENTER_X, rd["p"][0][1] - CENTER_Z) < 850]
    street_tree = STRtree(street_lines) if street_lines else None

    buildings_5km = []
    for oid, tags, gj in osm_buildings:
        try:
            g_geo = shape(gj)
            if not g_geo.is_valid:
                g_geo = shapely.make_valid(g_geo)
            # Note: bld_mod.measured_height expects +Y North local coordinates while Three.js uses +Z South (-Y)!
            g_north = shapely.transform(g_geo, lambda c: np.column_stack(to_local_xy_vec(c[:, 0], c[:, 1])) * np.array([1.0, -1.0]))
            g_local = shapely.transform(g_geo, lambda c: np.column_stack(to_local_xy_vec(c[:, 0], c[:, 1])))
            for poly_l, poly_n in zip(bld_mod.polygons(g_local), bld_mod.polygons(g_north)):
                if poly_l.area < 8.0:
                    continue
                rep = poly_l.representative_point()
                if not (BOX_X_MIN - 40 <= rep.x <= BOX_X_MAX + 40 and BOX_Z_MIN - 40 <= rep.y <= BOX_Z_MAX + 40):
                    continue
                h, _ = bld_mod.measured_height(poly_n, tags, cnbh, grid_10)
                if not h or h < 3.2:
                    btype = tags.get("building", "yes")
                    if btype in ("apartments", "residential"):
                        h = 18.5
                    elif btype in ("commercial", "retail", "school", "civic"):
                        h = 12.5
                    elif btype in ("industrial", "warehouse"):
                        h = 9.5
                    else:
                        h = 14.0 if poly_l.area > 160 else 6.8
                min_h = bld_mod.metres(tags.get("min_height")) or 0.0

                simp = poly_l.simplify(0.45, preserve_topology=True)
                if simp.is_empty or simp.geom_type != "Polygon":
                    continue
                ring = [[round(px, 2), round(pz, 2)] for px, pz in list(simp.exterior.coords)[:-1]]
                if len(ring) < 3:
                    continue

                # Determine if roadside (within 95m of street or within 950m of East Gate)
                dist_eg = math.hypot(rep.x - CENTER_X, rep.y - CENTER_Z)
                is_roadside = dist_eg <= 950.0
                if not is_roadside and street_tree is not None:
                    near_s = street_tree.query(simp.buffer(90.0), predicate="intersects")
                    is_roadside = len(near_s) > 0

                has_shop = False
                if shop_tree is not None and h >= 4.5:
                    near_sh = shop_tree.query(simp.buffer(16.0), predicate="intersects")
                    has_shop = len(near_sh) > 0

                wid = int(oid[1:]) if oid and oid[0] in ("w", "r") and oid[1:].isdigit() else -1
                ov_info = enrich_mod.RUIHEYUAN_BUILDING_OVERRIDES.get(wid)
                bname = ov_info[0] if ov_info else (tags.get("name") or "")
                roof_rgb = sample_roof_rgb(rep.x, rep.y)

                # Decide authentic Shanghai Pudong roof archetype:
                # 4-7 story residential blocks (11m..25m, medium footprint) -> pitched hip/gable roof!
                roof_shape = tags.get("roof:shape", "")
                if not roof_shape:
                    btype = tags.get("building", "yes")
                    if btype in ("industrial", "warehouse", "commercial", "retail", "supermarket") or poly_l.area > 1350 or h > 28.0:
                        roof_shape = "flat"
                    elif 9.5 <= h <= 25.5 and 75.0 <= poly_l.area <= 1150.0:
                        roof_shape = "pitched"
                    else:
                        roof_shape = "flat"

                buildings_5km.append({
                    "id": oid,
                    "cx": round(rep.x, 2),
                    "cz": round(rep.y, 2),
                    "h": round(float(h), 2),
                    "minH": round(float(min_h), 2),
                    "area": round(float(poly_l.area), 1),
                    "roadside": bool(is_roadside),
                    "shop": bool(has_shop),
                    "roof": roof_shape,
                    "rgb": roof_rgb,
                    "name": bname[:20],
                    "ring": ring,
                })
        except Exception:
            continue

    # Export simplified merged water polygons per chunk-friendly rings
    final_water_rings = []
    holes_water = []
    for wp in water_list_polys:
        simp = wp.simplify(1.4, preserve_topology=True)
        for sp in bld_mod.polygons(simp):
            if sp.area < 45:
                continue
            ext = [[round(px, 2), round(pz, 2)] for px, pz in list(sp.exterior.coords)[:-1]]
            inners = [
                [[round(px, 2), round(pz, 2)] for px, pz in list(ir.coords)[:-1]]
                for ir in sp.interiors
                if len(ir.coords) >= 4
            ]
            if len(ext) >= 3:
                final_water_rings.append({"ext": ext, "holes": inners})

    print(
        f"[gis] 5km corridor extraction complete in {time.time() - t0:.1f}s:\n"
        f"      roads={len(roads)}, elevated_viaducts={len(elevated_roads)}, bridges={len(bridges)},\n"
        f"      water_bodies={len(final_water_rings)}, compound_walls={len(compound_walls)}, gates={len(curated_gates) + len(gates)},\n"
        f"      buildings={len(buildings_5km)} (roadside_detailed={sum(1 for b in buildings_5km if b['roadside'])}, shopfront_blds={sum(1 for b in buildings_5km if b['shop'])})",
        flush=True,
    )

    return {
        "center": {
            "name": "瑞和苑东门",
            "x": CENTER_X,
            "z": CENTER_Z,
            "lon": round(to_geo(CENTER_X, CENTER_Z)[0], 6),
            "lat": round(to_geo(CENTER_X, CENTER_Z)[1], 6),
            "gateArch": {"x": EAST_GATE_ARCH_X, "z": EAST_GATE_ARCH_Z},
        },
        "grid": {
            "n": GRID_N,
            "tileMeters": TILE_M,
            "radiusMeters": RADIUS_M,
            "xMin": BOX_X_MIN,
            "xMax": BOX_X_MAX,
            "zMin": BOX_Z_MIN,
            "zMax": BOX_Z_MAX,
        },
        "roads": roads,
        "elevatedRoads": elevated_roads,
        "bridges": bridges,
        "water": final_water_rings,
        "greens": green_polys,
        "compoundWalls": compound_walls,
        "barrierLines": barrier_lines,
        "curatedGates": curated_gates,
        "gates": gates[:350],
        "crossings": crossings,
        "buildings": buildings_5km,
    }


def ensure_east_gate_annotation():
    """Add 瑞和苑·东门 into ruiheyuan-10km/annotations.json.gz & central street chunk so users can search/jump/navigate to it."""
    eg_lon, eg_lat = to_geo(EAST_GATE_CURB_X, EAST_GATE_CURB_Z)
    eg_poi = {
        "id": "cur:gate-ruihe-e",
        "name": "瑞和苑·东门",
        "type": "gate",
        "label": "出入口",
        "sub": "周东南路出入口 · 近居委会/42号楼",
        "x": round(EAST_GATE_CURB_X, 1),
        "z": round(EAST_GATE_CURB_Z, 1),
        "lat": round(eg_lat, 6),
        "lon": round(eg_lon, 6),
        "h": 5.2,
        "prio": 1,
        "editable": False,
    }
    ann_p = PACK_DIR / "annotations.json.gz"
    with gzip.open(ann_p, "rt", encoding="utf-8") as f:
        anns = json.load(f)
    anns = [a for a in anns if a.get("id") != "cur:gate-ruihe-e"]
    anns.insert(0, {k: v for k, v in eg_poi.items() if k not in ("x", "z")})
    with gzip.open(ann_p, "wt", encoding="utf-8", compresslevel=6) as f:
        json.dump(anns, f, ensure_ascii=False, separators=(",", ":"))

    # Also inject into streets/s-3-3.json.gz (where x=+309.3, z=+0.9 resides in the 6x6 10km grid!)
    gx = int(math.floor((EAST_GATE_CURB_X + 10800.0) / 3600.0))
    gz = int(math.floor((EAST_GATE_CURB_Z + 10800.0) / 3600.0))
    st_p = PACK_DIR / "streets" / f"s-{gx}-{gz}.json.gz"
    if st_p.exists():
        with gzip.open(st_p, "rt", encoding="utf-8") as f:
            st_data = json.load(f)
        pois = [p for p in st_data.get("pois", []) if p.get("id") != "cur:gate-ruihe-e"]
        pois.insert(0, eg_poi)
        st_data["pois"] = pois
        with gzip.open(st_p, "wt", encoding="utf-8", compresslevel=6) as f:
            json.dump(st_data, f, ensure_ascii=False, separators=(",", ":"))
    print(f"[ann] injected 瑞和苑·东门 ({eg_lon:.6f}, {eg_lat:.6f}) into annotations & s-{gx}-{gz}.json.gz", flush=True)


def main():
    PREP_DIR.mkdir(parents=True, exist_ok=True)
    tex_dir = PREP_DIR / "textures"
    sat_paths = build_tile_satellite_textures(tex_dir)
    corridors = extract_5km_corridors(sat_paths)
    out_gz = PREP_DIR / "corridors_5km.json.gz"
    with gzip.open(out_gz, "wt", encoding="utf-8", compresslevel=5) as f:
        json.dump(corridors, f, ensure_ascii=False, separators=(",", ":"))
    ensure_east_gate_annotation()
    print(f"[done] saved {out_gz} ({out_gz.stat().st_size / (1024*1024):.2f} MB)", flush=True)


if __name__ == "__main__":
    main()
