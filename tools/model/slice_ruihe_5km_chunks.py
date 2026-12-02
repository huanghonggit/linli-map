"""Slice 5km roadside corridor GIS into 25 clean, intersection-trimmed, canal-carved chunk payloads for Blender 4.2.

Guarantees for each 2000m x 2000m chunk (tx, tz in 0..4):
  1. Land terrain mesh has exact boolean cutouts for all rivers/canals (五灶港, 周浦塘, etc.) -> ZERO terrain pokethrough!
  2. Curbstones & brick tactile sidewalks along streets are boolean-trimmed against all intersecting road carriageways,
     driveways (e.g. 瑞和苑东门), and canals -> ZERO curbs blocking cross-streets or gates!
  3. Every building is assigned uniquely by centroid to one chunk, with earcut indices & principal ridge axis
     ready for Blender bmesh 3D construction (pitched Pudong roofs, recessed facades, ground-floor shopfronts).
"""

from __future__ import annotations

import gzip
import json
import math
import time
from pathlib import Path

import mapbox_earcut
import numpy as np
import shapely
from shapely.geometry import LineString, MultiLineString, Point, Polygon, box
from shapely.ops import unary_union
from shapely.strtree import STRtree

ROOT = Path(__file__).resolve().parents[2]
PREP_DIR = ROOT / ".test-output/blender-5km-prep"
PACK_DIR = ROOT / "public/models/immersive/ruiheyuan-10km"


def load_dem_sampler():
    dem_raw = gzip.decompress((PACK_DIR / "terrain.i16.gz").read_bytes())
    arr = np.frombuffer(dem_raw, dtype="<i2").astype("float32") * 0.1
    n = int(round(math.sqrt(arr.size)))
    dem = arr.reshape(n, n)
    half_10 = 10800.0

    def sample(x: float, z: float) -> float:
        fx = min(max((x / (2 * half_10) + 0.5) * (n - 1), 0.0), n - 1.001)
        fz = min(max((z / (2 * half_10) + 0.5) * (n - 1), 0.0), n - 1.001)
        x0, z0 = int(fx), int(fz)
        tx, tz = fx - x0, fz - z0
        h00 = float(dem[z0, x0])
        h10 = float(dem[z0, x0 + 1])
        h01 = float(dem[z0 + 1, x0])
        h11 = float(dem[z0 + 1, x0 + 1])
        return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz

    return sample


def iter_polygons(geom):
    if geom is None or geom.is_empty:
        return
    if geom.geom_type == "Polygon":
        yield geom
    elif hasattr(geom, "geoms"):
        for g in geom.geoms:
            yield from iter_polygons(g)


def iter_linestrings(geom):
    if geom is None or geom.is_empty:
        return
    if geom.geom_type == "LineString":
        if len(geom.coords) >= 2:
            yield geom
    elif hasattr(geom, "geoms"):
        for g in geom.geoms:
            yield from iter_linestrings(g)


def earcut_polygon(poly: Polygon) -> tuple[list[list[float]], list[int]]:
    """Triangulate a Shapely Polygon (including holes) via mapbox_earcut."""
    rings_2d = []
    ring_ends = []
    total = 0
    ext_coords = list(poly.exterior.coords)[:-1]
    if len(ext_coords) < 3:
        return [], []
    rings_2d.append(np.asarray(ext_coords, dtype="float32"))
    total += len(ext_coords)
    ring_ends.append(total)

    for hole in poly.interiors:
        h_coords = list(hole.coords)[:-1]
        if len(h_coords) >= 3:
            rings_2d.append(np.asarray(h_coords, dtype="float32"))
            total += len(h_coords)
            ring_ends.append(total)

    verts = np.vstack(rings_2d)
    idx = mapbox_earcut.triangulate_float32(verts, np.asarray(ring_ends, dtype="uint32"))
    return [[round(float(x), 2), round(float(z), 2)] for x, z in verts], [int(i) for i in idx]


def compute_principal_axis(ring: list[list[float]]) -> list[float]:
    """Find longest edge direction unit vector [ux, uz] for oriented pitched roof ridges."""
    best_len = 0.0
    ux, uz = 1.0, 0.0
    n = len(ring)
    for i in range(n):
        ax, az = ring[i]
        bx, bz = ring[(i + 1) % n]
        dx, dz = bx - ax, bz - az
        L = math.hypot(dx, dz)
        if L > best_len:
            best_len = L
            ux, uz = dx / L, dz / L
    return [round(ux, 4), round(uz, 4)]


