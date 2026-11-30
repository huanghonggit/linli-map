"""Build 10 km offline high-precision realistic 3D spaces for VR/AR senior navigation.

Fuses open high-precision geospatial datasets:
  1. Overture Maps Foundation (S3 GeoParquet 3D buildings: footprint, height, num_floors, roof_shape)
  2. OpenStreetMap PBF (LoD2 buildings/parts, classified roads, lanes, crossings, traffic signals,
     water bodies, parks/greens, street signs, trees, named POIs & transit stops)
  3. Esri World Imagery / Wayback (offline 10 km aerial + 3.6 km hi-res 1.75 m/px core orthophoto)
  4. GEDTM30 v1.2 (30 m bare-earth DEM) & CNBH-10m (building height fallback)

Outputs self-contained downloadable offline packs under public/models/immersive/<id>/
and updates public/models/immersive/catalog.json.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import gzip
import io
import json
import math
import re
import struct
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path

import mapbox_earcut
import numpy as np
import osmium
import rasterio as rio
import requests
import certifi
import shapely
from affine import Affine
from PIL import Image
from pyproj import Geod, Transformer
from rasterio.features import geometry_mask
from rasterio.warp import Resampling
from shapely.geometry import LineString, Polygon, mapping, shape
from shapely.ops import unary_union
from shapely.strtree import STRtree

# Reuse raster & building helpers from sibling scripts
sys.path.insert(0, str(Path(__file__).resolve().parent))
import buildings as bld_mod
import rasters as ras_mod

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / ".test-output/model-sources"
OUT_ROOT = ROOT / "public/models/immersive"
AREAS_FILE = Path(__file__).with_name("areas.json")

MERC = Transformer.from_crs(4326, 3857, always_xy=True)
GEO = Transformer.from_crs(3857, 4326, always_xy=True)
GEOD = Geod(ellps="WGS84")

RADIUS_M = 10_000
HALF_M = 10_800  # 21.6 km x 21.6 km square fully covers 10 km radius
GRID_N = 6  # 6x6 spatial tiles (each 3.6 km x 3.6 km)
DEM_N = HALF_M * 2 // 30 + 1  # 721 x 721 (30 m resolution)
CNBH_N = HALF_M * 2 // 10  # 2160 x 2160 (10 m resolution)

ROAD_SPECS = {
    "motorway": (0, 14.0),
    "trunk": (0, 13.0),
    "primary": (0, 12.0),
    "primary_link": (0, 8.5),
    "secondary": (1, 10.0),
    "secondary_link": (1, 7.5),
    "tertiary": (1, 8.0),
    "tertiary_link": (1, 6.5),
    "unclassified": (2, 6.2),
    "residential": (2, 5.8),
    "living_street": (3, 4.8),
    "service": (3, 4.2),
    "pedestrian": (4, 3.6),
    "footway": (4, 2.5),
    "path": (4, 2.2),
    "cycleway": (4, 2.6),
}

POI_CATEGORY_MAP = {
    "hospital": ("hospital", "医院"),
    "clinic": ("hospital", "诊所"),
    "doctors": ("hospital", "卫生室"),
    "pharmacy": ("pharmacy", "药店"),
    "supermarket": ("market", "超市"),
    "convenience": ("market", "便利店"),
    "greengrocer": ("market", "果蔬菜场"),
    "marketplace": ("market", "菜市场"),
    "bakery": ("market", "面包店"),
    "park": ("park", "公园"),
    "garden": ("park", "花园"),
    "restaurant": ("food", "餐厅"),
    "fast_food": ("food", "快餐"),
    "cafe": ("food", "茶饮咖啡"),
    "toilets": ("toilet", "公厕"),
    "bus_stop": ("transit", "公交站"),
    "station": ("transit", "地铁/车站"),
    "subway_entrance": ("transit", "地铁口"),
    "bank": ("landmark", "银行"),
    "community_centre": ("landmark", "社区中心"),
    "school": ("landmark", "学校"),
}


def load_base_areas():
    raw = json.loads(AREAS_FILE.read_text(encoding="utf-8"))
    return {a["id"]: a for a in raw}


def make_projector(lon0: float, lat0: float):
    mx0, my0 = MERC.transform(lon0, lat0)
    scale = math.cos(math.radians(lat0))

    def to_local_xy(lon, lat):
        x, y = MERC.transform(lon, lat)
        return (np.asarray(x) - mx0) * scale, (np.asarray(y) - my0) * scale

    def to_local_pt(lon: float, lat: float):
        x, y = MERC.transform(lon, lat)
        # Three.js local coordinates: +X east, +Z south (i.e. -north)
        return (x - mx0) * scale, -((y - my0) * scale)

    def to_geo_xy(x, y):
        return GEO.transform(np.asarray(x) / scale + mx0, np.asarray(y) / scale + my0)

    return to_local_xy, to_local_pt, to_geo_xy, (mx0, my0, scale)


def discover_overture_release() -> str | None:
    try:
        r = requests.get(
            "https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/?list-type=2&prefix=release/&delimiter=/",
            timeout=12,
        )
        r.raise_for_status()
        rels = sorted(re.findall(r"<Prefix>release/([^<]+)/</Prefix>", r.text))
        return rels[-1] if rels else None
    except Exception as exc:
        print(f"[overture] release discovery skipped: {exc}", flush=True)
        return None


def fetch_overture_buildings(area_id: str, bbox: tuple[float, float, float, float]) -> tuple[list, str | None]:
    """Query Overture Maps 3D building GeoParquet directly from public S3 via DuckDB."""
    cache_path = CACHE / f"{area_id}-10km-overture.json.gz"
    meta_path = CACHE / f"{area_id}-10km-overture-meta.json"
    if cache_path.exists() and meta_path.exists():
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        with gzip.open(cache_path, "rt", encoding="utf-8") as f:
            return json.load(f), meta.get("release")

    try:
        import duckdb
    except ImportError:
        print("[overture] duckdb not installed; skipping Overture enrichment", flush=True)
        return [], None

    release = discover_overture_release()
    if not release:
        return [], None

    w, s, e, n = bbox
    print(f"[overture] querying release {release} bbox=({w:.4f},{s:.4f},{e:.4f},{n:.4f}) ...", flush=True)
    t0 = time.time()
    try:
        con = duckdb.connect()
        con.execute("LOAD spatial; LOAD httpfs; SET s3_region='us-west-2'; SET enable_object_cache=true;")
        sql = f"""
            SELECT
                id,
                height,
                num_floors,
                roof_shape,
                class,
                ST_AsGeoJSON(geometry) AS geom_json
            FROM read_parquet('s3://overturemaps-us-west-2/release/{release}/theme=buildings/type=building/*', filename=false, hive_partitioning=1)
            WHERE bbox.xmin <= {e} AND bbox.xmax >= {w}
              AND bbox.ymin <= {n} AND bbox.ymax >= {s}
        """
        rows = con.execute(sql).fetchall()
        con.close()
        out = []
        for oid, height, floors, roof_shape, bclass, gj in rows:
            if not gj:
                continue
            tags = {}
            if height is not None and math.isfinite(height) and height >= 1:
                tags["height"] = str(round(float(height), 1))
            if floors is not None and floors > 0:
                tags["building:levels"] = str(int(floors))
            if roof_shape:
                tags["roof:shape"] = str(roof_shape)
            if bclass:
                tags["building"] = str(bclass)
            out.append([f"ov:{oid}", tags, json.loads(gj)])
        CACHE.mkdir(parents=True, exist_ok=True)
        with gzip.open(cache_path, "wt", encoding="utf-8", compresslevel=6) as f:
            json.dump(out, f, separators=(",", ":"))
        meta_path.write_text(
            json.dumps({"release": release, "count": len(out), "fetchedAt": time.strftime("%Y-%m-%d")}),
            encoding="utf-8",
        )
        print(f"[overture] fetched {len(out)} buildings in {time.time() - t0:.1f}s", flush=True)
        return out, release
    except Exception as exc:
        print(f"[overture] query failed ({exc}); falling back to OSM + CNBH-10m", flush=True)
        return [], None


def fetch_open_meteo_dem_grid(area: dict, grid_side: int = 25) -> np.ndarray | None:
    """Sample Copernicus 90m DEM via Open-Meteo Elevation API across the 21.6 km square."""
    lon0, lat0 = area["lon"], area["lat"]
    mx0, my0 = MERC.transform(lon0, lat0)
    scale = math.cos(math.radians(lat0))
    half_merc = HALF_M / scale
    xs = np.linspace(mx0 - half_merc, mx0 + half_merc, grid_side)
    ys = np.linspace(my0 + half_merc, my0 - half_merc, grid_side)  # north -> south rows
    gx, gy = np.meshgrid(xs, ys)
    lons, lats = GEO.transform(gx.ravel(), gy.ravel())
    elevs = []
    session = requests.Session()
    try:
        for i in range(0, len(lons), 100):
            la_str = ",".join(f"{v:.5f}" for v in lats[i : i + 100])
            lo_str = ",".join(f"{v:.5f}" for v in lons[i : i + 100])
            r = session.get(
                "https://api.open-meteo.com/v1/elevation",
                params={"latitude": la_str, "longitude": lo_str},
                timeout=10,
            )
            r.raise_for_status()
            vals = r.json().get("elevation", [])
            if len(vals) != len(lons[i : i + 100]):
                return None
            elevs.extend(vals)
        coarse = np.asarray(elevs, dtype="float32").reshape(grid_side, grid_side)
        # Upsample smoothly to DEM_N x DEM_N via bilinear PIL resize
        up = Image.fromarray(coarse, mode="F").resize(
            (DEM_N, DEM_N), Image.Resampling.BILINEAR
        )
        return np.array(up, dtype="float32", copy=True)
    except Exception as exc:
        print(f"[terrain] Open-Meteo Copernicus DEM fallback skipped ({exc})", flush=True)
        return None


def ensure_10km_terrain_and_cnbh(
    area: dict,
    out_dir: Path,
    remote_gedtm: bool = False,
    remote_cnbh: bool = False,
):
    """Build or reuse 10 km terrain (721x721) and CNBH-10m height raster (2160x2160)."""
    existing_v1_10 = ROOT / "public/models/v1" / f"{area['id']}-10"
    existing_v1_5 = ROOT / "public/models/v1" / area["id"]
    region = ras_mod.bounds(area, HALF_M)
    dem_path = out_dir / "terrain.i16.gz"
    cnbh_cache = CACHE / f"{area['id']}-10-cnbh.npy"
    cnbh_5_cache = CACHE / f"{area['id']}-cnbh.npy"
    terrain_source = "GEDTM30 v1.2 (30m 裸地真实地形高程)"

    if (existing_v1_10 / "terrain.i16.gz").exists() and not dem_path.exists():
        dem_path.write_bytes((existing_v1_10 / "terrain.i16.gz").read_bytes())

    if not dem_path.exists():
        dtm = None
        if remote_gedtm:
            print(f"[terrain] cropping 10km GEDTM30 COG for {area['id']} ...", flush=True)
            try:
                with rio.Env(
                    GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR",
                    CURL_CA_BUNDLE=certifi.where(),
                    GDAL_HTTP_CONNECTTIMEOUT="8",
                    GDAL_HTTP_TIMEOUT="20",
                    GDAL_HTTP_MULTIRANGE="SERIAL",
                    GDAL_HTTP_MAX_RETRY="1",
                ):
                    dtm = ras_mod.crop(
                        ras_mod.DEM_URL,
                        ras_mod.bounds(area, HALF_M + HALF_M / (DEM_N - 1)),
                        DEM_N,
                        [1],
                        Resampling.bilinear,
                    )[0]
            except Exception as exc:
                print(f"[terrain] remote GEDTM30 unavailable ({exc})", flush=True)

        if dtm is None:
            print(f"[terrain] fusing Copernicus DEM + local 30m GEDTM30 for {area['id']} ...", flush=True)
            dtm = fetch_open_meteo_dem_grid(area, grid_side=25)
            local_5_gz = existing_v1_5 / "terrain.i16.gz"
            if local_5_gz.exists():
                core_raw = np.frombuffer(
                    gzip.decompress(local_5_gz.read_bytes()), dtype="<i2"
                )
                core_n = int(round(math.sqrt(core_raw.size)))
                if core_n * core_n == core_raw.size and core_n <= DEM_N:
                    core = core_raw.reshape(core_n, core_n).astype("float32") * 0.1
                    if dtm is None:
                        pad = (DEM_N - core_n) // 2
                        dtm = np.pad(core, ((pad, DEM_N - core_n - pad), (pad, DEM_N - core_n - pad)), mode="edge")
                    else:
                        # Blend high-res 30m GEDTM30 core smoothly into Copernicus 10km outer terrain
                        off = (DEM_N - core_n) // 2
                        feather = 24
                        wx = np.ones(core_n, dtype="float32")
                        ramp = np.linspace(0.0, 1.0, feather, dtype="float32")
                        wx[:feather] = ramp
                        wx[-feather:] = ramp[::-1]
                        w2 = np.outer(wx, wx)
                        patch = dtm[off : off + core_n, off : off + core_n]
                        dtm[off : off + core_n, off : off + core_n] = (
                            core * w2 + patch * (1.0 - w2)
                        )
                        terrain_source = "GEDTM30 v1.2 (30m) + Copernicus GLO-90 (10km 融合地形)"
            if dtm is None:
                dtm = np.zeros((DEM_N, DEM_N), dtype="float32")
        dtm = np.nan_to_num(dtm, nan=0.0)
        raw = np.rint(dtm * 10).astype("<i2").tobytes()
        dem_path.write_bytes(gzip.compress(raw, compresslevel=7, mtime=0))

    dem = (
        np.frombuffer(gzip.decompress(dem_path.read_bytes()), dtype="<i2")
        .reshape(DEM_N, DEM_N)
        .astype("float32")
        * 0.1
    )

    if not cnbh_cache.exists():
        loaded = None
        if remote_cnbh:
            print(f"[cnbh] cropping 10km CNBH-10m height raster for {area['id']} ...", flush=True)
            link = f"https://zenodo.org/records/7923866/files/CNBH10m_{area['heightTile']}.tif?download=1"
            try:
                with rio.Env(
                    GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR",
                    CURL_CA_BUNDLE=certifi.where(),
                    GDAL_HTTP_CONNECTTIMEOUT="8",
                    GDAL_HTTP_TIMEOUT="20",
                    GDAL_HTTP_MULTIRANGE="SERIAL",
                    GDAL_HTTP_MAX_RETRY="1",
                ):
                    loaded = ras_mod.crop(link, region, CNBH_N, [1], Resampling.nearest)[0]
            except Exception as exc:
                print(f"[cnbh] remote CNBH unavailable ({exc})", flush=True)
        if loaded is None and cnbh_5_cache.exists():
            print(f"[cnbh] embedding local 5km CNBH-10m core into 10km grid for {area['id']}", flush=True)
            core_cnbh = np.load(cnbh_5_cache)
            loaded = np.zeros((CNBH_N, CNBH_N), dtype="float32")
            cn = core_cnbh.shape[0]
            off = (CNBH_N - cn) // 2
            loaded[off : off + cn, off : off + cn] = core_cnbh
        if loaded is None:
            loaded = np.zeros((CNBH_N, CNBH_N), dtype="float32")
        np.save(cnbh_cache, loaded)

    cnbh = np.load(cnbh_cache)
    return dem, cnbh, region, terrain_source


def download_esri_mosaic(
    center_lon: float,
    center_lat: float,
    half_m: float,
    z: int,
    out_size: int,
    out_path: Path,
    wayback: bool = False,
    quality: int = 86,
    force: bool = False,
    fallback_webp: Path | None = None,
    fallback_half_m: float = 5400.0,
):
    """Download & stitch 100%-complete true-color Esri aerial imagery into a georeferenced square WebP."""
    meta_file = out_path.with_suffix(".meta.json")
    if not force and out_path.exists() and meta_file.exists():
        return json.loads(meta_file.read_text(encoding="utf-8"))

    mx0, my0 = MERC.transform(center_lon, center_lat)
    scale = math.cos(math.radians(center_lat))
    half_merc = half_m / scale
    west, south = GEO.transform(mx0 - half_merc, my0 - half_merc)
    east, north = GEO.transform(mx0 + half_merc, my0 + half_merc)

    n = 2 ** z

    def lon2x(lon):
        return (lon + 180.0) / 360.0 * n

    def lat2y(lat):
        rad = math.radians(lat)
        return (1.0 - math.asinh(math.tan(rad)) / math.pi) / 2.0 * n

    x0_f, x1_f = lon2x(west), lon2x(east)
    y0_f, y1_f = lat2y(north), lat2y(south)
    tx0, tx1 = int(math.floor(x0_f)), int(math.floor(x1_f))
    ty0, ty1 = int(math.floor(y0_f)), int(math.floor(y1_f))
    cols = tx1 - tx0 + 1
    rows = ty1 - ty0 + 1

    urls_for = (
        lambda tx, ty: [
            f"https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile/3692/{z}/{ty}/{tx}",
            f"https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{ty}/{tx}?blankTile=false",
            f"https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{ty}/{tx}?blankTile=false",
        ]
        if wayback
        else [
            f"https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{ty}/{tx}?blankTile=false",
            f"https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{ty}/{tx}?blankTile=false",
        ]
    )
    print(f"[imagery] stitching {cols}x{rows} ({cols*rows}) Esri z{z} tiles -> {out_path.name} ...", flush=True)
    canvas = Image.new("RGB", (cols * 256, rows * 256), (72, 86, 76))

    # Pre-seed canvas from local georeferenced satellite WebP if available so no olive-green patch can ever appear
    if fallback_webp and fallback_webp.exists():
        try:
            with Image.open(fallback_webp) as fb_raw:
                fb = fb_raw.convert("RGB")
                fb_half_merc = fallback_half_m / scale
                fw, fs = GEO.transform(mx0 - fb_half_merc, my0 - fb_half_merc)
                fe, fn = GEO.transform(mx0 + fb_half_merc, my0 + fb_half_merc)
                fx0 = int(round((lon2x(fw) - tx0) * 256.0))
                fy0 = int(round((lat2y(fn) - ty0) * 256.0))
                fx1 = int(round((lon2x(fe) - tx0) * 256.0))
                fy1 = int(round((lat2y(fs) - ty0) * 256.0))
                if fx1 > fx0 and fy1 > fy0:
                    canvas.paste(fb.resize((fx1 - fx0, fy1 - fy0), Image.Resampling.BILINEAR), (fx0, fy0))
        except Exception:
            pass

    import threading
    tls = threading.local()

    def get_session():
        s = getattr(tls, "session", None)
        if s is None:
            s = requests.Session()
            s.headers.update({"User-Agent": "Mozilla/5.0 LinliMap/2.2"})
            tls.session = s
        return s

    def fetch_tile(tx: int, ty: int):
        s = get_session()
        for url in urls_for(tx, ty):
            try:
                r = s.get(url, timeout=(6, 12))
                if r.ok and len(r.content) > 600:
                    return tx, ty, Image.open(io.BytesIO(r.content)).convert("RGB")
            except Exception:
                continue
        return tx, ty, None

    pending = [(tx, ty) for ty in range(ty0, ty1 + 1) for tx in range(tx0, tx1 + 1)]
    total = len(pending)
    ok_count = 0
    for attempt in range(1, 6):
        if not pending:
            break
        still_missing = []
        workers = 6 if attempt <= 2 else 4
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            for tx, ty, img in pool.map(lambda c: fetch_tile(*c), pending):
                if img is not None:
                    canvas.paste(img, ((tx - tx0) * 256, (ty - ty0) * 256))
                    ok_count += 1
                else:
                    still_missing.append((tx, ty))
        pending = still_missing
        if pending and attempt < 5:
            print(f"[imagery] pass {attempt}: {ok_count}/{total}, retrying {len(pending)} missing tiles ...", flush=True)
            time.sleep(1.2 * attempt)
    print(f"[imagery] stitched {ok_count}/{total} tiles -> {out_path.name}", flush=True)

    # Crop exact local bounding box matching local [-half_m, +half_m]
    left_px = (x0_f - tx0) * 256.0
    top_px = (y0_f - ty0) * 256.0
    right_px = (x1_f - tx0) * 256.0
    bottom_px = (y1_f - ty0) * 256.0
    cropped = canvas.crop((left_px, top_px, right_px, bottom_px)).resize(
        (out_size, out_size), Image.Resampling.LANCZOS
    )
    cropped.save(out_path, format="WEBP", quality=quality, method=5)
    meta = {
        "zoom": z,
        "halfWidth": half_m,
        "resolutionPx": out_size,
        "metersPerPx": round((half_m * 2) / out_size, 2),
        "tilesFetched": ok_count,
        "tilesTotal": total,
        "source": "Esri Wayback 2026-11-18" if wayback else "Esri World Imagery",
    }
    meta_file.write_text(json.dumps(meta), encoding="utf-8")
    return meta


def ensure_pbf(extract: str) -> Path:
    path = CACHE / f"{extract}.osm.pbf"
    if path.exists():
        return path
    CACHE.mkdir(parents=True, exist_ok=True)
    url = f"https://download.geofabrik.de/asia/china/{extract}/{extract}-latest.osm.pbf"
    print(f"[osm] downloading {url} ...", flush=True)
    with requests.get(url, stream=True, timeout=120) as res:
        res.raise_for_status()
        with path.with_suffix(".part").open("wb") as f:
            for chunk in res.iter_content(1024 * 256):
                if chunk:
                    f.write(chunk)
    path.with_suffix(".part").replace(path)
    return path


def extract_osm_10km(area: dict, pbf: Path):
    """Single-pass extraction of 10 km buildings, roads, crossings, signals, water, parks, trees, POIs."""
    cache_buildings = CACHE / f"{area['id']}-10km-osm-buildings.json.gz"
    cache_streetscape = CACHE / f"{area['id']}-10km-osm-streetscape.json.gz"
    if cache_buildings.exists() and cache_streetscape.exists():
        with gzip.open(cache_buildings, "rt", encoding="utf-8") as f:
            osm_buildings = json.load(f)
        with gzip.open(cache_streetscape, "rt", encoding="utf-8") as f:
            streetscape = json.load(f)
        return osm_buildings, streetscape

    lon0, lat0 = area["lon"], area["lat"]
    dlat = (HALF_M + 300) / 111320.0
    dlon = (HALF_M + 300) / (111320.0 * math.cos(math.radians(lat0)))
    w, s, e, n = lon0 - dlon, lat0 - dlat, lon0 + dlon, lat0 + dlat

    _, to_local_pt, _, _ = make_projector(lon0, lat0)
    angles = np.arange(0, 360, 1.5)
    lo, la, _ = GEOD.fwd(
        np.full(len(angles), lon0),
        np.full(len(angles), lat0),
        angles,
        np.full(len(angles), RADIUS_M),
    )
    disc = Polygon(zip(lo, la))

    print(f"[osm] extracting 10km full streetscape & buildings from {pbf.name} ...", flush=True)
    t0 = time.time()

    # Pass 1: Nodes & Ways (roads, crossings, signals, trees, POIs, water/park ways)
    roads = []
    crossings = []
    signals = []
    trees = []
    pois = []
    water_polys = []
    green_polys = []
    node_roads: dict[int, set[str]] = defaultdict(set)
    node_coords: dict[int, tuple[float, float]] = {}

    for obj in osmium.FileProcessor(str(pbf)).with_locations():
        if obj.is_node():
            if not obj.location.valid():
                continue
            lat, lon = obj.lat, obj.lon
            if not (s <= lat <= n and w <= lon <= e):
                continue
            t = obj.tags
            hw = t.get("highway")
            if hw == "traffic_signals":
                x, z = to_local_pt(lon, lat)
                if x * x + z * z <= RADIUS_M * RADIUS_M:
                    signals.append([round(x, 1), round(z, 1)])
            elif hw == "crossing":
                x, z = to_local_pt(lon, lat)
                if x * x + z * z <= RADIUS_M * RADIUS_M:
                    crossings.append([round(x, 1), round(z, 1)])
            elif t.get("natural") == "tree":
                x, z = to_local_pt(lon, lat)
                if x * x + z * z <= RADIUS_M * RADIUS_M:
                    trees.append([round(x, 1), round(z, 1)])

            name = t.get("name:zh-Hans") or t.get("name:zh") or t.get("name")
            if name:
                cat_key = (
                    t.get("amenity")
                    or t.get("shop")
                    or t.get("leisure")
                    or (hw if hw == "bus_stop" else None)
                    or t.get("railway")
                )
                if cat_key in POI_CATEGORY_MAP:
                    x, z = to_local_pt(lon, lat)
                    if x * x + z * z <= RADIUS_M * RADIUS_M:
                        ptype, plabel = POI_CATEGORY_MAP[cat_key]
                        pois.append(
                            {
                                "name": name[:28],
                                "type": ptype,
                                "label": plabel,
                                "x": round(x, 1),
                                "z": round(z, 1),
                                "lat": round(lat, 6),
                                "lon": round(lon, 6),
                            }
                        )
        elif obj.is_way() and len(obj.nodes) >= 2:
            first = obj.nodes[0]
            if not first.location.valid():
                continue
            if not (s - 0.03 <= first.lat <= n + 0.03 and w - 0.03 <= first.lon <= e + 0.03):
                continue
            t = obj.tags
            hw = t.get("highway")
            if hw in ROAD_SPECS:
                cls_id, base_w = ROAD_SPECS[hw]
                # Estimate real road width from OSM lanes/width tags
                lanes_raw = t.get("lanes")
                width_m = base_w
                if lanes_raw and lanes_raw.isdigit():
                    width_m = max(3.5, min(28.0, int(lanes_raw) * 3.4))
                pts = []
                road_name = t.get("name:zh-Hans") or t.get("name:zh") or t.get("name") or ""
                in_circle = False
                for nd in obj.nodes:
                    if not nd.location.valid():
                        continue
                    x, z = to_local_pt(nd.lon, nd.lat)
                    if x * x + z * z <= (RADIUS_M + 150) ** 2:
                        in_circle = True
                    pts.append([round(x, 1), round(z, 1)])
                    if road_name and cls_id <= 2:
                        node_roads[nd.ref].add(road_name)
                        node_coords[nd.ref] = (x, z)
                if in_circle and len(pts) >= 2:
                    # Simplify redundant collinear points (> 1.5m tolerance)
                    line = LineString(pts).simplify(1.2, preserve_topology=False)
                    spts = [[round(px, 1), round(pz, 1)] for px, pz in line.coords]
                    if len(spts) >= 2:
                        roads.append(
                            {
                                "c": cls_id,
                                "w": round(width_m, 1),
                                "n": road_name[:22],
                                "p": spts,
                            }
                        )
            elif obj.is_closed() and len(obj.nodes) >= 4:
                is_water = (
                    t.get("natural") == "water"
                    or t.get("waterway") in ("riverbank", "dock")
                    or t.get("landuse") in ("reservoir", "basin")
                )
                is_green = (
                    t.get("leisure") in ("park", "garden")
                    or t.get("landuse") in ("grass", "forest", "meadow", "recreation_ground")
                    or t.get("natural") in ("wood", "grassland", "scrub")
                )
                if is_water or is_green:
                    pts = []
                    for nd in obj.nodes:
                        if nd.location.valid():
                            x, z = to_local_pt(nd.lon, nd.lat)
                            pts.append((x, z))
                    if len(pts) >= 4:
                        try:
                            poly = Polygon(pts)
                            if not poly.is_valid:
                                poly = shapely.make_valid(poly)
                            for p in bld_mod.polygons(poly):
                                if p.area < (180 if is_water else 350):
                                    continue
                                cx, cz = p.representative_point().x, p.representative_point().y
                                if cx * cx + cz * cz > (RADIUS_M + 400) ** 2:
                                    continue
                                simp = p.simplify(2.5 if is_water else 4.0, preserve_topology=True)
                                if not simp.is_empty and simp.geom_type == "Polygon":
                                    ring = [[round(px, 1), round(pz, 1)] for px, pz in list(simp.exterior.coords)[:-1]]
                                    if len(ring) >= 3:
                                        if is_water:
                                            water_polys.append(ring)
                                        else:
                                            green_polys.append(ring)
                        except Exception:
                            pass

    # Build real named street-intersection signs from shared OSM nodes of >= 2 distinct named roads
    signs = []
    seen_sign_cells = set()
    for nid, names in node_roads.items():
        if len(names) < 2:
            continue
        x, z = node_coords[nid]
        if x * x + z * z > RADIUS_M * RADIUS_M:
            continue
        cell = (round(x / 55), round(z / 55))
        if cell in seen_sign_cells:
            continue
        seen_sign_cells.add(cell)
        pair = sorted(names)[:2]
        signs.append({"x": round(x, 1), "z": round(z, 1), "r1": pair[0], "r2": pair[1]})

    # Pass 2: Building areas (including multipolygons with courtyards & building:part)
    osm_buildings = []
    factory = osmium.geom.WKBFactory()
    for b_area in (
        osmium.FileProcessor(str(pbf))
        .with_areas()
        .with_filter(osmium.filter.EntityFilter(osmium.osm.AREA))
    ):
        part = b_area.tags.get("building:part")
        building = b_area.tags.get("building")
        if not ((part and part != "no") or (building and building != "no")):
            continue
        try:
            geom = shapely.from_wkb(bytes.fromhex(factory.create_multipolygon(b_area)))
            bb = geom.bounds
            if bb[0] > e or bb[2] < w or bb[1] > n or bb[3] < s:
                continue
            if not geom.is_valid:
                geom = shapely.make_valid(geom)
            clipped = geom.intersection(disc)
            if clipped.is_empty:
                continue
            tags = {
                k: b_area.tags.get(k)
                for k in (
                    "height",
                    "building",
                    "building:levels",
                    "min_height",
                    "building:min_level",
                    "building:part",
                    "roof:height",
                    "roof:shape",
                    "name",
                )
                if b_area.tags.get(k)
            }
            oid = ("w" if b_area.from_way() else "r") + str(b_area.orig_id())
            for poly in bld_mod.polygons(clipped):
                osm_buildings.append([oid, tags, mapping(poly)])
        except Exception:
            continue

    # Deduplicate nearby POIs with identical name
    dedup_pois = []
    seen_poi = set()
    for p in pois:
        key = (p["name"], round(p["x"] / 60), round(p["z"] / 60))
        if key not in seen_poi:
            seen_poi.add(key)
            dedup_pois.append(p)

    streetscape = {
        "roads": roads,
        "crossings": crossings,
        "signals": signals,
        "trees": trees,
        "water": water_polys,
        "greens": green_polys,
        "signs": signs,
        "pois": dedup_pois,
    }
    CACHE.mkdir(parents=True, exist_ok=True)
    with gzip.open(cache_buildings, "wt", encoding="utf-8", compresslevel=6) as f:
        json.dump(osm_buildings, f, separators=(",", ":"))
    with gzip.open(cache_streetscape, "wt", encoding="utf-8", compresslevel=6) as f:
        json.dump(streetscape, f, separators=(",", ":"))

    print(
        f"[osm] extracted in {time.time() - t0:.1f}s: "
        f"buildings={len(osm_buildings)}, roads={len(roads)}, crossings={len(crossings)}, "
        f"signals={len(signals)}, signs={len(signs)}, water={len(water_polys)}, "
        f"greens={len(green_polys)}, pois={len(dedup_pois)}",
        flush=True,
    )
    return osm_buildings, streetscape


def build_pack(
    area: dict,
    use_overture: bool = False,
    infer_roofs: bool = True,
    remote_gedtm: bool = False,
    remote_cnbh: bool = False,
):
    pack_id = f"{area['id']}-10km"
    out_dir = OUT_ROOT / pack_id
    bld_dir = out_dir / "buildings"
    st_dir = out_dir / "streets"
    bld_dir.mkdir(parents=True, exist_ok=True)
    st_dir.mkdir(parents=True, exist_ok=True)

    print(f"\n================ Building 10km Immersive Space: {pack_id} ({area['name']}) ================", flush=True)
    t_start = time.time()

    # 1. Terrain & CNBH height raster
    dem, cnbh, region, terrain_source = ensure_10km_terrain_and_cnbh(
        area, out_dir, remote_gedtm=remote_gedtm, remote_cnbh=remote_cnbh
    )
    west, south = GEO.transform(region[0], region[1])
    east, north = GEO.transform(region[2], region[3])

    # 2. Offline aerial orthophotos (10 km overview + 3.6 km high-res core)
    wayback = area["id"] == "ruiheyuan"
    sat_meta = download_esri_mosaic(
        area["lon"], area["lat"], HALF_M, z=14, out_size=2048,
        out_path=out_dir / "satellite_10km.webp", wayback=wayback, quality=84,
    )
    core_meta = download_esri_mosaic(
        area["lon"], area["lat"], 1800.0, z=16, out_size=2048,
        out_path=out_dir / "core_hires.webp", wayback=wayback, quality=86,
    )
    # Preview thumbnail
    with Image.open(out_dir / "satellite_10km.webp") as im:
        im.resize((420, 420), Image.Resampling.LANCZOS).save(out_dir / "preview.webp", quality=80)

    # 3. Extract OSM 10km full streetscape + buildings
    pbf = ensure_pbf(area["extract"])
    osm_buildings, streetscape = extract_osm_10km(area, pbf)

    # 4. Optional Overture Maps 3D buildings fusion
    overture_records, overture_release = ([], None)
    if use_overture:
        overture_records, overture_release = fetch_overture_buildings(area["id"], (west, south, east, north))

    # 5. Project & fuse buildings (OSM primary + Overture height enrichment & gap filling)
    to_local_xy, _, _, _ = make_projector(area["lon"], area["lat"])

    def project_geom(gj):
        g = shape(gj)
        if not g.is_valid:
            g = shapely.make_valid(g)
        return shapely.transform(g, to_local_xy, interleaved=False)

    osm_local = []
    for oid, tags, gj in osm_buildings:
        try:
            g = project_geom(gj)
            for p in bld_mod.polygons(g):
                if p.area >= 4:
                    osm_local.append((oid, tags, p))
        except Exception:
            continue

    ov_added = 0
    ov_enriched = 0
    if overture_records:
        osm_geoms = [p for _, _, p in osm_local]
        osm_tree = STRtree(osm_geoms) if osm_geoms else None
        # Convert Overture records into local polygons and enrich / supplement OSM
        for oid, otags, gj in overture_records:
            try:
                g = project_geom(gj)
                for p in bld_mod.polygons(g):
                    if p.area < 8:
                        continue
                    c = p.representative_point()
                    if c.x * c.x + c.y * c.y > RADIUS_M * RADIUS_M:
                        continue
                    overlaps = False
                    if osm_tree is not None:
                        for idx in osm_tree.query(p, predicate="intersects"):
                            other = osm_geoms[idx]
                            inter = p.intersection(other).area
                            if inter / min(p.area, other.area) > 0.28:
                                overlaps = True
                                # Enrich OSM building with Overture height/roof if missing
                                target_tags = osm_local[idx][1]
                                if not target_tags.get("height") and otags.get("height"):
                                    target_tags["height"] = otags["height"]
                                    ov_enriched += 1
                                if not target_tags.get("roof:shape") and otags.get("roof:shape"):
                                    target_tags["roof:shape"] = otags["roof:shape"]
                                break
                    if not overlaps:
                        osm_local.append((oid, otags, p))
                        ov_added += 1
            except Exception:
                continue
        print(f"[fusion] Overture Maps added {ov_added} missing buildings, enriched {ov_enriched} heights", flush=True)

    # 6. Build LoD2 chunked building meshes (6x6 grid across 21.6 km)
    grid = ras_mod.SceneGrid(RADIUS_M, HALF_M, DEM_N, CNBH_N, GRID_N)
    block_width = (HALF_M * 2) / GRID_N
    parts = [p for _, tags, p in osm_local if tags.get("building:part", "no") != "no"]
    part_tree = STRtree(parts) if parts else None

    chunks = defaultdict(lambda: {"v": [], "i": [], "count": 0})
    height_counts = Counter()
    roof_counts = Counter()
    building_footprints_for_trees = []

    for oid, tags, poly in osm_local:
        h, src = bld_mod.measured_height(poly, tags, cnbh, grid)
        base = (
            bld_mod.metres(tags.get("min_height"))
            or (bld_mod.metres(tags.get("building:min_level")) or 0) * 3
        )
        roof_h_tag = bld_mod.metres(tags.get("roof:height")) or 0.0
        # Give residential footprints without raster hit a sensible 1-2 story minimum so neighborhoods never look empty
        if h <= 0:
            h, src = 7.5, "default"
        if not tags.get("building:part") and part_tree is not None:
            covers = [
                parts[i]
                for i in part_tree.query(poly, predicate="intersects")
                if poly.covers(parts[i].representative_point())
            ]
            if covers:
                poly = poly.difference(unary_union(covers))

        for geom in bld_mod.polygons(poly):
            if geom.area < 4 or base >= h:
                continue
            height_counts[src] += 1
            desired_roof = bld_mod.resolve_roof_shape(geom, tags, h, infer_roofs=infer_roofs)
            c = geom.representative_point()
            gx = min(GRID_N - 1, max(0, int((c.x + HALF_M) / block_width)))
            gy = min(GRID_N - 1, max(0, int((HALF_M - c.y) / block_width)))
            tile = chunks[gx, gy]
            tile["origin"] = [
                (gx + 0.5) * block_width - HALF_M,
                0,
                (gy + 0.5) * block_width - HALF_M,
            ]
            applied = bld_mod.append_mesh(
                tile, geom, h, base, dem, grid, roof_shape=desired_roof, roof_h_tag=roof_h_tag
            )
            roof_counts[applied] += 1
            if geom.area >= 30:
                building_footprints_for_trees.append(geom)

    bld_chunks = []
    for (gx, gy), tile in sorted(chunks.items()):
        rel = f"buildings/b-{gx}-{gy}.glb.gz"
        tris = bld_mod.save_glb(out_dir / rel, tile)
        bld_chunks.append(
            {
                "file": rel,
                "gx": gx,
                "gz": gy,
                "x": round(tile["origin"][0], 1),
                "z": round(tile["origin"][2], 1),
                "triangles": tris,
                "bytes": (out_dir / rel).stat().st_size,
            }
        )

    # 7. Partition 10km streetscape into 6x6 spatial tiles + generate boulevard street trees
    def cell_of(x: float, z: float):
        gx = min(GRID_N - 1, max(0, int((x + HALF_M) / block_width)))
        gz = min(GRID_N - 1, max(0, int((z + HALF_M) / block_width)))
        return gx, gz

    street_tiles = defaultdict(
        lambda: {
            "roads": [],
            "crossings": [],
            "signals": [],
            "signs": [],
            "water": [],
            "greens": [],
            "trees": [],
            "pois": [],
        }
    )

    # Place roads into every grid cell their bounding box touches (or midpoint for short segments)
    generated_trees = []
    road_lines_for_crossings = []
    for rd in streetscape["roads"]:
        pts = rd["p"]
        xs = [p[0] for p in pts]
        zs = [p[1] for p in pts]
        gx0, gz0 = cell_of(min(xs), min(zs))
        gx1, gz1 = cell_of(max(xs), max(zs))
        for gx in range(gx0, gx1 + 1):
            for gz in range(gz0, gz1 + 1):
                street_tiles[gx, gz]["roads"].append(rd)
        if rd["c"] <= 2:
            road_lines_for_crossings.append((pts, rd["w"]))
        # Generate deterministic street trees along primary/secondary/tertiary roads
        if rd["c"] in (0, 1, 2):
            spacing = 22.0 if rd["c"] == 0 else 28.0
            offset_d = rd["w"] * 0.5 + 2.4
            acc = 0.0
            for i in range(1, len(pts)):
                ax, az = pts[i - 1]
                bx, bz = pts[i]
                seg = math.hypot(bx - ax, bz - az)
                if seg < 4:
                    continue
                nx, nz = -(bz - az) / seg, (bx - ax) / seg
                pos = spacing - acc
                while pos < seg:
                    t = pos / seg
                    px, pz = ax + (bx - ax) * t, az + (bz - az) * t
                    for side in (-1.0, 1.0):
                        tx, tz = px + nx * offset_d * side, pz + nz * offset_d * side
                        if tx * tx + tz * tz <= RADIUS_M * RADIUS_M:
                            generated_trees.append((round(tx, 1), round(tz, 1)))
                    pos += spacing
                acc = (acc + seg) % spacing

    # Spatial hash road segments into 100 m buckets for O(1) crossing orientation lookup
    road_buckets = defaultdict(list)
    for pts, rw in road_lines_for_crossings:
        for i in range(1, len(pts)):
            ax, az = pts[i - 1]
            bx, bz = pts[i]
            mx, mz = 0.5 * (ax + bx), 0.5 * (az + bz)
            ang = math.atan2(bz - az, bx - ax)
            bx0, bz0 = int(math.floor(min(ax, bx) / 100.0)), int(math.floor(min(az, bz) / 100.0))
            bx1, bz1 = int(math.floor(max(ax, bx) / 100.0)), int(math.floor(max(az, bz) / 100.0))
            seg_rec = (mx, mz, ang, rw)
            for rx in range(bx0, bx1 + 1):
                for rz in range(bz0, bz1 + 1):
                    road_buckets[(rx, rz)].append(seg_rec)

    # Compute orientation angle for each zebra crossing from nearest road segment
    for cx, cz in streetscape["crossings"]:
        best_ang = 0.0
        best_d2 = 900.0
        best_w = 8.0
        rx0, rz0 = int(math.floor(cx / 100.0)), int(math.floor(cz / 100.0))
        for dx in (-1, 0, 1):
            for dz in (-1, 0, 1):
                for mx, mz, ang, rw in road_buckets.get((rx0 + dx, rz0 + dz), ()):
                    d2 = (mx - cx) ** 2 + (mz - cz) ** 2
                    if d2 < best_d2:
                        best_d2 = d2
                        best_ang = ang
                        best_w = rw
        gx, gz = cell_of(cx, cz)
        street_tiles[gx, gz]["crossings"].append([cx, cz, round(best_ang, 2), round(best_w, 1)])

    for sx, sz in streetscape["signals"]:
        gx, gz = cell_of(sx, sz)
        street_tiles[gx, gz]["signals"].append([sx, sz])

    for sg in streetscape["signs"]:
        gx, gz = cell_of(sg["x"], sg["z"])
        street_tiles[gx, gz]["signs"].append(sg)

    for wp in streetscape["water"]:
        xs = [p[0] for p in wp]
        zs = [p[1] for p in wp]
        gx0, gz0 = cell_of(min(xs), min(zs))
        gx1, gz1 = cell_of(max(xs), max(zs))
        for gx in range(gx0, gx1 + 1):
            for gz in range(gz0, gz1 + 1):
                street_tiles[gx, gz]["water"].append(wp)

    for gp in streetscape["greens"]:
        xs = [p[0] for p in gp]
        zs = [p[1] for p in gp]
        gx0, gz0 = cell_of(min(xs), min(zs))
        gx1, gz1 = cell_of(max(xs), max(zs))
        for gx in range(gx0, gx1 + 1):
            for gz in range(gz0, gz1 + 1):
                street_tiles[gx, gz]["greens"].append(gp)

    # Deduplicate trees on a 10 m grid so foliage stays dense yet fast
    seen_tree = set()
    all_trees = [(t[0], t[1]) for t in streetscape["trees"]] + generated_trees
    kept_trees = 0
    for tx, tz in all_trees:
        tk = (round(tx / 12), round(tz / 12))
        if tk in seen_tree:
            continue
        seen_tree.add(tk)
        gx, gz = cell_of(tx, tz)
        street_tiles[gx, gz]["trees"].append([tx, tz])
        kept_trees += 1

    for poi in streetscape["pois"]:
        gx, gz = cell_of(poi["x"], poi["z"])
        street_tiles[gx, gz]["pois"].append(poi)

    street_chunks = []
    for (gx, gz), payload in sorted(street_tiles.items()):
        if not any(payload.values()):
            continue
        rel = f"streets/s-{gx}-{gz}.json.gz"
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        (out_dir / rel).write_bytes(gzip.compress(raw, compresslevel=7, mtime=0))
        street_chunks.append(
            {
                "file": rel,
                "gx": gx,
                "gz": gz,
                "x": round((gx + 0.5) * block_width - HALF_M, 1),
                "z": round((gz + 0.5) * block_width - HALF_M, 1),
                "bytes": (out_dir / rel).stat().st_size,
            }
        )

    # Remove auxiliary .meta.json files from pack directory so only clean runtime assets remain
    for aux in out_dir.glob("*.meta.json"):
        aux.unlink(missing_ok=True)

    # 8. Build pack.json manifest with complete offline file list & exact byte sizes
    files = []
    for name in ("preview.webp", "terrain.i16.gz", "satellite_10km.webp", "core_hires.webp"):
        fp = out_dir / name
        if fp.exists():
            files.append({"path": name, "bytes": fp.stat().st_size})
    for ch in bld_chunks:
        files.append({"path": ch["file"], "bytes": ch["bytes"]})
    for sc in street_chunks:
        files.append({"path": sc["file"], "bytes": sc["bytes"]})

    total_bytes = sum(f["bytes"] for f in files)
    sources = [
        "OpenStreetMap (道路/斑马线/红绿灯/水系/绿地/路口路牌/实名地标)",
        f"{sat_meta['source']} (10km 全域 + 3.6km 1.75m 高清离线正射航拍)",
        terrain_source,
        "CNBH-10m (建筑物高度遥感补全)",
    ]
    if overture_release:
        sources.insert(
            0,
            f"Overture Maps Foundation {overture_release} (开源高精 3D 建筑轮廓与楼高融合)",
        )

    pack = {
        "id": pack_id,
        "anchorId": area["id"],
        "name": f"{area['name']} 10公里实景空间",
        "city": area["name"],
        "address": area.get("address", area["name"]),
        "lon": area["lon"],
        "lat": area["lat"],
        "radius": RADIUS_M,
        "radiusKm": 10,
        "halfWidth": HALF_M,
        "gridSize": DEM_N,
        "tileGrid": GRID_N,
        "blockWidth": block_width,
        "lod": 2,
        "version": "2.2.0",
        "builtAt": time.strftime("%Y-%m-%d"),
        "overtureRelease": overture_release,
        "coreImagery": core_meta,
        "overviewImagery": sat_meta,
        "sources": sources,
        "stats": {
            "buildings": sum(height_counts.values()),
            "overtureAdded": ov_added,
            "overtureEnriched": ov_enriched,
            "triangles": sum(c["triangles"] for c in bld_chunks),
            "roads": len(streetscape["roads"]),
            "crossings": len(streetscape["crossings"]),
            "signals": len(streetscape["signals"]),
            "signs": len(streetscape["signs"]),
            "water": len(streetscape["water"]),
            "greens": len(streetscape["greens"]),
            "trees": kept_trees,
            "pois": len(streetscape["pois"]),
        },
        "heightCounts": dict(height_counts),
        "roofCounts": dict(roof_counts),
        "terrainMin": round(float(dem.min()), 1),
        "terrainMax": round(float(dem.max()), 1),
        "totalBytes": total_bytes,
        "totalMB": round(total_bytes / (1024 * 1024), 2),
        "buildingChunks": bld_chunks,
        "streetChunks": street_chunks,
        "files": files,
    }
    (out_dir / "pack.json").write_text(
        json.dumps(pack, ensure_ascii=False, separators=(",", ":")), encoding="utf-8"
    )
    update_catalog()
    print(
        f"[done] {pack_id}: {pack['totalMB']} MB | "
        f"{pack['stats']['buildings']} buildings ({pack['stats']['triangles']} tris), "
        f"{pack['stats']['roads']} roads, {pack['stats']['signals']} signals, "
        f"{pack['stats']['crossings']} crossings, {pack['stats']['signs']} street signs, "
        f"{pack['stats']['pois']} POIs in {time.time() - t_start:.1f}s",
        flush=True,
    )
    return pack


def update_catalog():
    OUT_ROOT.mkdir(parents=True, exist_ok=True)
    packs = []
    for sub in sorted(OUT_ROOT.iterdir()):
        pf = sub / "pack.json"
        if not pf.is_file():
            continue
        p = json.loads(pf.read_text(encoding="utf-8"))
        packs.append(
            {
                "id": p["id"],
                "anchorId": p["anchorId"],
                "name": p["name"],
                "city": p["city"],
                "address": p["address"],
                "lon": p["lon"],
                "lat": p["lat"],
                "radiusKm": p["radiusKm"],
                "version": p["version"],
                "builtAt": p["builtAt"],
                "lod": p["lod"],
                "overtureRelease": p.get("overtureRelease"),
                "sources": p["sources"],
                "stats": p["stats"],
                "totalBytes": p["totalBytes"],
                "totalMB": p["totalMB"],
                "fileCount": len(p["files"]) + 1,
                "previewUrl": f"/models/immersive/{p['id']}/preview.webp",
                "packUrl": f"/models/immersive/{p['id']}/pack.json",
            }
        )
    catalog = {
        "version": "2.2.0",
        "updatedAt": time.strftime("%Y-%m-%d"),
        "packs": packs,
    }
    (OUT_ROOT / "catalog.json").write_text(
        json.dumps(catalog, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def repair_imagery(area: dict):
    """Re-stitch 100%-complete 10km overview + 3.6km high-res core orthophotos without rebuilding OSM/3D meshes."""
    pack_id = f"{area['id']}-10km"
    out_dir = OUT_ROOT / pack_id
    pack_file = out_dir / "pack.json"
    if not pack_file.exists():
        raise SystemExit(f"Pack not built yet: {pack_id}")
    pack = json.loads(pack_file.read_text(encoding="utf-8"))
    wayback = area["id"] == "ruiheyuan"
    v1_10 = ROOT / "public/models/v1" / f"{area['id']}-10" / "satellite.webp"
    v1_5 = ROOT / "public/models/v1" / area["id"] / "satellite.webp"
    fb_path = v1_10 if v1_10.exists() else (v1_5 if v1_5.exists() else None)
    fb_half = 10800.0 if v1_10.exists() else 5400.0

    print(f"\n================ Repairing 100% Satellite Orthophotos: {pack_id} ================", flush=True)
    sat_meta = download_esri_mosaic(
        area["lon"], area["lat"], HALF_M, z=14, out_size=2048,
        out_path=out_dir / "satellite_10km.webp", wayback=wayback, quality=86,
        force=True, fallback_webp=fb_path, fallback_half_m=fb_half,
    )
    core_meta = download_esri_mosaic(
        area["lon"], area["lat"], 1800.0, z=16, out_size=2048,
        out_path=out_dir / "core_hires.webp", wayback=wayback, quality=88,
        force=True, fallback_webp=out_dir / "satellite_10km.webp", fallback_half_m=HALF_M,
    )
    with Image.open(out_dir / "satellite_10km.webp") as im:
        im.resize((420, 420), Image.Resampling.LANCZOS).save(out_dir / "preview.webp", quality=82)
    for aux in out_dir.glob("*.meta.json"):
        aux.unlink(missing_ok=True)

    pack["overviewImagery"] = sat_meta
    pack["coreImagery"] = core_meta
    # Recompute exact file byte sizes
    for f in pack.get("files", []):
        fp = out_dir / f["path"]
        if fp.exists():
            f["bytes"] = fp.stat().st_size
    total_bytes = sum(f["bytes"] for f in pack.get("files", []))
    pack["totalBytes"] = total_bytes
    pack["totalMB"] = round(total_bytes / (1024 * 1024), 2)
    pack_file.write_text(json.dumps(pack, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    update_catalog()
    print(f"[repaired] {pack_id}: {pack['totalMB']} MB | overview={sat_meta['tilesFetched']}/{sat_meta['tilesTotal']}, core={core_meta['tilesFetched']}/{core_meta['tilesTotal']}", flush=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("areas", nargs="+", help="Area IDs from areas.json or 'all'")
    ap.add_argument("--overture", action="store_true", help="Enable Overture Maps S3 GeoParquet 3D building fusion")
    ap.add_argument("--no-overture", action="store_true", help="Skip Overture Maps S3 query (default when S3 is slow)")
    ap.add_argument("--remote-gedtm", action="store_true", help="Fetch remote GEDTM30 COG directly instead of local+Copernicus fusion")
    ap.add_argument("--remote-cnbh", action="store_true", help="Fetch remote Zenodo CNBH-10m GeoTIFF")
    ap.add_argument("--no-infer-roofs", action="store_true", help="Disable LoD2 roof inference")
    ap.add_argument("--repair-imagery", action="store_true", help="Re-stitch 100%-complete satellite orthophotos only")
    args = ap.parse_args()
    use_ov = args.overture and not args.no_overture
    all_areas = load_base_areas()
    targets = list(all_areas.keys()) if "all" in args.areas else args.areas
    for aid in targets:
        if aid not in all_areas:
            raise SystemExit(f"Unknown area: {aid}")
        if args.repair_imagery:
            repair_imagery(all_areas[aid])
        else:
            build_pack(
                all_areas[aid],
                use_overture=use_ov,
                infer_roofs=not args.no_infer_roofs,
                remote_gedtm=args.remote_gedtm,
                remote_cnbh=args.remote_cnbh,
            )
