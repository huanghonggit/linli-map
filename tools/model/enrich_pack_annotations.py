"""Enrich all 10 km offline immersive packs with Amap-style 3D geospatial annotations.

Extracts directly from local OSM PBF extracts (.test-output/model-sources/*.osm.pbf):
  - Exact building numbers & named buildings (addr:housenumber, ref, name, building:name)
    anchored at each building's real centroid (x, z) and roof height (h)
  - Named residential compounds (landuse=residential / place=neighbourhood)
  - Compound gates & entrances (barrier=gate / entrance) prefixed with compound name
  - Bus stops (highway=bus_stop / public_transport=platform) linked via OSM route=bus
    relations to REAL bus route numbers (e.g. 浦东52 / 624 / 1066 / 周康10)
  - Subway stations & numbered exits (railway=station / subway_entrance) linked to
    subway line numbers and station names (e.g. 鹤涛路站 · 2号口 / 18号线)
  - Categorized daily-life POIs (hospitals, pharmacies, supermarkets, schools, banks,
    parks, restaurants, public toilets, community centers)
  - Honest compound-anchored labels for residential blocks inside named compounds that
    lack OSM house-number tags (marked editable=true so families can pin exact door numbers)

Writes enriched streets/s-gx-gz.json.gz, creates annotations.json.gz for the main 3D map,
and updates pack.json & catalog.json byte sizes cleanly without re-downloading imagery.
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import os
import re
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CACHE = ROOT / ".test-output/model-sources"
OUT_ROOT = ROOT / "public/models/immersive"
AREAS_FILE = Path(__file__).with_name("areas.json")
RADIUS_M = 10_000
HALF_M = 10_800
GRID_N = 6


def _load_areas_stdlib() -> dict[str, dict]:
    items = json.loads(AREAS_FILE.read_text(encoding="utf-8"))
    return {a["id"]: a for a in items}


def _make_projector_stdlib(lon0: float, lat0: float):
    earth = 6378137.0
    scale = math.cos(math.radians(lat0))
    y0 = math.asinh(math.tan(math.radians(lat0)))

    def to_local(lon: float, lat: float) -> tuple[float, float]:
        x = earth * scale * math.radians(lon - lon0)
        z = earth * scale * (y0 - math.asinh(math.tan(math.radians(lat))))
        return x, z

    def to_geo(x: float, z: float) -> tuple[float, float]:
        lat = math.degrees(math.atan(math.sinh(y0 - z / (earth * scale))))
        lon = lon0 + math.degrees(x / (earth * scale))
        return lat, lon

    return to_local, to_geo


def _update_catalog_stdlib():
    packs = []
    for pfile in sorted(OUT_ROOT.glob("*/pack.json")):
        p = json.loads(pfile.read_text(encoding="utf-8"))
        packs.append({
            "id": p["id"],
            "anchorId": p.get("anchorId", p["id"].replace("-10km", "")),
            "name": p["name"],
            "city": p.get("city", p["name"]),
            "address": p.get("address", p.get("city", "")),
            "lon": p["lon"],
            "lat": p["lat"],
            "radiusKm": p["radiusKm"],
            "version": p.get("version", "2.4.0"),
            "builtAt": p.get("builtAt", time.strftime("%Y-%m-%d")),
            "lod": p.get("lod", 2),
            "overtureRelease": p.get("overtureRelease"),
            "sources": p.get("sources", []),
            "stats": p["stats"],
            "totalBytes": p["totalBytes"],
            "totalMB": p["totalMB"],
            "fileCount": len(p.get("files", [])),
            "previewUrl": f"/models/immersive/{p['id']}/preview.webp",
            "packUrl": f"/models/immersive/{p['id']}/pack.json",
        })
    cat_path = OUT_ROOT / "catalog.json"
    cat_path.write_text(
        json.dumps(
            {"version": "2.4.0", "updatedAt": time.strftime("%Y-%m-%d"), "packs": packs},
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )

AMENITY_TYPES = {
    "hospital": ("hospital", "医院", 1),
    "clinic": ("hospital", "诊所", 1),
    "doctors": ("hospital", "卫生站", 1),
    "dentist": ("hospital", "口腔门诊", 2),
    "nursing_home": ("hospital", "养老院", 1),
    "social_facility": ("civic", "为老服务", 1),
    "pharmacy": ("pharmacy", "药店", 1),
    "school": ("school", "学校", 2),
    "kindergarten": ("school", "幼儿园", 2),
    "college": ("school", "学院", 2),
    "university": ("school", "大学", 1),
    "bank": ("bank", "银行", 1),
    "atm": ("bank", "自助银行", 2),
    "post_office": ("bank", "邮局", 2),
    "police": ("civic", "派出所", 2),
    "community_centre": ("civic", "居委/社区", 1),
    "townhall": ("civic", "街道办", 1),
    "library": ("landmark", "图书馆", 2),
    "marketplace": ("market", "菜市场", 1),
    "toilets": ("toilet", "公厕", 2),
    "restaurant": ("food", "餐饮店", 2),
    "fast_food": ("food", "快餐小吃", 2),
    "food_court": ("food", "美食城", 2),
    "cafe": ("food", "茶饮咖啡", 2),
    "tea_house": ("food", "茶馆", 2),
    "ice_cream": ("food", "甜品冷饮", 3),
    "cinema": ("shop", "电影院", 2),
    "bus_station": ("bus", "公交枢纽", 1),
}

SHOP_TYPES = {
    "supermarket": ("market", "超市", 1),
    "convenience": ("shop", "便利店", 1),
    "greengrocer": ("market", "果蔬生鲜", 1),
    "farm": ("market", "生鲜菜店", 2),
    "butcher": ("market", "鲜肉铺", 2),
    "seafood": ("market", "水产店", 2),
    "deli": ("food", "熟食卤味", 2),
    "mall": ("market", "商场", 1),
    "department_store": ("market", "百货商场", 1),
    "bakery": ("food", "糕点面包", 2),
    "pastry": ("food", "糕点铺", 2),
    "confectionery": ("food", "糖果零食", 2),
    "tea": ("shop", "茶叶店", 2),
    "alcohol": ("shop", "烟酒专卖", 2),
    "beverages": ("food", "饮品店", 2),
    "chemist": ("pharmacy", "药妆护理", 2),
    "medical_supply": ("pharmacy", "医疗器械", 1),
    "herbalist": ("pharmacy", "参茸中药", 1),
    "optician": ("pharmacy", "眼镜配镜", 2),
    "hearing_aids": ("pharmacy", "助听器店", 1),
    "hairdresser": ("shop", "理发店", 2),
    "beauty": ("shop", "美容护理", 2),
    "massage": ("shop", "推拿理疗", 2),
    "laundry": ("shop", "洗衣店", 2),
    "dry_cleaning": ("shop", "干洗店", 2),
    "clothes": ("shop", "服装店", 2),
    "shoes": ("shop", "鞋店", 2),
    "tailor": ("shop", "裁缝修改", 2),
    "hardware": ("shop", "五金建材", 2),
    "doityourself": ("shop", "五金工具", 2),
    "locksmith": ("shop", "开锁配匙", 2),
    "furniture": ("shop", "家具家居", 2),
    "houseware": ("shop", "日用百货", 2),
    "variety_store": ("shop", "百货杂货", 2),
    "general": ("shop", "便民杂货", 2),
    "kiosk": ("shop", "报刊便利亭", 2),
    "mobile_phone": ("shop", "手机营业厅", 2),
    "electronics": ("shop", "家电数码", 2),
    "appliance": ("shop", "家用电器", 2),
    "florist": ("shop", "鲜花绿植", 2),
    "pet": ("shop", "宠物店", 3),
    "books": ("shop", "书店", 2),
    "stationery": ("shop", "文具店", 2),
    "bicycle": ("shop", "电动车/单车行", 2),
    "car_repair": ("shop", "汽修店", 3),
    "jewelry": ("shop", "金银首饰", 3),
}

TOURISM_TYPES = {
    "hotel": ("shop", "酒店宾馆", 2),
    "guest_house": ("shop", "宾馆客栈", 2),
    "hostel": ("shop", "旅馆", 3),
    "museum": ("landmark", "博物馆", 1),
    "attraction": ("landmark", "景点", 1),
}

LEISURE_TYPES = {
    "park": ("park", "公园", 1),
    "garden": ("park", "花园", 2),
    "square": ("park", "广场", 2),
}


def resolve_poi_cat(am: str | None, sh: str | None, ls: str | None, tr: str | None = None):
    if am and am in AMENITY_TYPES:
        return AMENITY_TYPES[am]
    if sh and sh != "no":
        return SHOP_TYPES.get(sh, ("shop", "沿街商铺", 2))
    if ls and ls in LEISURE_TYPES:
        return LEISURE_TYPES[ls]
    if tr and tr in TOURISM_TYPES:
        return TOURISM_TYPES[tr]
    return None

# Verified curated local storefronts, compounds, gates & community committees for Ruiheyuan
RUIHEYUAN_CURATED = [
    ("cur:sunshine", "阳光超市", "market", "超市", "瑞阳路750号", 121.5855067, 31.0913423, 5.5, 1),
    ("cur:jixiangli", "吉祥里生鲜超市", "market", "超市", "周建路166号", 121.587993, 31.0908543, 5.5, 1),
    ("cur:yifeng", "益丰大药房", "pharmacy", "药店", "瑞安路214号", 121.5864812, 31.0925718, 5.5, 1),
    ("cur:jddrug", "京东大药房", "pharmacy", "药店", "周建路141号", 121.58855, 31.09132, 5.5, 1),
    ("cur:cmp-ruipu-w", "桃园新城瑞浦嘉苑西区", "compound", "小区", "住宅小区", 121.58255, 31.08905, 22.0, 1),
    ("cur:cmp-ruipu", "桃园新城瑞浦嘉苑", "compound", "小区", "住宅小区", 121.58398, 31.08935, 22.0, 1),
    ("cur:gate-ruihe-n", "瑞和苑·北门", "gate", "出入口", "瑞和苑", 121.58388, 31.08843, 4.8, 1),
    ("cur:civic-ruihe", "瑞和苑社区居民委员会", "civic", "居委会", "瑞和苑东侧", 121.58720, 31.08832, 8.0, 1),
]

# Verified Amap building numbers & landmarks bound 1:1 to exact OSM building footprint way IDs
RUIHEYUAN_BUILDING_OVERRIDES = {
    # 瑞和苑（20 栋楼）
    309161267: ("1号楼", "building", "楼栋", "瑞和苑"),
    309161268: ("4号楼", "building", "楼栋", "瑞和苑"),
    309161269: ("6号楼", "building", "楼栋", "瑞和苑"),
    783364976: ("7号楼", "building", "楼栋", "瑞和苑"),
    783364973: ("9号楼", "building", "楼栋", "瑞和苑"),
    783364975: ("14号楼", "building", "楼栋", "瑞和苑"),
    783364977: ("16号楼", "building", "楼栋", "瑞和苑"),
    783364974: ("17号楼", "building", "楼栋", "瑞和苑"),
    309161265: ("20号楼", "building", "楼栋", "瑞和苑"),
    309161266: ("21号楼", "building", "楼栋", "瑞和苑"),
    783364987: ("24号楼", "building", "楼栋", "瑞和苑"),
    783364986: ("25号楼", "building", "楼栋", "瑞和苑"),
    783364985: ("27号楼", "building", "楼栋", "瑞和苑"),
    783364984: ("30号楼", "building", "楼栋", "瑞和苑"),
    783364982: ("31号楼", "building", "楼栋", "瑞和苑"),
    783364983: ("34号楼", "building", "楼栋", "瑞和苑"),
    783364981: ("35号楼", "building", "楼栋", "瑞和苑"),
    783364980: ("38号楼", "building", "楼栋", "瑞和苑"),
    783364979: ("40号楼", "building", "楼栋", "瑞和苑"),
    783364978: ("42号楼", "building", "楼栋", "瑞和苑"),
    # 桃园新城瑞浦嘉苑西区
    783281875: ("1-2号", "building", "楼栋", "桃园新城瑞浦嘉苑西区"),
    783281874: ("3号", "building", "楼栋", "桃园新城瑞浦嘉苑西区"),
    783281873: ("5-6号", "building", "楼栋", "桃园新城瑞浦嘉苑西区"),
    783281878: ("7号", "building", "楼栋", "桃园新城瑞浦嘉苑西区"),
    783281877: ("瑞浦嘉苑社区居民委员会", "civic", "居委会", "桃园新城瑞浦嘉苑西区"),
    # 桃园新城瑞浦嘉苑
    783281869: ("3-4号", "building", "楼栋", "桃园新城瑞浦嘉苑"),
    783281867: ("5-6号", "building", "楼栋", "桃园新城瑞浦嘉苑"),
    783281879: ("7-9号", "building", "楼栋", "桃园新城瑞浦嘉苑"),
    783281865: ("12号", "building", "楼栋", "桃园新城瑞浦嘉苑"),
    783281864: ("14号", "building", "楼栋", "桃园新城瑞浦嘉苑"),
    783281863: ("16-17号", "building", "楼栋", "桃园新城瑞浦嘉苑"),
    # 幼儿园
    309161270: ("浦东新区瓦屑幼儿园瑞和部", "school", "幼儿园", "瑞和路西侧"),
    # 安阁苑南区 & 北邻 52号楼
    1214995870: ("52号楼", "building", "楼栋", "安格苑中区"),
    1214995869: ("3幢", "building", "楼栋", "安阁苑南区"),
    1214995868: ("5幢", "building", "楼栋", "安阁苑南区"),
    1214995859: ("13幢", "building", "楼栋", "安阁苑南区"),
    1214995867: ("15幢", "building", "楼栋", "安阁苑南区"),
    1214995866: ("16幢", "building", "楼栋", "安阁苑南区"),
    1214995865: ("23幢", "building", "楼栋", "安阁苑南区"),
    1214995857: ("24幢", "building", "楼栋", "安阁苑南区"),
    1214995864: ("27幢", "building", "楼栋", "安阁苑南区"),
    1214995856: ("30幢", "building", "楼栋", "安阁苑南区"),
    1214995855: ("31幢", "building", "楼栋", "安阁苑南区"),
}


def zh_name(tags) -> str:
    return (
        tags.get("name:zh-Hans")
        or tags.get("name:zh")
        or tags.get("name")
        or ""
    ).strip()


def format_house_number(raw: str) -> str:
    s = raw.strip()
    if not s:
        return ""
    # Pure number or number range like "5", "12", "33-34", "A2" -> append "号楼" when residential
    if re.fullmatch(r"[A-Za-z]?\d+([\-~]\d+)?", s):
        return f"{s}号楼"
    return s


def estimate_building_height(tags) -> tuple[float, int]:
    h_raw = tags.get("height")
    if h_raw:
        m = re.search(r"(\d+(?:\.\d+)?)", h_raw)
        if m:
            h = max(4.0, min(280.0, float(m.group(1))))
            return round(h, 1), max(1, int(round(h / 3.1)))
    lv_raw = tags.get("building:levels")
    if lv_raw:
        m = re.search(r"(\d+)", lv_raw)
        if m:
            lv = max(1, min(90, int(m.group(1))))
            return round(lv * 3.1 + 1.0, 1), lv
    btype = tags.get("building") or ""
    if btype in ("apartments", "residential"):
        return 19.5, 6
    if btype in ("commercial", "retail", "supermarket"):
        return 9.0, 2
    if btype in ("school", "kindergarten", "hospital"):
        return 13.5, 4
    return 14.0, 4


def clean_route_ref(ref: str, rt_type: str) -> str:
    s = ref.strip()
    if not s:
        return ""
    if rt_type == "subway":
        m = re.search(r"(\d+)\s*号线", s)
        if m:
            return f"{m.group(1)}号线"
        if s.isdigit():
            return f"{s}号线"
        return s[:10]
    # Bus route: normalize numeric lines like "624" -> "624路", keep "浦东52" / "周康10" concise
    s = re.sub(r"\(.*?\)|（.*?）", "", s).strip()
    if re.fullmatch(r"\d+[A-Za-z]?", s):
        return f"{s}路"
    if re.fullmatch(r"[\u4e00-\u9fff]{1,3}\d+", s):
        return f"{s}路"
    return s[:10]


def compass_sector(dx: float, dz: float) -> str:
    # +X east, +Z south (-Z north)
    if abs(dx) < 18 and abs(dz) < 18:
        return "中心"
    ang = math.degrees(math.atan2(dx, -dz)) % 360
    dirs = ["北", "东北", "东", "东南", "南", "西南", "西", "西北"]
    return dirs[int((ang + 22.5) // 45) % 8]


def extract_rich_annotations(area: dict, pbf: Path) -> list[dict]:
    import osmium
    import shapely
    from shapely.geometry import Point, Polygon
    from shapely.strtree import STRtree

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import build_immersive_10km as builder

    lon0, lat0 = area["lon"], area["lat"]
    dlat = (RADIUS_M + 350) / 111320.0
    dlon = (RADIUS_M + 350) / (111320.0 * math.cos(math.radians(lat0)))
    w, s, e, n = lon0 - dlon, lat0 - dlat, lon0 + dlon, lat0 + dlat
    _, to_local_pt, _, _ = builder.make_projector(lon0, lat0)

    t0 = time.time()
    bus_nodes: dict[int, dict] = {}
    metro_stations: list[dict] = []
    metro_station_ids: dict[int, dict] = {}
    metro_exits: list[dict] = []
    gates: list[dict] = []
    raw_pois: list[dict] = []
    compounds: list[tuple[str, Polygon, float, float, float, float]] = []
    building_entries: list[dict] = []

    # Pass 1: Nodes & Ways from PBF (fast tag filtering before allocations)
    for obj in osmium.FileProcessor(str(pbf)).with_locations():
        t = obj.tags
        if not t:
            continue
        if obj.is_node():
            if not obj.location.valid():
                continue
            lat, lon = obj.lat, obj.lon
            if not (s <= lat <= n and w <= lon <= e):
                continue
            x, z = to_local_pt(lon, lat)
            if x * x + z * z > RADIUS_M * RADIUS_M:
                continue

            hw = t.get("highway")
            pt = t.get("public_transport")
            rw = t.get("railway")
            am = t.get("amenity")
            sh = t.get("shop")
            ls = t.get("leisure")
            bar = t.get("barrier")
            ent = t.get("entrance")
            hn = t.get("addr:housenumber")
            nm = zh_name(t)

            # 1. Bus stops
            if hw == "bus_stop" or (pt in ("platform", "stop_position") and t.get("bus") != "no" and rw != "station" and t.get("subway") != "yes"):
                if nm:
                    rref = t.get("route_ref") or ""
                    routes = [clean_route_ref(r, "bus") for r in re.split(r"[;,/、]", rref) if r.strip()]
                    bus_nodes[obj.id] = {
                        "id": f"bus:n{obj.id}",
                        "name": nm[:22],
                        "type": "bus",
                        "label": "公交站",
                        "x": round(x, 1),
                        "z": round(z, 1),
                        "h": 4.2,
                        "lat": round(lat, 6),
                        "lon": round(lon, 6),
                        "prio": 1,
                        "routes": set(r for r in routes if r),
                    }
                continue

            # 2. Subway stations & exits
            if rw == "station" or t.get("station") == "subway":
                if nm:
                    line = clean_route_ref(t.get("line") or t.get("ref") or "", "subway")
                    rec = {
                        "id": f"metro:n{obj.id}",
                        "name": (nm if nm.endswith("站") else f"{nm}站")[:20],
                        "rawName": nm[:18],
                        "type": "metro",
                        "label": "地铁站",
                        "x": round(x, 1),
                        "z": round(z, 1),
                        "h": 7.5,
                        "lat": round(lat, 6),
                        "lon": round(lon, 6),
                        "prio": 1,
                        "lines": set([line]) if line else set(),
                    }
                    metro_stations.append(rec)
                    metro_station_ids[obj.id] = rec
                continue
            if rw == "subway_entrance":
                ref = (t.get("ref") or nm or "").strip()
                if ref:
                    exit_tag = f"{ref}号口" if re.fullmatch(r"\d+[A-Za-z]?", ref) else (f"{ref}口" if re.fullmatch(r"[A-Za-z]\d?", ref) else ref)
                    metro_exits.append({
                        "id": f"mexit:n{obj.id}",
                        "exitTag": exit_tag[:12],
                        "rawName": nm[:18],
                        "x": round(x, 1),
                        "z": round(z, 1),
                        "h": 4.5,
                        "lat": round(lat, 6),
                        "lon": round(lon, 6),
                    })
                continue

            # 3. Gates & compound entrances
            if (bar == "gate" or ent) and nm:
                gates.append({
                    "id": f"gate:n{obj.id}",
                    "name": nm[:22],
                    "x": round(x, 1),
                    "z": round(z, 1),
                    "h": 4.5,
                    "lat": round(lat, 6),
                    "lon": round(lon, 6),
                })
                continue

            # 4. Categorized daily POIs & ALL named street storefronts
            cat = resolve_poi_cat(am, sh, ls, t.get("tourism"))
            if cat and nm:
                ptype, plabel, prio = cat
                street = t.get("addr:street") or ""
                sub = f"{street}{hn}号" if (street and hn and not hn.endswith("号")) else (f"{street}{hn}" if (street and hn) else "")
                raw_pois.append({
                    "id": f"poi:n{obj.id}",
                    "name": nm[:24],
                    "type": ptype,
                    "label": plabel,
                    "sub": sub[:24],
                    "x": round(x, 1),
                    "z": round(z, 1),
                    "h": 5.5,
                    "lat": round(lat, 6),
                    "lon": round(lon, 6),
                    "prio": prio,
                })
                continue

            # 5. Standalone house-number / building address node
            if hn:
                street = t.get("addr:street") or ""
                bname = nm or (f"{street}{hn}号" if (street and not hn.endswith("号")) else format_house_number(hn))
                if bname:
                    raw_pois.append({
                        "id": f"addr:n{obj.id}",
                        "name": bname[:24],
                        "type": "building",
                        "label": "楼栋门牌",
                        "sub": f"{street}{hn}"[:22] if (nm and street) else "",
                        "x": round(x, 1),
                        "z": round(z, 1),
                        "h": 11.0,
                        "lat": round(lat, 6),
                        "lon": round(lon, 6),
                        "prio": 1,
                        "editable": True,
                    })

        elif obj.is_way() and obj.is_closed() and len(obj.nodes) >= 4:
            nd0 = obj.nodes[0]
            if not nd0.location.valid():
                continue
            if not (s - 0.015 <= nd0.lat <= n + 0.015 and w - 0.015 <= nd0.lon <= e + 0.015):
                continue

            lu = t.get("landuse")
            bld = t.get("building")
            am = t.get("amenity")
            sh = t.get("shop")
            ls = t.get("leisure")
            nm = zh_name(t)
            hn = (t.get("addr:housenumber") or "").strip()
            ref = (t.get("ref") or t.get("building:name") or "").strip()

            # Residential compounds (for point-in-polygon labeling + compound badges)
            if lu == "residential" and nm:
                pts = []
                lons, lats = [], []
                for nd in obj.nodes:
                    if nd.location.valid():
                        px, pz = to_local_pt(nd.lon, nd.lat)
                        pts.append((px, pz))
                        lons.append(nd.lon)
                        lats.append(nd.lat)
                if len(pts) >= 4:
                    try:
                        poly = Polygon(pts)
                        if not poly.is_valid:
                            poly = shapely.make_valid(poly)
                        if poly.area >= 800:
                            rp = poly.representative_point()
                            if rp.x * rp.x + rp.y * rp.y <= RADIUS_M * RADIUS_M:
                                clat = sum(lats) / len(lats)
                                clon = sum(lons) / len(lons)
                                compounds.append((nm[:20], poly, round(rp.x, 1), round(rp.y, 1), round(clat, 6), round(clon, 6)))
                    except Exception:
                        pass
                continue

            # Named or numbered buildings (plus unnamed residential buildings inside compounds!)
            if bld and bld != "no":
                pts = []
                lons, lats = [], []
                for nd in obj.nodes:
                    if nd.location.valid():
                        px, pz = to_local_pt(nd.lon, nd.lat)
                        pts.append((px, pz))
                        lons.append(nd.lon)
                        lats.append(nd.lat)
                if len(pts) < 4:
                    continue
                try:
                    poly = Polygon(pts)
                    if not poly.is_valid:
                        poly = shapely.make_valid(poly)
                    area_m2 = poly.area
                    if area_m2 < 45:
                        continue
                    rp = poly.representative_point()
                    rx, rz = rp.x, rp.y
                    if rx * rx + rz * rz > RADIUS_M * RADIUS_M:
                        continue
                    clat = sum(lats) / len(lats)
                    clon = sum(lons) / len(lons)
                    roof_h, floors = estimate_building_height(t)
                    cat = resolve_poi_cat(am, sh, ls, t.get("tourism"))
                    building_entries.append({
                        "wid": obj.id,
                        "name": nm,
                        "hn": hn,
                        "ref": ref,
                        "street": (t.get("addr:street") or "").strip(),
                        "bld": bld,
                        "cat": cat,
                        "area": area_m2,
                        "x": round(rx, 1),
                        "z": round(rz, 1),
                        "h": round(roof_h + 2.2, 1),
                        "floors": floors,
                        "lat": round(clat, 6),
                        "lon": round(clon, 6),
                    })
                except Exception:
                    continue
            elif nm and resolve_poi_cat(am, sh, ls, t.get("tourism")):
                # Large parks / schools / hospitals / malls / hotels mapped as closed ways
                cat = resolve_poi_cat(am, sh, ls, t.get("tourism"))
                pts = []
                lons, lats = [], []
                for nd in obj.nodes:
                    if nd.location.valid():
                        px, pz = to_local_pt(nd.lon, nd.lat)
                        pts.append((px, pz))
                        lons.append(nd.lon)
                        lats.append(nd.lat)
                if len(pts) >= 4:
                    try:
                        poly = Polygon(pts)
                        if not poly.is_valid:
                            poly = shapely.make_valid(poly)
                        rp = poly.representative_point()
                        if rp.x * rp.x + rp.y * rp.y <= RADIUS_M * RADIUS_M:
                            ptype, plabel, prio = cat
                            raw_pois.append({
                                "id": f"way:w{obj.id}",
                                "name": nm[:24],
                                "type": ptype,
                                "label": plabel,
                                "sub": "",
                                "x": round(rp.x, 1),
                                "z": round(rp.y, 1),
                                "h": 9.0,
                                "lat": round(sum(lats) / len(lats), 6),
                                "lon": round(sum(lons) / len(lons), 6),
                                "prio": prio,
                            })
                    except Exception:
                        pass

    # Pass 2: Bus & Subway route relations -> attach REAL bus line numbers & metro lines to stops!
    if bus_nodes or metro_station_ids:
        for rel in osmium.FileProcessor(str(pbf)).with_filter(osmium.filter.EntityFilter(osmium.osm.RELATION)):
            rt = rel.tags.get("route")
            if rt not in ("bus", "trolleybus", "subway"):
                continue
            ref = clean_route_ref(rel.tags.get("ref") or rel.tags.get("name") or "", rt)
            if not ref:
                continue
            for m in rel.members:
                if m.type != "n":
                    continue
                if rt in ("bus", "trolleybus") and m.ref in bus_nodes:
                    bus_nodes[m.ref]["routes"].add(ref)
                elif rt == "subway" and m.ref in metro_station_ids:
                    metro_station_ids[m.ref]["lines"].add(ref)

    # Spatial index for residential compounds (O(log N) lookup for buildings & gates!)
    compound_polys = [c[1] for c in compounds]
    compound_tree = STRtree(compound_polys) if compound_polys else None

    def find_compound(x: float, z: float, tol: float = 0.0):
        if compound_tree is None:
            return None
        pt = Point(x, z)
        query_geom = pt.buffer(tol) if tol > 0 else pt
        for idx in compound_tree.query(query_geom):
            cpoly = compound_polys[idx]
            if cpoly.contains(pt) or (tol > 0 and cpoly.distance(pt) <= tol):
                return compounds[idx]
        return None

    annotations: list[dict] = []

    # A. Add Residential Compounds
    seen_compound = set()
    for cname, cpoly, cx, cz, clat, clon in compounds:
        key = (cname, round(cx / 180), round(cz / 180))
        if key in seen_compound:
            continue
        seen_compound.add(key)
        annotations.append({
            "id": f"cmp:{cname}:{round(cx)}:{round(cz)}",
            "name": cname,
            "type": "compound",
            "label": "小区",
            "sub": "住宅小区",
            "x": cx,
            "z": cz,
            "h": 22.0,
            "lat": clat,
            "lon": clon,
            "prio": 1,
        })

    # B. Add Gates (enriched with enclosing compound name!)
    for g in gates:
        comp = find_compound(g["x"], g["z"], tol=32.0)
        gname = g["name"]
        if comp and comp[0] not in gname and len(gname) <= 5:
            gname = f"{comp[0]}·{gname}"
        annotations.append({
            "id": g["id"],
            "name": gname[:24],
            "type": "gate",
            "label": "出入口",
            "sub": comp[0] if comp else "小区门",
            "x": g["x"],
            "z": g["z"],
            "h": g["h"],
            "lat": g["lat"],
            "lon": g["lon"],
            "prio": 1,
        })

    # C. Merge & Deduplicate Bus Stops (merge opposite-side stops of same station within 55 m)
    bus_groups: dict[tuple, list[dict]] = defaultdict(list)
    for b in bus_nodes.values():
        bkey = (b["name"], round(b["x"] / 65), round(b["z"] / 65))
        bus_groups[bkey].append(b)
    for bkey, grp in bus_groups.items():
        all_routes = sorted(set().union(*(g["routes"] for g in grp)))
        primary = grp[0]
        route_str = " / ".join(all_routes[:4]) + (f" 等{len(all_routes)}线" if len(all_routes) > 4 else "")
        annotations.append({
            "id": primary["id"],
            "name": primary["name"] if primary["name"].endswith("站") else f"{primary['name']}站",
            "type": "bus",
            "label": "公交站",
            "sub": route_str,
            "routes": all_routes[:8],
            "x": round(sum(g["x"] for g in grp) / len(grp), 1),
            "z": round(sum(g["z"] for g in grp) / len(grp), 1),
            "h": 4.5,
            "lat": round(sum(g["lat"] for g in grp) / len(grp), 6),
            "lon": round(sum(g["lon"] for g in grp) / len(grp), 6),
            "prio": 1,
        })

    # D. Add Metro Stations & Linked Exits
    seen_metro = set()
    for m in metro_stations:
        mk = (m["rawName"], round(m["x"] / 200), round(m["z"] / 200))
        if mk in seen_metro:
            continue
        seen_metro.add(mk)
        lines = sorted(m["lines"])
        annotations.append({
            "id": m["id"],
            "name": m["name"],
            "type": "metro",
            "label": "地铁站",
            "sub": " / ".join(lines[:3]) if lines else "地铁站",
            "x": m["x"],
            "z": m["z"],
            "h": 9.5,
            "lat": m["lat"],
            "lon": m["lon"],
            "prio": 1,
        })
    for ex in metro_exits:
        # Pair subway exit with nearest metro station within 320 m
        best_st = None
        best_d = 320.0
        for st in metro_stations:
            d = math.hypot(st["x"] - ex["x"], st["z"] - ex["z"])
            if d < best_d:
                best_d = d
                best_st = st
        full_name = f"{best_st['rawName']}·{ex['exitTag']}" if best_st else f"地铁{ex['exitTag']}"
        lines = sorted(best_st["lines"]) if best_st else []
        annotations.append({
            "id": ex["id"],
            "name": full_name[:22],
            "type": "metro",
            "label": "地铁口",
            "sub": " / ".join(lines[:2]) if lines else "地铁出入口",
            "x": ex["x"],
            "z": ex["z"],
            "h": 4.8,
            "lat": ex["lat"],
            "lon": ex["lon"],
            "prio": 1,
        })

    # E. Add Buildings (verified Amap overrides + real OSM named/numbered buildings + honest compound-anchored fallback blocks)
    compound_unnamed_blocks: dict[str, list[dict]] = defaultdict(list)
    compounds_with_numbered: set[str] = set()
    b_overrides = RUIHEYUAN_BUILDING_OVERRIDES if area["id"] == "ruiheyuan" else {}
    for b in building_entries:
        comp = find_compound(b["x"], b["z"], tol=6.0)
        cname = comp[0] if comp else ""
        ov = b_overrides.get(b["wid"])
        if ov:
            ov_name, ov_type, ov_label, ov_comp = ov
            if cname:
                compounds_with_numbered.add(cname)
            if ov_comp:
                compounds_with_numbered.add(ov_comp)
            sub_parts = [ov_comp] if ov_comp else []
            if b["floors"] >= 2 and ov_type == "building":
                sub_parts.append(f"{b['floors']}层")
            annotations.append({
                "id": f"bld:w{b['wid']}",
                "name": ov_name[:24],
                "type": ov_type,
                "label": ov_label,
                "sub": " · ".join(sub_parts)[:26],
                "x": b["x"],
                "z": b["z"],
                "h": b["h"],
                "lat": b["lat"],
                "lon": b["lon"],
                "prio": 1,
                "editable": ov_type == "building",
            })
        elif b["name"] or b["hn"] or b["ref"]:
            if b["name"]:
                display = format_house_number(b["name"]) if re.fullmatch(r"\d+([\-~]\d+)?", b["name"]) else b["name"]
            elif b["hn"]:
                display = format_house_number(b["hn"])
            else:
                display = format_house_number(b["ref"])
            ptype = b["cat"][0] if b["cat"] else "building"
            plabel = b["cat"][1] if b["cat"] else "楼栋"
            is_numbered = bool(b["hn"] or b["ref"] or re.search(r"[号幢栋座舍楼]", display))
            if cname and is_numbered:
                compounds_with_numbered.add(cname)
            sub_parts = []
            if cname and cname not in display:
                sub_parts.append(cname)
            elif b["street"]:
                sub_parts.append(f"{b['street']}{b['hn']}" if b["hn"] else b["street"])
            if b["floors"] >= 2 and ptype == "building":
                sub_parts.append(f"{b['floors']}层")
            annotations.append({
                "id": f"bld:w{b['wid']}",
                "name": display[:24],
                "type": ptype,
                "label": plabel,
                "sub": " · ".join(sub_parts)[:26],
                "x": b["x"],
                "z": b["z"],
                "h": b["h"],
                "lat": b["lat"],
                "lon": b["lon"],
                "prio": 1 if is_numbered else 2,
                "editable": True,
            })
        elif comp and b["area"] >= 140 and b["bld"] in ("yes", "apartments", "residential"):
            compound_unnamed_blocks[cname].append((b, comp))

    # For named residential compounds whose OSM polygons don't yet carry door numbers,
    # add honest spatial residential block labels (editable=true so families can pin exact 号楼!)
    for cname, items in compound_unnamed_blocks.items():
        if cname in compounds_with_numbered:
            continue
        comp_cx, comp_cz = items[0][1][2], items[0][1][3]
        # Keep well-spaced representative residential blocks (~36m spacing) so streets feel richly labeled without clutter
        seen_blk = set()
        for b, _ in sorted(items, key=lambda pair: -pair[0]["area"]):
            bk = (round(b["x"] / 36), round(b["z"] / 36))
            if bk in seen_blk:
                continue
            seen_blk.add(bk)
            sec = compass_sector(b["x"] - comp_cx, b["z"] - comp_cz)
            annotations.append({
                "id": f"bld:w{b['wid']}",
                "name": f"{cname}·{sec}侧楼",
                "type": "building",
                "label": "小区楼栋",
                "sub": f"约{b['floors']}层 · 点此标楼号",
                "x": b["x"],
                "z": b["z"],
                "h": b["h"],
                "lat": b["lat"],
                "lon": b["lon"],
                "prio": 3,
                "editable": True,
            })

    # F. Add curated verified local storefronts + full 802-shop Ruiheyuan index
    if area["id"] == "ruiheyuan":
        for cid, cname, ctype, clabel, csub, clon, clat, ch, cprio in RUIHEYUAN_CURATED:
            cx, cz = to_local_pt(clon, clat)
            annotations.append({
                "id": cid,
                "name": cname,
                "type": ctype,
                "label": clabel,
                "sub": csub,
                "x": round(cx, 1),
                "z": round(cz, 1),
                "h": ch,
                "lat": clat,
                "lon": clon,
                "prio": cprio,
            })
        ruihe_idx_file = ROOT / "public/recognition/ruihe-index.json"
        if ruihe_idx_file.exists():
            r_idx = json.loads(ruihe_idx_file.read_text(encoding="utf-8"))
            for row in r_idx.get("shops", []):
                sid, sname, slon, slat, saddr, scat = row[0], row[1], float(row[2]), float(row[3]), row[4] or "", row[5] or ""
                sx, sz = to_local_pt(slon, slat)
                if sx * sx + sz * sz > RADIUS_M * RADIUS_M or not sname:
                    continue
                rcat = resolve_poi_cat(scat if scat in AMENITY_TYPES else None, scat, None, None) or ("shop", "沿街商铺", 2)
                raw_pois.append({
                    "id": f"rshop:{sid}",
                    "name": sname[:24],
                    "type": rcat[0],
                    "label": rcat[1],
                    "sub": (saddr or rcat[1])[:24],
                    "x": round(sx, 1),
                    "z": round(sz, 1),
                    "h": 4.8,
                    "lat": round(slat, 6),
                    "lon": round(slon, 6),
                    "prio": rcat[2],
                })

    # G. Add general categorized POIs (deduplicating against already-added named buildings/bus stops)
    seen_all = set()
    final_list = []
    # Sort priority first so high-value curated/building/bus records win deduplication
    for p in sorted(annotations + raw_pois, key=lambda r: (r.get("prio", 2), r["type"] != "bus")):
        key = (p["type"], p["name"], round(p["x"] / 45), round(p["z"] / 45))
        if key in seen_all:
            continue
        seen_all.add(key)
        final_list.append(p)

    counts = Counter(p["type"] for p in final_list)
    print(
        f"[annotate] {area['id']} extracted {len(final_list)} annotations in {time.time() - t0:.1f}s: "
        + ", ".join(f"{k}={v}" for k, v in counts.most_common()),
        flush=True,
    )
    return final_list


def _patch_annotations_from_chunks(area: dict, out_dir: Path, pack: dict) -> list[dict]:
    to_local, _ = _make_projector_stdlib(area["lon"], area["lat"])
    annotations: list[dict] = []
    for sc in pack.get("streetChunks", []):
        st_path = out_dir / sc["file"]
        if not st_path.exists():
            continue
        data = json.loads(gzip.decompress(st_path.read_bytes()).decode("utf-8"))
        annotations.extend(data.get("pois", []))

    # Upgrade civic / community committee / police / townhall labels across all cities
    for a in annotations:
        nm = a.get("name", "")
        lb = a.get("label", "")
        if lb in ("居委/社区", "街道办", "派出所") or "居民委员会" in nm or "居委会" in nm or "社区中心" in nm:
            a["type"] = "civic"
            if "居民委员会" in nm or "居委会" in nm:
                a["label"] = "居委会"
                a["prio"] = 1

    # Apply verified Amap building numbers & curated landmarks for Ruiheyuan bound 1:1 to exact footprints
    if area["id"] == "ruiheyuan":
        fp_path = ROOT / "public/models/v1/ruiheyuan-5/footprints.geojson.gz"
        fp_by_wid: dict[int, tuple[float, float, float]] = {}
        if fp_path.exists():
            fp = json.loads(gzip.decompress(fp_path.read_bytes()).decode("utf-8"))
            for feat in fp.get("features", []):
                osm_str = (feat.get("properties") or {}).get("osm", "")
                if not osm_str.startswith("w"):
                    continue
                wid = int(osm_str[1:])
                if wid not in RUIHEYUAN_BUILDING_OVERRIDES:
                    continue
                g = feat["geometry"]
                ring = g["coordinates"][0] if g["type"] == "Polygon" else g["coordinates"][0][0]
                clon = sum(c[0] for c in ring) / len(ring)
                clat = sum(c[1] for c in ring) / len(ring)
                hm = float((feat.get("properties") or {}).get("height_m") or 16.0)
                fp_by_wid[wid] = (clat, clon, hm)

        override_ids = {f"bld:w{wid}" for wid in RUIHEYUAN_BUILDING_OVERRIDES}
        curated_ids = {row[0] for row in RUIHEYUAN_CURATED}
        drop_placeholder_compounds = {"瑞和苑", "安阁苑南区", "桃园新城瑞浦嘉苑", "桃园新城瑞浦嘉苑西区"}

        cleaned: list[dict] = []
        for a in annotations:
            if a.get("id") in override_ids or a.get("id") in curated_ids:
                continue
            # Remove generic "侧楼" placeholders in compounds that now have exact Amap building numbers
            if a.get("type") == "building" and "侧楼" in a.get("name", ""):
                if any(a["name"].startswith(c + "·") for c in drop_placeholder_compounds):
                    continue
            cleaned.append(a)
        annotations = cleaned

        for wid, (ov_name, ov_type, ov_label, ov_comp) in RUIHEYUAN_BUILDING_OVERRIDES.items():
            if wid not in fp_by_wid:
                continue
            clat, clon, hm = fp_by_wid[wid]
            lx, lz = to_local(clon, clat)
            floors = max(1, int(round(hm / 3.1)))
            sub_parts = [ov_comp] if ov_comp else []
            if floors >= 2 and ov_type == "building":
                sub_parts.append(f"{floors}层")
            annotations.append({
                "id": f"bld:w{wid}",
                "name": ov_name[:24],
                "type": ov_type,
                "label": ov_label,
                "sub": " · ".join(sub_parts)[:26],
                "x": round(lx, 1),
                "z": round(lz, 1),
                "h": round(hm + 2.2, 1),
                "lat": round(clat, 6),
                "lon": round(clon, 6),
                "prio": 1,
                "editable": ov_type == "building",
            })

        for cid, cname, ctype, clabel, csub, clon, clat, ch, cprio in RUIHEYUAN_CURATED:
            lx, lz = to_local(clon, clat)
            annotations.append({
                "id": cid,
                "name": cname,
                "type": ctype,
                "label": clabel,
                "sub": csub,
                "x": round(lx, 1),
                "z": round(lz, 1),
                "h": ch,
                "lat": round(clat, 6),
                "lon": round(clon, 6),
                "prio": cprio,
                "editable": False,
            })

    # Write updated POIs back into every street chunk so VR & AR immediately show every Amap building number
    block_width = pack["blockWidth"]

    def cell_of(x: float, z: float):
        gx = min(GRID_N - 1, max(0, int((x + HALF_M) / block_width)))
        gz = min(GRID_N - 1, max(0, int((z + HALF_M) / block_width)))
        return gx, gz

    by_cell = defaultdict(list)
    for a in annotations:
        by_cell[cell_of(a["x"], a["z"])].append(a)

    for sc in pack.get("streetChunks", []):
        st_path = out_dir / sc["file"]
        if not st_path.exists():
            continue
        data = json.loads(gzip.decompress(st_path.read_bytes()).decode("utf-8"))
        next_pois = by_cell.get((sc["gx"], sc["gz"]), [])
        if data.get("pois") != next_pois:
            data["pois"] = next_pois
            raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            tmp_path = st_path.with_suffix(".gz.tmp")
            tmp_path.write_bytes(gzip.compress(raw, compresslevel=7, mtime=0))
            tmp_path.replace(st_path)
            sc["bytes"] = st_path.stat().st_size

    return annotations


def enrich_pack(area: dict, refresh_overview_only: bool = False, fast_patch: bool = False):
    pack_id = f"{area['id']}-10km"
    out_dir = OUT_ROOT / pack_id
    pack_file = out_dir / "pack.json"
    if not pack_file.exists():
        print(f"[skip] {pack_id} not built yet", flush=True)
        return
    pack = json.loads(pack_file.read_text(encoding="utf-8"))
    if fast_patch:
        annotations = _patch_annotations_from_chunks(area, out_dir, pack)
    elif refresh_overview_only:
        annotations = []
        for sc in pack.get("streetChunks", []):
            st_path = out_dir / sc["file"]
            if not st_path.exists():
                continue
            data = json.loads(gzip.decompress(st_path.read_bytes()).decode("utf-8"))
            annotations.extend(data.get("pois", []))
    else:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import build_immersive_10km as builder

        pbf = builder.ensure_pbf(area["extract"])
        annotations = extract_rich_annotations(area, pbf)
        block_width = pack["blockWidth"]

        def cell_of(x: float, z: float):
            gx = min(GRID_N - 1, max(0, int((x + HALF_M) / block_width)))
            gz = min(GRID_N - 1, max(0, int((z + HALF_M) / block_width)))
            return gx, gz

        by_cell = defaultdict(list)
        for a in annotations:
            by_cell[cell_of(a["x"], a["z"])].append(a)

        # Update every street chunk's pois array in-place while preserving roads/trees/signals/crossings/water/signs!
        for sc in pack.get("streetChunks", []):
            st_path = out_dir / sc["file"]
            if not st_path.exists():
                continue
            data = json.loads(gzip.decompress(st_path.read_bytes()).decode("utf-8"))
            cell_items = by_cell.get((sc["gx"], sc["gz"]), [])
            data["pois"] = cell_items
            raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            gz_bytes = gzip.compress(raw, compresslevel=7, mtime=0)
            tmp_path = st_path.with_suffix(f".{os.getpid()}.tmp")
            tmp_path.write_bytes(gz_bytes)
            for attempt in range(5):
                try:
                    os.replace(tmp_path, st_path)
                    break
                except OSError:
                    time.sleep(0.15 * (attempt + 1))
            sc["bytes"] = st_path.stat().st_size

    # Extract concise named road labels from street chunks (for Amap-style street names on the overview map)
    lon0, lat0 = area["lon"], area["lat"]
    earth = 6378137.0
    cos_lat = math.cos(math.radians(lat0))
    y0 = math.asinh(math.tan(math.radians(lat0)))

    def local_to_geo(lx: float, lz: float):
        return (
            round(math.degrees(math.atan(math.sinh(y0 - lz / (earth * cos_lat)))), 6),
            round(lon0 + math.degrees(lx / (earth * cos_lat)), 6),
        )

    road_labels: list[dict] = []
    seen_road_grid: set[tuple] = set()
    for sc in pack.get("streetChunks", []):
        st_path = out_dir / sc["file"]
        if not st_path.exists():
            continue
        data = json.loads(gzip.decompress(st_path.read_bytes()).decode("utf-8"))
        for rd in data.get("roads", []):
            rname = (rd.get("n") or "").strip()
            rw = rd.get("w") or 0
            pts = rd.get("p") or []
            if not rname or rw < 4.5 or len(pts) < 2 or len(rname) > 14:
                continue
            if "隧道" in rname or "匝道" in rname or "立交" in rname:
                continue
            mid = pts[len(pts) // 2]
            rx, rz = float(mid[0]), float(mid[1])
            if math.hypot(rx, rz) > 4800:
                continue
            cell = (rname, round(rx / 180), round(rz / 180))
            if cell in seen_road_grid:
                continue
            seen_road_grid.add(cell)
            rlat, rlon = local_to_geo(rx, rz)
            road_labels.append({
                "id": f"rd:{rname}:{round(rx)}:{round(rz)}",
                "name": rname,
                "type": "road",
                "label": "道路",
                "sub": "",
                "lat": rlat,
                "lon": rlon,
                "h": 2.0,
                "prio": 1 if rw >= 8 else 2,
                "editable": False,
                "x": rx,
                "z": rz,
            })

    # Build a rich overview annotations.json.gz for the main 3D/2D map:
    # Prioritize ALL real buildings/compounds/gates/civic/schools/bus stops within 2.6 km FIRST, then outer prio-1 landmarks + roads!
    overview_items = []
    for a in sorted(
        annotations,
        key=lambda r: (
            0 if math.hypot(r["x"], r["z"]) <= 2600 else 1,
            r.get("prio", 2),
            math.hypot(r["x"], r["z"]),
        ),
    ):
        dist = math.hypot(a["x"], a["z"])
        if (dist <= 2800 and a.get("prio", 2) <= 2) or dist <= 1500 or (
            a.get("prio", 2) <= 1
            and a["type"]
            in ("metro", "bus", "compound", "civic", "hospital", "pharmacy", "market", "shop", "food", "bank", "school", "building", "gate")
        ):
            overview_items.append({
                "id": a["id"],
                "name": a["name"],
                "type": a["type"],
                "label": a["label"],
                "sub": a.get("sub", ""),
                "lat": a["lat"],
                "lon": a["lon"],
                "h": a.get("h", 8),
                "prio": a.get("prio", 2),
                "editable": bool(a.get("editable")),
            })
        if len(overview_items) >= 9500:
            break

    # Append up to 620 concise named surface road labels sorted closest to center first
    road_labels.sort(key=lambda r: (0 if math.hypot(r["x"], r["z"]) <= 1800 else 1, r["prio"], math.hypot(r["x"], r["z"])))
    for rd in road_labels[:620]:
        overview_items.append({
            "id": rd["id"],
            "name": rd["name"],
            "type": "road",
            "label": "道路",
            "sub": "",
            "lat": rd["lat"],
            "lon": rd["lon"],
            "h": 2.0,
            "prio": rd["prio"],
            "editable": False,
        })

    ann_path = out_dir / "annotations.json.gz"
    ann_raw = json.dumps(overview_items, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ann_tmp = ann_path.with_suffix(f".{os.getpid()}.tmp")
    ann_tmp.write_bytes(gzip.compress(ann_raw, compresslevel=7, mtime=0))
    for attempt in range(5):
        try:
            os.replace(ann_tmp, ann_path)
            break
        except OSError:
            time.sleep(0.15 * (attempt + 1))

    # Update pack.json file manifest & stats
    counts = Counter(a["type"] for a in annotations)
    pack["stats"]["pois"] = len(annotations)
    pack["stats"]["buildingsLabeled"] = counts["building"]
    pack["stats"]["shopsLabeled"] = (
        counts["shop"] + counts["market"] + counts["food"] + counts["pharmacy"] + counts["bank"]
    )
    pack["stats"]["busStops"] = counts["bus"]
    pack["stats"]["metroStops"] = counts["metro"]
    pack["stats"]["compounds"] = counts["compound"]
    pack["annotationsFile"] = "annotations.json.gz"
    pack["version"] = "2.4.0"

    file_map = {f["path"]: f for f in pack.get("files", [])}
    for sc in pack.get("streetChunks", []):
        file_map[sc["file"]] = {"path": sc["file"], "bytes": sc["bytes"]}
    file_map["annotations.json.gz"] = {"path": "annotations.json.gz", "bytes": ann_path.stat().st_size}
    pack["files"] = list(file_map.values())
    pack["totalBytes"] = sum(f["bytes"] for f in pack["files"])
    pack["totalMB"] = round(pack["totalBytes"] / (1024 * 1024), 2)

    pack_file.write_text(json.dumps(pack, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    _update_catalog_stdlib()
    print(
        f"[enriched] {pack_id}: {pack['totalMB']} MB | total_annotations={len(annotations)} "
        f"(buildings={counts['building']}, bus={counts['bus']}, metro={counts['metro']}, "
        f"compounds={counts['compound']}, civic={counts['civic']}, gates={counts['gate']}) | "
        f"overview={len(overview_items)} ({ann_path.stat().st_size // 1024} KB)",
        flush=True,
    )


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("areas", nargs="+", help="Area IDs or 'all'")
    ap.add_argument("--refresh-overview", action="store_true", help="Fast refresh of annotations.json.gz from enriched street chunks")
    ap.add_argument("--fast-patch", action="store_true", help="Stdlib-only fast patch of street chunks + road labels + expanded overview annotations.json.gz")
    args = ap.parse_args()
    all_areas = _load_areas_stdlib()
    targets = list(all_areas.keys()) if "all" in args.areas else args.areas
    for aid in targets:
        if aid not in all_areas:
            raise SystemExit(f"Unknown area: {aid}")
        enrich_pack(all_areas[aid], refresh_overview_only=args.refresh_overview, fast_patch=args.fast_patch)