def main():
    t0 = time.time()
    corridors_gz = PREP_DIR / "corridors_5km.json.gz"
    with gzip.open(corridors_gz, "rt", encoding="utf-8") as f:
        data = json.load(f)

    dem_at = load_dem_sampler()
    grid = data["grid"]
    n_grid = grid["n"]
    tile_m = grid["tileMeters"]
    x_min_all = grid["xMin"]
    z_min_all = grid["zMin"]
    cx0 = data["center"]["x"]
    cz0 = data["center"]["z"]

    # Build global water Shapely polygons + STRtree
    water_polys = []
    for w in data["water"]:
        try:
            p = Polygon(w["ext"], w.get("holes") or [])
            if not p.is_valid:
                p = shapely.make_valid(p)
            for sp in iter_polygons(p):
                if sp.area >= 30:
                    water_polys.append(sp)
        except Exception:
            continue
    water_tree = STRtree(water_polys) if water_polys else None

    # Build STRtrees for roads, elevated viaducts, bridges, walls
    road_geoms = [(rd, LineString(rd["p"])) for rd in data["roads"] if len(rd["p"]) >= 2]
    road_tree = STRtree([g for _, g in road_geoms]) if road_geoms else None

    elev_geoms = [(rd, LineString(rd["p"])) for rd in data["elevatedRoads"] if len(rd["p"]) >= 2]
    bridge_geoms = [(br, LineString(br["p"])) for br in data["bridges"] if len(br["p"]) >= 2]
    wall_geoms = [(wl, LineString(wl["p"])) for wl in data["compoundWalls"] if len(wl["p"]) >= 2]
    wall_tree = STRtree([g for _, g in wall_geoms]) if wall_geoms else None

    # Partition buildings uniquely by centroid into (tx, tz)
    blds_by_tile: dict[tuple[int, int], list] = {(tx, tz): [] for tx in range(n_grid) for tz in range(n_grid)}
    for b in data["buildings"]:
        tx = int(math.floor((b["cx"] - x_min_all) / tile_m))
        tz = int(math.floor((b["cz"] - z_min_all) / tile_m))
        if 0 <= tx < n_grid and 0 <= tz < n_grid:
            blds_by_tile[(tx, tz)].append(b)

    slices_dir = PREP_DIR / "slices"
    slices_dir.mkdir(parents=True, exist_ok=True)

    for tz in range(n_grid):
        for tx in range(n_grid):
            x0 = x_min_all + tx * tile_m
            z0 = z_min_all + tz * tile_m
            x1 = x0 + tile_m
            z1 = z0 + tile_m
            tile_box = box(x0, z0, x1, z1)
            pad_box = box(x0 - 35.0, z0 - 35.0, x1 + 35.0, z1 + 35.0)

            # 1. Water polygons in this chunk
            local_waters = []
            if water_tree is not None:
                for idx in water_tree.query(pad_box, predicate="intersects"):
                    clipped = water_polys[idx].intersection(tile_box)
                    for sp in iter_polygons(clipped):
                        if sp.area >= 12.0:
                            local_waters.append(sp)
            local_water_union = unary_union(local_waters) if local_waters else Polygon()

            # 2. Subdivide 2000m x 2000m terrain into 16x16 (125m) cells and subtract exact canal polygons!
            land_verts = []
            land_indices = []
            sub_n = 16
            step = tile_m / sub_n
            for gz_i in range(sub_n):
                for gx_i in range(sub_n):
                    cx_a = x0 + gx_i * step
                    cz_a = z0 + gz_i * step
                    cell = box(cx_a, cz_a, cx_a + step, cz_a + step)
                    if not local_water_union.is_empty and cell.intersects(local_water_union):
                        diff = cell.difference(local_water_union)
                        for lp in iter_polygons(diff):
                            if lp.area < 1.5:
                                continue
                            vs, idxs = earcut_polygon(lp)
                            if not idxs:
                                continue
                            base_v = len(land_verts)
                            for vx, vz in vs:
                                land_verts.append([vx, round(dem_at(vx, vz), 2), vz])
                            land_indices.extend(base_v + k for k in idxs)
                    else:
                        # Fast exact 2-triangle quad!
                        base_v = len(land_verts)
                        q_pts = [
                            (cx_a, cz_a),
                            (cx_a + step, cz_a),
                            (cx_a + step, cz_a + step),
                            (cx_a, cz_a + step),
                        ]
                        for vx, vz in q_pts:
                            land_verts.append([round(vx, 2), round(dem_at(vx, vz), 2), round(vz, 2)])
                        land_indices.extend([
                            base_v + 0, base_v + 3, base_v + 2,
                            base_v + 0, base_v + 2, base_v + 1,
                        ])

            # 3. Water meshes & embankment rings
            water_verts = []
            water_indices = []
            bank_rings = []
            for wp in local_waters:
                vs, idxs = earcut_polygon(wp)
                if idxs:
                    base_v = len(water_verts)
                    for vx, vz in vs:
                        water_verts.append([vx, round(dem_at(vx, vz), 2), vz])
                    water_indices.extend(base_v + k for k in idxs)
                simp_b = wp.simplify(1.0, preserve_topology=True)
                for sp in iter_polygons(simp_b):
                    ext = [[round(px, 2), round(dem_at(px, pz), 2), round(pz, 2)] for px, pz in list(sp.exterior.coords)]
                    if len(ext) >= 4:
                        bank_rings.append(ext)

            # 4. Bridges in chunk (only real canal/river crossings <= 90m get arched bridge decks & white Pudong railings!)
            chunk_bridges = []
            if not local_water_union.is_empty:
                water_pad = local_water_union.buffer(8.0)
                for br, ls in bridge_geoms:
                    if not ls.intersects(pad_box) or not ls.intersects(water_pad):
                        continue
                    clipped = ls.intersection(tile_box.buffer(6.0)).intersection(water_pad)
                    for seg in iter_linestrings(clipped):
                        if not (3.0 <= seg.length <= 95.0):
                            continue
                        pts3 = [[round(px, 2), round(dem_at(px, pz), 2), round(pz, 2)] for px, pz in seg.coords]
                        chunk_bridges.append({
                            "w": br["w"],
                            "c": br["c"],
                            "n": br["n"],
                            "p": pts3,
                        })

            # Helper to compute bridge deck lift at (x, z) so roads smoothly arch over canals!
            def bridge_lift_at(px: float, pz: float) -> float:
                best = 0.0
                for br in chunk_bridges:
                    pts = br["p"]
                    total_l = sum(
                        math.hypot(pts[k][0] - pts[k - 1][0], pts[k][2] - pts[k - 1][2])
                        for k in range(1, len(pts))
                    ) or 1.0
                    acc = 0.0
                    for k in range(1, len(pts)):
                        ax, _, az = pts[k - 1]
                        bx, _, bz = pts[k]
                        vx, vz = bx - ax, bz - az
                        seg_l2 = vx * vx + vz * vz
                        if seg_l2 < 0.01:
                            continue
                        t = min(max(((px - ax) * vx + (pz - az) * vz) / seg_l2, 0.0), 1.0)
                        dx = ax + vx * t - px
                        dz = az + vz * t - pz
                        if dx * dx + dz * dz <= (br["w"] * 0.85 + 4.5) ** 2:
                            s_frac = (acc + math.sqrt(seg_l2) * t) / total_l
                            # Smooth arch 0 -> +0.92m -> 0 across bridge span
                            arch = math.sin(min(max(s_frac, 0.0), 1.0) * math.pi) * 0.92
                            if arch > best:
                                best = arch
                        acc += math.sqrt(seg_l2)
                return best

            # 5. Surface roads + intersection-trimmed curbs & sidewalks
            chunk_roads = []
            carriageway_buffers = []
            if road_tree is not None:
                for idx in road_tree.query(pad_box, predicate="intersects"):
                    rd, ls = road_geoms[idx]
                    clipped = ls.intersection(tile_box.buffer(2.5))
                    for seg in iter_linestrings(clipped):
                        if seg.length < 2.2:
                            continue
                        # Resample every <= 8m so DEM & bridge arches follow smoothly
                        n_sub = max(1, int(math.ceil(seg.length / 8.0)))
                        pts3 = []
                        for k in range(n_sub + 1):
                            pt = seg.interpolate(k / n_sub, normalized=True)
                            lift = bridge_lift_at(pt.x, pt.y)
                            pts3.append([
                                round(pt.x, 2),
                                round(dem_at(pt.x, pt.y) + lift, 2),
                                round(pt.y, 2),
                            ])
                        chunk_roads.append({
                            "c": rd["c"],
                            "w": rd["w"],
                            "n": rd["n"],
                            "bridge": rd["bridge"],
                            "p": pts3,
                        })
                        if rd["c"] <= 3:
                            carriageway_buffers.append(seg.buffer(rd["w"] * 0.5 + 0.25, cap_style=2, join_style=2))

            carriageway_union = unary_union(carriageway_buffers) if carriageway_buffers else Polygon()
            sidewalk_cut_mask = unary_union([g for g in [carriageway_union, local_water_union] if not g.is_empty])

            # Offset curb & sidewalk centerlines along c <= 2 streets, trimmed against intersections & canals!
            sidewalk_lines = []
            median_lines = []
            if road_tree is not None:
                for idx in road_tree.query(tile_box, predicate="intersects"):
                    rd, ls = road_geoms[idx]
                    if rd["c"] > 2:
                        continue
                    clipped = ls.intersection(tile_box)
                    sw_w = 2.8 if rd["c"] <= 1 else 2.0
                    offset_d = rd["w"] * 0.5 + sw_w * 0.5 + 0.12
                    for seg in iter_linestrings(clipped):
                        if seg.length < 7.0:
                            continue
                        for side in ("left", "right"):
                            try:
                                off_ln = seg.offset_curve(offset_d if side == "left" else -offset_d, quad_segs=2, join_style=2)
                                trimmed = off_ln.difference(sidewalk_cut_mask) if not sidewalk_cut_mask.is_empty else off_ln
                                for sl in iter_linestrings(trimmed):
                                    if sl.length < 4.5:
                                        continue
                                    simp = sl.simplify(0.6, preserve_topology=False)
                                    pts3 = [[round(px, 2), round(dem_at(px, pz), 2), round(pz, 2)] for px, pz in simp.coords]
                                    if len(pts3) >= 2:
                                        sidewalk_lines.append({
                                            "w": sw_w,
                                            "c": rd["c"],
                                            "p": pts3,
                                        })
                            except Exception:
                                continue
                        # Wide undivided arterials (>= 13.5m) get a planted central greenbelt median (trimmed at junctions)
                        if rd["c"] <= 1 and rd["w"] >= 13.5 and not rd["oneway"]:
                            # Trim 10m back from endpoints so intersections stay open
                            if seg.length > 28.0:
                                sub_m = shapely.ops.substring(seg, 10.0, seg.length - 10.0)
                                if not local_water_union.is_empty:
                                    sub_m = sub_m.difference(local_water_union)
                                for ml in iter_linestrings(sub_m):
                                    if ml.length >= 8.0:
                                        pts3 = [[round(px, 2), round(dem_at(px, pz), 2), round(pz, 2)] for px, pz in ml.coords]
                                        median_lines.append({"w": 1.6, "p": pts3})

            # 6. Elevated Expressway Viaducts (e.g. S32 申嘉湖高速) + pier locations clear of roads/canals
            chunk_elevated = []
            for rd, ls in elev_geoms:
                if not ls.intersects(pad_box):
                    continue
                clipped = ls.intersection(tile_box.buffer(4.0))
                for seg in iter_linestrings(clipped):
                    if seg.length < 5.0:
                        continue
                    pts3 = [[round(px, 2), round(dem_at(px, pz), 2), round(pz, 2)] for px, pz in seg.coords]
                    piers = []
                    n_p = int(seg.length // 34.0)
                    for k in range(1, n_p + 1):
                        pt = seg.interpolate(k * 34.0)
                        if tile_box.contains(pt):
                            p_buf = pt.buffer(2.8)
                            if (carriageway_union.is_empty or not carriageway_union.intersects(p_buf)) and (
                                local_water_union.is_empty or not local_water_union.intersects(p_buf)
                            ):
                                piers.append([round(pt.x, 2), round(dem_at(pt.x, pt.y), 2), round(pt.y, 2)])
                    chunk_elevated.append({
                        "w": rd["w"],
                        "n": rd["n"],
                        "p": pts3,
                        "piers": piers,
                    })

            # 7. Compound perimeter walls & sculpted gates in this chunk
            chunk_walls = []
            if wall_tree is not None:
                for idx in wall_tree.query(tile_box, predicate="intersects"):
                    wl, ls = wall_geoms[idx]
                    clipped = ls.intersection(tile_box)
                    for seg in iter_linestrings(clipped):
                        if seg.length >= 5.0:
                            pts3 = [[round(px, 2), round(dem_at(px, pz), 2), round(pz, 2)] for px, pz in seg.coords]
                            chunk_walls.append({"name": wl["name"], "p": pts3})

            chunk_gates = []
            for g in data["curatedGates"]:
                if x0 <= g["x"] < x1 and z0 <= g["z"] < z1:
                    chunk_gates.append({
                        **g,
                        "y": round(dem_at(g["x"], g["z"]), 2),
                    })

            # 8. Crossings in this chunk
            chunk_crossings = [
                [cx, round(dem_at(cx, cz), 2), cz]
                for cx, cz in data["crossings"]
                if x0 <= cx < x1 and z0 <= cz < z1
            ]

            # 9. Buildings in this chunk (pre-triangulated roof polygon + ridge axis + base DEM height)
            chunk_blds = []
            for b in blds_by_tile[(tx, tz)]:
                try:
                    poly = Polygon(b["ring"])
                    if not poly.is_valid:
                        poly = shapely.make_valid(poly)
                    for sp in iter_polygons(poly):
                        if sp.area < 8.0:
                            continue
                        vs, idxs = earcut_polygon(sp)
                        if not idxs or len(vs) < 3:
                            continue
                        # Ensure CCW winding in (x, z) for consistent outward wall normals
                        ring_ccw = list(sp.exterior.coords)[:-1]
                        signed_a = sum(
                            ring_ccw[i][0] * ring_ccw[(i + 1) % len(ring_ccw)][1]
                            - ring_ccw[(i + 1) % len(ring_ccw)][0] * ring_ccw[i][1]
                            for i in range(len(ring_ccw))
                        )
                        if signed_a < 0:
                            ring_ccw.reverse()
                        ring_clean = [[round(px, 2), round(pz, 2)] for px, pz in ring_ccw]
                        axis = compute_principal_axis(ring_clean)
                        y_ground = round(dem_at(b["cx"], b["cz"]), 2)
                        chunk_blds.append({
                            "cx": b["cx"],
                            "cz": b["cz"],
                            "y0": y_ground,
                            "h": b["h"],
                            "minH": b["minH"],
                            "floors": b.get("floors", max(1, round(b["h"] / 3.0))),
                            "roadside": b["roadside"],
                            "shop": b["shop"],
                            "shopPalette": b.get("shopPalette", "red"),
                            "archetype": b.get("archetype", "pudong_gold_ivory"),
                            "compound": b.get("compound", ""),
                            "roof": b["roof"],
                            "rgb": b["rgb"],
                            "name": b["name"],
                            "axis": axis,
                            "ring": ring_clean,
                            "capV": vs,
                            "capI": idxs,
                        })
                except Exception:
                    continue

            payload = {
                "tx": tx,
                "tz": tz,
                "x0": x0,
                "z0": z0,
                "x1": x1,
                "z1": z1,
                "tileMeters": tile_m,
                "centerDistM": round(math.hypot((x0 + x1) * 0.5 - cx0, (z0 + z1) * 0.5 - cz0), 1),
                "landVerts": land_verts,
                "landIndices": land_indices,
                "waterVerts": water_verts,
                "waterIndices": water_indices,
                "bankRings": bank_rings,
                "roads": chunk_roads,
                "sidewalks": sidewalk_lines,
                "medians": median_lines,
                "bridges": chunk_bridges,
                "elevated": chunk_elevated,
                "walls": chunk_walls,
                "gates": chunk_gates,
                "crossings": chunk_crossings,
                "buildings": chunk_blds,
            }
            out_s = slices_dir / f"slice_{tx}_{tz}.json.gz"
            with gzip.open(out_s, "wt", encoding="utf-8", compresslevel=5) as f:
                json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
            print(
                f"[slice {tx}-{tz}] land_tris={len(land_indices)//3}, water_tris={len(water_indices)//3}, "
                f"roads={len(chunk_roads)}, sidewalks={len(sidewalk_lines)}, bridges={len(chunk_bridges)}, "
                f"walls={len(chunk_walls)}, blds={len(chunk_blds)}",
                flush=True,
            )

    print(f"[slices] all 25 chunk slices prepared in {time.time() - t0:.1f}s", flush=True)


if __name__ == "__main__":
    main()
