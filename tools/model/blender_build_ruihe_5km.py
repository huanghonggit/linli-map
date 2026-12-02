"""Headless Blender 4.2 LTS 5km Roadside Real-Scene Builder & Renderer (以瑞和苑东门为中心的方圆5公里).

Executed via:
  blender.exe --background --factory-startup --python tools/model/blender_build_ruihe_5km.py

Pipeline:
  1. Synthesizes a 1024x1024 Shanghai Pudong Street & Architectural PBR Material Atlas + Normal Map
     (granite curbstones, Pudong bridge parapets, permeable brick + yellow tactile sidewalks, mossy stone canal
     revetments, wrought-iron compound walls, Pudong 6-story apartment facades, civic facades, and ground-floor
     glazed commercial storefronts).
  2. For each of the 25 spatial 2km x 2km chunks covering the 5km radius around 瑞和苑东门:
     - Builds 3 consolidated meshes (`SatGroundAndRoofs`, `StreetCorridorAndFacades`, `CanalWater`) using `bpy`/`bmesh`:
       * Canal-carved DEM terrain + satellite-coupled multi-lane carriageways + satellite-UV-projected hipped/parapet roofs
       * 3D raised 16cm granite curbstones + brick/tactile sidewalks + planted median greenbelts
       * Sloped granite canal embankments + arched Pudong canal bridges with white stone/metal parapet railings (五灶港桥, etc.)
       * S32 申嘉湖高速 elevated box-girder viaduct + cylindrical concrete piers
       * Compound perimeter walls + sculpted 3D gatehouses for 瑞和苑·东门 & 瑞和苑·北门 (portal arch, guard booth, barrier arm)
       * Detailed roadside architecture with ground-floor commercial shopfront awnings & baked vertex Ambient Occlusion
     - Exports quantized WebP glTF 2.0 binary (`chunk_{tx}_{tz}.glb`, only 2-3 draw calls per chunk -> 60 FPS in WebGL!).
  3. Renders Blender 4.2 EEVEE high-resolution reference views at 瑞和苑东门 (street eye-level & low bird's-eye)
     to verify geometry, satellite UV alignment, canal bridges, and lighting directly from Blender.
  4. Writes `public/models/immersive/ruiheyuan-10km/blender_5km/manifest.json` & updates `pack.json`.
"""

from __future__ import annotations

import gzip
import json
import math
import os
import sys
import time
from pathlib import Path

import bpy
import bmesh
import numpy as np
from mathutils import Vector

ROOT = Path(__file__).resolve().parents[2]
PREP_DIR = ROOT / ".test-output/blender-5km-prep"
SLICES_DIR = PREP_DIR / "slices"
TEX_DIR = PREP_DIR / "textures"
PACK_DIR = ROOT / "public/models/immersive/ruiheyuan-10km"
OUT_DIR = PACK_DIR / "blender_5km"
RENDER_DIR = ROOT / ".test-output/blender-renders"


def to_blender_xyz(x: float, y_elev: float, z: float) -> tuple[float, float, float]:
    """Map Three.js local (x East, y Up, z South) -> Blender (X East, Y North = -z, Z Up = y)."""
    return (float(x), float(-z), float(y_elev))


def sat_uv(x: float, z: float, x0: float, z0: float, tile_m: float) -> tuple[float, float]:
    """Exact georeferenced UV in Blender image space (u=0 West..1 East, v=1 North..0 South)."""
    u = min(max((x - x0) / tile_m, 0.0005), 0.9995)
    v = min(max(1.0 - (z - z0) / tile_m, 0.0005), 0.9995)
    return (u, v)


def atlas_uv(u_rep: float, v_frac: float, band: int) -> tuple[float, float]:
    """Map (u_rep in [0..1] wrapped, v_frac in [0..1], band in 0..9) into padded 10-band atlas."""
    # Each band occupies 1/10th = 0.10 of V, with inner V padding so mipmaps NEVER bleed across bands!
    step = 0.10
    v_lo = band * step + 0.005
    v_hi = (band + 1) * step - 0.005
    vf = min(max(v_frac, 0.0), 1.0)
    return (float(u_rep), float(v_lo + vf * (v_hi - v_lo)))


def _save_float_png(arr: np.ndarray, out_path: Path, is_data: bool = False):
    H, W, _ = arr.shape
    bl_img = bpy.data.images.new("TmpAtlas", width=W, height=H, alpha=False, is_data=is_data)
    if is_data:
        bl_img.colorspace_settings.name = "Non-Color"
    bl_img.pixels.foreach_set(arr.ravel())
    bl_img.filepath_raw = str(out_path)
    bl_img.file_format = "PNG"
    bl_img.save()
    bpy.data.images.remove(bl_img)


def build_asphalt_pbr_maps(base_dir: Path) -> tuple[Path, Path, Path]:
    """Synthesize clean matte 512x512 Shanghai Pudong fine-grain slate asphalt PBR maps (Albedo, Normal, Roughness).
    Calibrated 1:1 to zhou-ruihe.webp & zhoujian-ruihe.webp: uniform matte mineral aggregate, ZERO repeating tar worms!
    """
    diff_p = base_dir / "pbr_asphalt_v4_diff.png"
    nor_p = base_dir / "pbr_asphalt_v4_nor.png"
    rough_p = base_dir / "pbr_asphalt_v4_rough.png"
    if diff_p.exists() and nor_p.exists() and rough_p.exists() and diff_p.stat().st_size > 10_000:
        return diff_p, nor_p, rough_p

    base_dir.mkdir(parents=True, exist_ok=True)
    S = 512
    rng = np.random.default_rng(20261204)
    raw_hi = rng.normal(0.0, 1.0, size=(S, S)).astype(np.float32)
    raw_mid = rng.normal(0.0, 1.0, size=(S // 4, S // 4)).astype(np.float32)
    raw_mid = np.repeat(np.repeat(raw_mid, 4, axis=0), 4, axis=1)
    for _ in range(4):
        raw_mid = (
            raw_mid
            + np.roll(raw_mid, 1, axis=0)
            + np.roll(raw_mid, -1, axis=0)
            + np.roll(raw_mid, 1, axis=1)
            + np.roll(raw_mid, -1, axis=1)
        ) * 0.2
    raw_lo = rng.normal(0.0, 1.0, size=(S // 16, S // 16)).astype(np.float32)
    raw_lo = np.repeat(np.repeat(raw_lo, 16, axis=0), 16, axis=1)
    for _ in range(7):
        raw_lo = (
            raw_lo
            + np.roll(raw_lo, 2, axis=0)
            + np.roll(raw_lo, -2, axis=0)
            + np.roll(raw_lo, 2, axis=1)
            + np.roll(raw_lo, -2, axis=1)
        ) * 0.2

    # Crisp fine mineral stone flecks + clean uniform matte slate-grey Pudong asphalt (#72777C)
    fleck = (raw_hi > 1.80).astype(np.float32) * 0.045 - (raw_hi < -1.90).astype(np.float32) * 0.035
    base = np.zeros((S, S, 4), dtype=np.float32)
    base[..., 3] = 1.0
    col_var = np.clip(raw_lo * 0.011 + raw_mid * 0.010 + raw_hi * 0.013 + fleck, -0.055, 0.055)
    base[..., 0] = np.clip(0.452 + col_var, 0.34, 0.58)
    base[..., 1] = np.clip(0.468 + col_var, 0.36, 0.60)
    base[..., 2] = np.clip(0.480 + col_var, 0.37, 0.62)

    hgt = np.clip(0.5 + raw_hi * 0.13 + raw_mid * 0.05, 0.0, 1.0)
    dx = np.roll(hgt, -1, axis=1) - np.roll(hgt, 1, axis=1)
    dy = np.roll(hgt, -1, axis=0) - np.roll(hgt, 1, axis=0)
    st = 1.65
    nx_n, ny_n, nz_n = -dx * st, -dy * st, np.ones_like(hgt)
    inv_l = 1.0 / np.sqrt(nx_n * nx_n + ny_n * ny_n + nz_n * nz_n)
    nor = np.ones((S, S, 4), dtype=np.float32)
    nor[..., 0] = nx_n * inv_l * 0.5 + 0.5
    nor[..., 1] = ny_n * inv_l * 0.5 + 0.5
    nor[..., 2] = nz_n * inv_l * 0.5 + 0.5

    rgh = np.ones((S, S, 4), dtype=np.float32)
    r_val = np.clip(0.90 + raw_lo * 0.025 + raw_hi * 0.02, 0.85, 0.96)
    rgh[..., 0] = r_val
    rgh[..., 1] = r_val
    rgh[..., 2] = r_val

    _save_float_png(base, diff_p, is_data=False)
    _save_float_png(nor, nor_p, is_data=True)
    _save_float_png(rgh, rough_p, is_data=True)
    return diff_p, nor_p, rough_p


def build_procedural_pbr_atlas(base_dir: Path) -> tuple[Path, Path, Path]:
    """Synthesize matched 1024x1920 (10 exact 192px bands) sRGB Albedo, Linear Normal & Linear Roughness Atlases.
    Calibrated 1:1 to real Shanghai Pudong photos (zhou-ruihe.webp, zhou-ruian.webp, zhoujian-ruihe.webp):
      - Band 0: Lower granite curbs (v=0..0.46) + Upper smooth clean plaster/metal (v=0.52..1.0, ZERO stripes!)
      - Band 1: Cool-grey interlocking sidewalk pavers + muted ochre tactile strip
      - Band 2: Canal granite revetment + mossy waterline
      - Band 3: White compound plinth + piers + wrought-iron fence + lush foliage backing
      - Band 4: Pudong 1-5F warm cream-buff residential facade with sky-reflective grey-blue glass (NOT black!)
      - Band 5: Pudong 6F pale sage-ivory top facade
      - Band 6: Civic / modern high-rise light concrete facade with sky-reflective glass
      - Band 7: Bright glazed commercial storefronts + roll-up shutter header + warm lit interior depth
      - Band 8: Lush Shanghai evergreen shrub foliage
      - Band 9: Clean architectural pitched roof tiles (weathered slate/terracotta, zero satellite tree bleed!)
    """
    diff_path = base_dir / "pbr_street_atlas_v4_diff.png"
    nor_path = base_dir / "pbr_street_atlas_v4_nor.png"
    rough_path = base_dir / "pbr_street_atlas_v4_rough.png"
    if diff_path.exists() and nor_path.exists() and rough_path.exists() and diff_path.stat().st_size > 30_000:
        return diff_path, nor_path, rough_path

    base_dir.mkdir(parents=True, exist_ok=True)
    W, bh = 1024, 192
    H = bh * 10
    img = np.zeros((H, W, 4), dtype=np.float32)
    img[..., 3] = 1.0
    hgt = np.full((H, W), 0.5, dtype=np.float32)
    rgh = np.full((H, W), 0.90, dtype=np.float32)

    rng = np.random.default_rng(20261204)
    fine_grain = rng.normal(0.0, 0.011, size=(H, W, 1)).astype(np.float32)
    micro_h = rng.normal(0.0, 0.025, size=(H, W)).astype(np.float32)
    xx = np.linspace(0.0, 1.0, W, endpoint=False, dtype=np.float32)[None, :]
    yy = np.linspace(0.0, 1.0, bh, endpoint=False, dtype=np.float32)[:, None]

    # Band 0: Lower (yy < 0.48) Granite Curbstone with subtle joints; Upper (yy >= 0.50) SMOOTH CLEAN STUCCO/METAL (ZERO stripes!)
    b0 = np.zeros((bh, W, 3), dtype=np.float32)
    b0[:] = np.array([0.82, 0.82, 0.80], dtype=np.float32)
    is_curb = (yy < 0.48).astype(np.float32)
    joint_x = (np.abs((xx * 8.0) % 1.0 - 0.5) > 0.482).astype(np.float32) * is_curb
    bevel_top = np.clip((yy - 0.36) / 0.12, 0.0, 1.0) * 0.06 * is_curb
    splash_bot = (1.0 - np.clip(yy / 0.14, 0.0, 1.0)) * 0.14 * is_curb
    smooth_grad = (0.94 + 0.06 * np.clip((yy - 0.50) / 0.50, 0.0, 1.0)) * (1.0 - is_curb) + is_curb
    b0 = b0 * smooth_grad[..., None] * (1.0 - joint_x[..., None] * 0.22 - splash_bot[..., None]) + bevel_top[..., None]
    img[0 * bh : 1 * bh, :, :3] = b0
    hgt[0 * bh : 1 * bh, :] = 0.54 - joint_x * 0.30 + bevel_top * 0.6
    rgh[0 * bh : 1 * bh, :] = 0.88 * (1.0 - is_curb) + (0.80 + splash_bot * 0.4) * is_curb

    # Band 1: zhou-ruian.webp Cool-Grey Herringbone Interlocking Pavers + Muted Realistic Ochre Tactile Strip
    b1 = np.zeros((bh, W, 3), dtype=np.float32)
    paver_cool = np.array([0.67, 0.69, 0.68], dtype=np.float32)
    paver_edge = np.array([0.60, 0.62, 0.61], dtype=np.float32)
    row_id = np.floor(yy * 12.0)
    col_u = (xx * 28.0 + (row_id % 2.0) * 0.5) % 1.0
    row_v = (yy * 12.0) % 1.0
    mortar = ((col_u < 0.072) | (row_v < 0.088)).astype(np.float32)
    edge_grey = ((yy < 0.14) | (yy > 0.86)).astype(np.float32)
    b1 = paver_cool * (1.0 - edge_grey[..., None]) + paver_edge * edge_grey[..., None]
    tactile = ((yy >= 0.44) & (yy <= 0.56)).astype(np.float32)
    ribs = np.sin(xx * 2.0 * math.pi * 72.0) * 0.5 + 0.5
    tac_col = np.array([0.74, 0.65, 0.42], dtype=np.float32) * (0.94 + ribs[..., None] * 0.10)
    b1 = b1 * (1.0 - tactile[..., None]) + tac_col * tactile[..., None]
    b1 = b1 * (1.0 - mortar[..., None] * (1.0 - tactile[..., None] * 0.65) * 0.20)
    img[1 * bh : 2 * bh, :, :3] = b1
    hgt[1 * bh : 2 * bh, :] = 0.55 - mortar * 0.28 + tactile * ribs * 0.24
    rgh[1 * bh : 2 * bh, :] = 0.89 - tactile * 0.06

    # Band 2: Canal Coursed Granite Revetment + Wet Mossy Waterline
    b2 = np.zeros((bh, W, 3), dtype=np.float32)
    stone_base = np.array([0.53, 0.53, 0.50], dtype=np.float32)
    course = np.floor(yy * 6.0)
    st_u = (xx * 12.0 + (course % 2.0) * 0.5) % 1.0
    st_v = (yy * 6.0) % 1.0
    st_joint = ((st_u < 0.06) | (st_v < 0.085)).astype(np.float32)
    moss_mix = (1.0 - np.clip(yy / 0.40, 0.0, 1.0)) ** 1.4
    moss_col = np.array([0.23, 0.31, 0.23], dtype=np.float32)
    b2 = stone_base * (1.0 - moss_mix[..., None] * 0.76) + moss_col * (moss_mix[..., None] * 0.76)
    b2 = b2 * (1.0 - st_joint[..., None] * 0.28)
    img[2 * bh : 3 * bh, :, :3] = b2
    hgt[2 * bh : 3 * bh, :] = 0.60 - st_joint * 0.40
    rgh[2 * bh : 3 * bh, :] = 0.90 - moss_mix * 0.38

    # Band 3: zhou-ruihe.webp White Plastered Plinth + White Piers + Dark Iron Fence + Lush Hedge!
    b3 = np.zeros((bh, W, 3), dtype=np.float32)
    plinth_mask = (yy < 0.34).astype(np.float32)
    coping_mask = ((yy >= 0.32) & (yy <= 0.38)).astype(np.float32)
    pier_mask = ((xx * 4.0) % 1.0 < 0.13).astype(np.float32)
    white_stone = np.array([0.86, 0.86, 0.83], dtype=np.float32)
    hedge_leaf = 0.85 + 0.30 * np.sin(xx * 190.0) * np.cos(yy * 74.0)
    hedge_bg = np.array([0.17, 0.29, 0.16], dtype=np.float32) * hedge_leaf[..., None]
    bars = (((xx * 52.0) % 1.0 < 0.20) | ((yy > 0.85) & (yy < 0.90)) | ((yy > 0.44) & (yy < 0.49))).astype(np.float32)
    iron_col = np.array([0.16, 0.18, 0.19], dtype=np.float32)
    upper = hedge_bg * (1.0 - bars[..., None]) + iron_col * bars[..., None]
    solid_mask = np.clip(plinth_mask + pier_mask, 0.0, 1.0)
    b3 = upper * (1.0 - solid_mask[..., None]) + white_stone * solid_mask[..., None]
    b3 = b3 * (1.0 - coping_mask[..., None] * 0.08) + coping_mask[..., None] * 0.04
    img[3 * bh : 4 * bh, :, :3] = b3
    hgt[3 * bh : 4 * bh, :] = 0.42 + solid_mask * 0.34 + bars * (1.0 - solid_mask) * 0.20
    rgh[3 * bh : 4 * bh, :] = 0.94 * (1.0 - solid_mask) * (1.0 - bars) + solid_mask * 0.88 + bars * (1.0 - solid_mask) * 0.38

    # Photoreal Shanghai Pudong Residential/Civic Facade Generator (sky-reflective realistic glass, subtle mullions, real AC & curtains!)
    def make_facade_pbr(wall_rgb, accent_rgb, glass_rgb, n_cols=4, n_rows=2, has_balcony=True):
        band_c = np.zeros((bh, W, 3), dtype=np.float32)
        band_c[:] = np.array(wall_rgb, dtype=np.float32)
        cu = (xx * n_cols) % 1.0
        cv = (yy * n_rows) % 1.0
        # Subtle floor-line plaster groove + drip band
        waist = ((cv < 0.055) | ((cv > 0.055) & (cv < 0.09))).astype(np.float32)
        band_c = band_c * (1.0 - waist[..., None] * 0.26) + np.array(accent_rgb, dtype=np.float32) * (waist[..., None] * 0.26)

        # Realistic Shanghai apartment window proportions (softer than cartoon grid, with recessed reveal shadow!)
        win = ((cu > 0.16) & (cu < 0.66) & (cv > 0.22) & (cv < 0.80)).astype(np.float32)
        reveal_shadow = (win * ((cv > 0.72) | (cu < 0.20))).astype(np.float32)
        sill_eyebrow = ((cu > 0.13) & (cu < 0.69) & ((cv >= 0.80) & (cv <= 0.86) | ((cv >= 0.17) & (cv <= 0.22)))).astype(np.float32)
        frame = (
            win
            * (
                (cu < 0.188)
                | (cu > 0.632)
                | (np.abs(cu - 0.41) < 0.014)
                | (cv < 0.252)
                | (cv > 0.768)
                | (np.abs(cv - 0.56) < 0.014)
            ).astype(np.float32)
        )
        # Subtle exterior anti-theft grille bars (防盗窗, zhou-ruihe.webp!)
        grille = (win * ((cu * 24.0) % 1.0 < 0.08) * (cv < 0.62)).astype(np.float32) * 0.28

        # Realistic sky-reflective glass (sRGB 0.36..0.56 -> soft cool daylight reflection, NEVER pitch-black!)
        bay_id = (np.floor(xx * n_cols) + np.floor(yy * n_rows) * 3.0) % 6.0
        curtain_light = ((bay_id == 1) | (bay_id == 4)).astype(np.float32) * 0.10
        curtain_warm = (bay_id == 2).astype(np.float32) * 0.06
        sky_grad = 0.80 + 0.38 * ((cv - 0.22) / 0.58)
        glass = np.broadcast_to(
            np.array(glass_rgb, dtype=np.float32)[None, None, :] * sky_grad[..., None],
            (bh, W, 3),
        ).copy()
        glass[..., 0] += curtain_light + curtain_warm
        glass[..., 1] += curtain_light + curtain_warm * 0.7
        glass[..., 2] += curtain_light * 0.92
        glass *= (1.0 - reveal_shadow[..., None] * 0.24)
        glass = glass * (1.0 - grille[..., None]) + np.array([0.74, 0.76, 0.76], dtype=np.float32) * grille[..., None]

        band_c = band_c * (1.0 - win[..., None]) + glass * win[..., None]
        band_c = band_c * (1.0 - frame[..., None]) + np.array([0.84, 0.85, 0.84], dtype=np.float32) * frame[..., None]
        band_c = band_c * (1.0 - sill_eyebrow[..., None] * 0.28) + np.array([0.88, 0.88, 0.86], dtype=np.float32) * (sill_eyebrow[..., None] * 0.28)

        ac = np.zeros_like(win)
        if has_balcony:
            # Subtle muted grey-beige AC louver niche beside window (zhou-ruihe.webp)
            ac = ((cu > 0.74) & (cu < 0.90) & (cv > 0.24) & (cv < 0.54)).astype(np.float32)
            louver = (0.78 + 0.16 * np.sin(cv * 2.0 * math.pi * 16.0))[..., None]
            ac_col = np.array([0.62, 0.60, 0.56], dtype=np.float32) * louver
            band_c = band_c * (1.0 - ac[..., None]) + ac_col * ac[..., None]

        # Subtle architectural weathering & floor-slab contact AO
        slab_ao = (1.0 - np.clip((cv - 0.91) / 0.09, 0.0, 1.0) * 0.13)[..., None]
        band_h = (
            0.60
            - win * 0.36
            + frame * 0.24
            + sill_eyebrow * 0.22
            + waist * 0.08
            - ac * (0.14 + 0.07 * np.sin(cv * 2.0 * math.pi * 16.0))
        )
        pure_glass = np.clip(win - frame, 0.0, 1.0)
        band_r = 0.92 * (1.0 - pure_glass - frame) + pure_glass * 0.10 + frame * 0.44
        return band_c * slab_ao, band_h, band_r

    # Band 4: zhou-ruihe.webp Soft Warm Cream-Buff Pudong 1-5F Residential Facade (#D6C4A1 + sky-reflective glass!)
    c4, h4, r4 = make_facade_pbr([0.84, 0.77, 0.63], [0.87, 0.87, 0.84], [0.40, 0.48, 0.53], n_cols=4, n_rows=2, has_balcony=True)
    img[4 * bh : 5 * bh, :, :3], hgt[4 * bh : 5 * bh, :], rgh[4 * bh : 5 * bh, :] = c4, h4, r4

    # Band 5: zhou-ruihe.webp Pale Sage-Ivory 6th Floor Upper Facade (#D8DED8 + sky-reflective glass!)
    c5, h5, r5 = make_facade_pbr([0.85, 0.87, 0.84], [0.72, 0.61, 0.48], [0.42, 0.50, 0.55], n_cols=4, n_rows=2, has_balcony=True)
    img[5 * bh : 6 * bh, :, :3], hgt[5 * bh : 6 * bh, :], rgh[5 * bh : 6 * bh, :] = c5, h5, r5

    # Band 6: zhoujian-ruihe.webp Soft Light Concrete Civic / Modern Apartment Facade (#D2D6D5 + sky-reflective glass!)
    c6, h6, r6 = make_facade_pbr([0.82, 0.84, 0.83], [0.68, 0.71, 0.73], [0.44, 0.52, 0.57], n_cols=5, n_rows=2, has_balcony=False)
    img[6 * bh : 7 * bh, :, :3], hgt[6 * bh : 7 * bh, :], rgh[6 * bh : 7 * bh, :] = c6, h6, r6

    # Band 7: Bright Interior-Lit Glazed Commercial Storefronts + Roll-Up Shutter Box (卷帘门盒) + Sky Reflection!
    b7 = np.zeros((bh, W, 3), dtype=np.float32)
    su = (xx * 4.0) % 1.0
    bay_idx = np.floor(xx * 4.0) % 4.0
    fascia_c = (
        (bay_idx == 0)[..., None] * np.array([0.66, 0.19, 0.17], dtype=np.float32)
        + (bay_idx == 1)[..., None] * np.array([0.16, 0.44, 0.28], dtype=np.float32)
        + (bay_idx == 2)[..., None] * np.array([0.18, 0.35, 0.56], dtype=np.float32)
        + (bay_idx == 3)[..., None] * np.array([0.66, 0.46, 0.20], dtype=np.float32)
    )
    pilaster = ((su < 0.065) | (su > 0.935)).astype(np.float32)
    shutter_box = ((su >= 0.065) & (su <= 0.935) & (yy >= 0.62) & (yy < 0.72)).astype(np.float32)
    glass_shop = ((su >= 0.075) & (su <= 0.925) & (yy >= 0.05) & (yy < 0.62)).astype(np.float32)
    # Thin modern aluminum storefront framing + double glass door in center
    mullion = (
        glass_shop
        * (
            (su < 0.092)
            | (su > 0.908)
            | (np.abs(su - 0.34) < 0.012)
            | (np.abs(su - 0.66) < 0.012)
            | (np.abs(su - 0.50) < 0.008)
            | (yy < 0.075)
            | (yy > 0.595)
            | (np.abs(yy - 0.49) < 0.012)
        ).astype(np.float32)
    )
    # Bright welcoming shop interior: warm LED ceiling band near top + shelving depth + crisp diagonal sky glint!
    ceil_glow = np.clip((yy - 0.44) / 0.18, 0.0, 1.0)
    shelf_bars = ((yy > 0.14) & (yy < 0.44) & (((yy * 28.0) % 1.0) < 0.18)).astype(np.float32)
    sky_glint = np.clip(1.0 - np.abs((su * 0.9 + yy * 0.65) - 0.72) * 5.2, 0.0, 1.0) * 0.22
    shop_int = (
        np.array([0.48, 0.53, 0.56], dtype=np.float32) * (1.0 - ceil_glow[..., None] * 0.48)
        + np.array([0.86, 0.82, 0.70], dtype=np.float32) * (ceil_glow[..., None] * 0.48)
        - shelf_bars[..., None] * 0.07
        + sky_glint[..., None]
    )
    stone_frame = np.array([0.83, 0.82, 0.79], dtype=np.float32)
    b7[:] = stone_frame
    fascia_mask = ((yy >= 0.72) & (yy <= 0.96) & (pilaster < 0.5)).astype(np.float32)
    b7 = b7 * (1.0 - fascia_mask[..., None]) + fascia_c * fascia_mask[..., None]
    b7 = b7 * (1.0 - shutter_box[..., None]) + np.array([0.36, 0.38, 0.40], dtype=np.float32) * shutter_box[..., None]
    b7 = b7 * (1.0 - glass_shop[..., None]) + np.clip(shop_int, 0.15, 0.95) * glass_shop[..., None]
    b7 = b7 * (1.0 - mullion[..., None]) + np.array([0.30, 0.33, 0.35], dtype=np.float32) * mullion[..., None]
    img[7 * bh : 8 * bh, :, :3] = b7
    hgt[7 * bh : 8 * bh, :] = 0.60 - glass_shop * 0.34 + mullion * 0.24 + shutter_box * 0.16 + fascia_mask * 0.18
    rgh[7 * bh : 8 * bh, :] = 0.88 * (1.0 - glass_shop) + np.clip(glass_shop - mullion, 0.0, 1.0) * 0.10 + mullion * 0.34

    # Band 8: Pure Lush Shanghai Evergreen Boxwood/Camphor Shrub Foliage (NO iron bars, NO white piers!)
    b8 = np.zeros((bh, W, 3), dtype=np.float32)
    leaf_w1 = np.sin(xx * 2.0 * math.pi * 46.0 + np.cos(yy * 2.0 * math.pi * 11.0) * 1.4)
    leaf_w2 = np.cos(xx * 2.0 * math.pi * 92.0 - yy * 2.0 * math.pi * 23.0)
    leaf_w3 = rng.normal(0.0, 0.18, size=(bh, W)).astype(np.float32)
    clump = np.clip(0.5 + 0.24 * leaf_w1 + 0.16 * leaf_w2 + leaf_w3, 0.0, 1.0)
    sun_top = 0.68 + 0.38 * yy
    deep_leaf = np.array([0.14, 0.25, 0.13], dtype=np.float32)
    bright_leaf = np.array([0.31, 0.47, 0.23], dtype=np.float32)
    b8 = (deep_leaf * (1.0 - clump[..., None]) + bright_leaf * clump[..., None]) * sun_top[..., None]
    img[8 * bh : 9 * bh, :, :3] = b8
    hgt[8 * bh : 9 * bh, :] = 0.32 + clump * 0.56
    rgh[8 * bh : 9 * bh, :] = 0.90 + (1.0 - clump) * 0.07

    # Band 9: Clean Shanghai Architectural Pitched Roof Tiles (weathered slate-terracotta courses, ZERO satellite tree bleed!)
    b9 = np.zeros((bh, W, 3), dtype=np.float32)
    tile_base = np.array([0.56, 0.51, 0.48], dtype=np.float32)
    course_v = (yy * 14.0) % 1.0
    rib_u = (xx * 42.0) % 1.0
    course_shadow = (course_v < 0.14).astype(np.float32)
    rib_hi = (np.sin(rib_u * 2.0 * math.pi) * 0.5 + 0.5)
    b9 = tile_base * (0.90 + rib_hi[..., None] * 0.12 - course_shadow[..., None] * 0.16)
    img[9 * bh : 10 * bh, :, :3] = b9
    hgt[9 * bh : 10 * bh, :] = 0.50 + rib_hi * 0.22 - course_shadow * 0.30
    rgh[9 * bh : 10 * bh, :] = 0.84 + course_shadow * 0.08

    img[:, :, :3] = np.clip(img[:, :, :3] + fine_grain, 0.02, 0.98)
    hgt = np.clip(hgt + micro_h, 0.0, 1.0)

    # Convert heightfield -> OpenGL tangent-space Normal Map (X+ right, Y+ up, Z+ out)
    dx = np.roll(hgt, -1, axis=1) - np.roll(hgt, 1, axis=1)
    dy = np.roll(hgt, -1, axis=0) - np.roll(hgt, 1, axis=0)
    strength = 2.2
    nx_n = -dx * strength
    ny_n = -dy * strength
    nz_n = np.ones_like(hgt)
    inv_len = 1.0 / np.sqrt(nx_n * nx_n + ny_n * ny_n + nz_n * nz_n)
    nor_rgba = np.ones((H, W, 4), dtype=np.float32)
    nor_rgba[..., 0] = nx_n * inv_len * 0.5 + 0.5
    nor_rgba[..., 1] = ny_n * inv_len * 0.5 + 0.5
    nor_rgba[..., 2] = nz_n * inv_len * 0.5 + 0.5

    rgh_rgba = np.ones((H, W, 4), dtype=np.float32)
    rgh_clamped = np.clip(rgh, 0.08, 0.98)
    rgh_rgba[..., 0] = rgh_clamped
    rgh_rgba[..., 1] = rgh_clamped
    rgh_rgba[..., 2] = rgh_clamped

    _save_float_png(img, diff_path, is_data=False)
    _save_float_png(nor_rgba, nor_path, is_data=True)
    _save_float_png(rgh_rgba, rough_path, is_data=True)
    return diff_path, nor_path, rough_path


class MeshAccumulator:
    """Fast pure-Python triangle/quad buffer converted in one shot into a Blender Mesh with UVs & Vertex Colors."""

    def __init__(self, name: str):
        self.name = name
        self.verts: list[tuple[float, float, float]] = []
        self.faces: list[tuple[int, int, int]] = []
        self.loop_uvs: list[float] = []
        self.loop_cols: list[float] = []

    def add_tri(self, p0, p1, p2, uv0, uv1, uv2, c0, c1, c2, force_up: bool = False):
        if force_up:
            cross_z = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0])
            if cross_z < 0.0:
                p1, p2 = p2, p1
                uv1, uv2 = uv2, uv1
                c1, c2 = c2, c1
        b = len(self.verts)
        self.verts.extend((p0, p1, p2))
        self.faces.append((b, b + 1, b + 2))
        self.loop_uvs.extend((uv0[0], uv0[1], uv1[0], uv1[1], uv2[0], uv2[1]))
        self.loop_cols.extend((*c0, 1.0, *c1, 1.0, *c2, 1.0))

    def add_quad(self, p0, p1, p2, p3, uv0, uv1, uv2, uv3, c0, c1, c2, c3, force_up: bool = False):
        if force_up:
            cross_z = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0])
            if cross_z < 0.0:
                p1, p3 = p3, p1
                uv1, uv3 = uv3, uv1
                c1, c3 = c3, c1
        b = len(self.verts)
        self.verts.extend((p0, p1, p2, p3))
        self.faces.append((b, b + 1, b + 2))
        self.faces.append((b, b + 2, b + 3))
        self.loop_uvs.extend((
            uv0[0], uv0[1], uv1[0], uv1[1], uv2[0], uv2[1],
            uv0[0], uv0[1], uv2[0], uv2[1], uv3[0], uv3[1],
        ))
        self.loop_cols.extend((
            *c0, 1.0, *c1, 1.0, *c2, 1.0,
            *c0, 1.0, *c2, 1.0, *c3, 1.0,
        ))

    def to_blender_object(self, mat: bpy.types.Material) -> bpy.types.Object | None:
        if not self.faces:
            return None
        mesh = bpy.data.meshes.new(self.name)
        n_v = len(self.verts)
        n_f = len(self.faces)
        n_l = n_f * 3

        v_flat = np.asarray(self.verts, dtype=np.float32).ravel()
        l_verts = np.asarray(self.faces, dtype=np.int32).ravel()
        l_start = np.arange(0, n_l, 3, dtype=np.int32)
        l_tot = np.full(n_f, 3, dtype=np.int32)

        mesh.vertices.add(n_v)
        mesh.vertices.foreach_set("co", v_flat)
        mesh.loops.add(n_l)
        mesh.loops.foreach_set("vertex_index", l_verts)
        mesh.polygons.add(n_f)
        mesh.polygons.foreach_set("loop_start", l_start)
        mesh.polygons.foreach_set("loop_total", l_tot)

        uv_layer = mesh.uv_layers.new(name="UVMap")
        uv_layer.data.foreach_set("uv", np.asarray(self.loop_uvs, dtype=np.float32))

        col_attr = mesh.color_attributes.new(name="Color", type="BYTE_COLOR", domain="CORNER")
        col_attr.data.foreach_set("color_srgb", np.asarray(self.loop_cols, dtype=np.float32))
        mesh.color_attributes.active_color = col_attr
        mesh.color_attributes.render_color_index = 0

        mesh.update(calc_edges=True)
        mesh.materials.append(mat)

        obj = bpy.data.objects.new(self.name, mesh)
        bpy.context.collection.objects.link(obj)
        return obj


def make_pbr_material(
    name: str,
    image_path: Path | None,
    base_rgba=(1.0, 1.0, 1.0, 1.0),
    roughness=0.88,
    metallic=0.04,
    normal_path: Path | None = None,
    rough_path: Path | None = None,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    mat.use_backface_culling = False
    nodes = mat.node_tree.nodes
    links = mat.node_tree.links
    nodes.clear()

    out = nodes.new("ShaderNodeOutputMaterial")
    bsdf = nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = 0.32 if roughness > 0.5 else 0.55

    vcol = nodes.new("ShaderNodeVertexColor")
    vcol.layer_name = "Color"

    if image_path is not None and image_path.exists():
        tex = nodes.new("ShaderNodeTexImage")
        tex.image = bpy.data.images.load(str(image_path), check_existing=True)
        tex.image.colorspace_settings.name = "sRGB"
        tex.extension = "REPEAT"
        mul = nodes.new("ShaderNodeMix")
        mul.data_type = "RGBA"
        mul.blend_type = "MULTIPLY"
        mul.inputs["Factor"].default_value = 1.0
        links.new(tex.outputs["Color"], mul.inputs[6])
        links.new(vcol.outputs["Color"], mul.inputs[7])
        links.new(mul.outputs[2], bsdf.inputs["Base Color"])
    else:
        mul = nodes.new("ShaderNodeMix")
        mul.data_type = "RGBA"
        mul.blend_type = "MULTIPLY"
        mul.inputs["Factor"].default_value = 1.0
        mul.inputs[6].default_value = base_rgba
        links.new(vcol.outputs["Color"], mul.inputs[7])
        links.new(mul.outputs[2], bsdf.inputs["Base Color"])

    # Strict linear color space (`Non-Color`) for Roughness & OpenGL Y+ Normal Map (Research Report Pillar 5!)
    if rough_path is not None and rough_path.exists():
        r_tex = nodes.new("ShaderNodeTexImage")
        r_tex.image = bpy.data.images.load(str(rough_path), check_existing=True)
        r_tex.image.colorspace_settings.name = "Non-Color"
        r_tex.extension = "REPEAT"
        links.new(r_tex.outputs["Color"], bsdf.inputs["Roughness"])

    if normal_path is not None and normal_path.exists():
        n_tex = nodes.new("ShaderNodeTexImage")
        n_tex.image = bpy.data.images.load(str(normal_path), check_existing=True)
        n_tex.image.colorspace_settings.name = "Non-Color"
        n_tex.extension = "REPEAT"
        nmap = nodes.new("ShaderNodeNormalMap")
        nmap.inputs["Strength"].default_value = 0.85
        links.new(n_tex.outputs["Color"], nmap.inputs["Color"])
        links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])

    links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def add_extruded_box(
    acc: MeshAccumulator,
    cx: float,
    y0: float,
    cz: float,
    sx: float,
    sy: float,
    sz: float,
    yaw: float,
    band: int,
    tint=(0.95, 0.95, 0.95),
    v_min: float = 0.56,
    v_max: float = 0.94,
    u_scale: float = 3.0,
):
    """Add an oriented 3D rectangular prism in Three.js local coordinates into `acc`."""
    ca, sa = math.cos(yaw), math.sin(yaw)
    hx, hz = sx * 0.5, sz * 0.5
    corners_2d = [(-hx, -hz), (hx, -hz), (hx, hz), (-hx, hz)]
    ring = [(cx + lx * ca + lz * sa, cz - lx * sa + lz * ca) for lx, lz in corners_2d]
    # Top cap (uses smooth upper half of band when band == 0)
    p_top = [to_blender_xyz(x, y0 + sy, z) for x, z in ring]
    c_top = tint
    vt0 = 0.56 if band == 0 else 0.50
    vt1 = 0.92 if band == 0 else 0.85
    acc.add_quad(
        p_top[0], p_top[3], p_top[2], p_top[1],
        atlas_uv(0.0, vt0, band), atlas_uv(0.25, vt0, band), atlas_uv(0.25, vt1, band), atlas_uv(0.0, vt1, band),
        c_top, c_top, c_top, c_top,
        force_up=True,
    )
    c_bot = (tint[0] * 0.82, tint[1] * 0.82, tint[2] * 0.82)
    for i in range(4):
        ax, az = ring[i]
        bx, bz = ring[(i + 1) % 4]
        u_len = max(0.20, math.hypot(bx - ax, bz - az) / u_scale)
        pa0 = to_blender_xyz(ax, y0, az)
        pb0 = to_blender_xyz(bx, y0, bz)
        pb1 = to_blender_xyz(bx, y0 + sy, bz)
        pa1 = to_blender_xyz(ax, y0 + sy, az)
        acc.add_quad(
            pb0, pa0, pa1, pb1,
            atlas_uv(0.0, v_min, band), atlas_uv(u_len, v_min, band),
            atlas_uv(u_len, v_max, band), atlas_uv(0.0, v_max, band),
            c_bot, c_bot, c_top, c_top,
        )


def add_stair_core_bay(
    acc: MeshAccumulator,
    cx: float,
    y0: float,
    cz: float,
    sx: float,
    h: float,
    sz: float,
    yaw: float,
    band: int,
    tint=(0.74, 0.63, 0.50),
):
    """Add a multi-story vertically tiled stairwell tower bay with a grounded 1F residential unit door + canopy."""
    ca, sa = math.cos(yaw), math.sin(yaw)
    hx, hz = sx * 0.5, sz * 0.5
    corners_2d = [(-hx, -hz), (hx, -hz), (hx, hz), (-hx, hz)]
    ring = [(cx + lx * ca + lz * sa, cz - lx * sa + lz * ca) for lx, lz in corners_2d]
    p_top = [to_blender_xyz(x, y0 + h, z) for x, z in ring]
    acc.add_quad(
        p_top[0], p_top[3], p_top[2], p_top[1],
        atlas_uv(0.0, 0.58, 0), atlas_uv(0.5, 0.58, 0), atlas_uv(0.5, 0.92, 0), atlas_uv(0.0, 0.92, 0),
        tint, tint, tint, tint,
        force_up=True,
    )
    # Ground floor residential unit entrance band (y0..y0+2.75m) cleanly separated from upper stairwell windows!
    door_h = min(2.75, h * 0.35)
    upper_h = max(0.5, h - door_h)
    n_strips = max(1, int(math.ceil((upper_h / 3.0) / 2.0)))
    dy = upper_h / n_strips
    c_bot_pl = (tint[0] * 0.78, tint[1] * 0.78, tint[2] * 0.78)
    c_door_frame = (0.32, 0.31, 0.30)
    c_door_panel = (0.44, 0.43, 0.42)
    for i in range(4):
        ax, az = ring[i]
        bx, bz = ring[(i + 1) % 4]
        edge_len = math.hypot(bx - ax, bz - az)
        is_front_face = edge_len > 1.2
        if is_front_face:
            # 1F unit entrance wall with clean recessed dark-bronze security door panel (no cropped black window!)
            acc.add_quad(
                to_blender_xyz(bx, y0, bz),
                to_blender_xyz(ax, y0, az),
                to_blender_xyz(ax, y0 + door_h, az),
                to_blender_xyz(bx, y0 + door_h, bz),
                atlas_uv(0.0, 0.58, 0), atlas_uv(0.6, 0.58, 0),
                atlas_uv(0.6, 0.94, 0), atlas_uv(0.0, 0.94, 0),
                c_bot_pl, c_bot_pl, tint, tint,
            )
            # Centered unit entrance security door leaf (middle 54% of face, protruding 0.03m to avoid z-fighting)
            ex_u, ez_u = (bx - ax) / edge_len, (bz - az) / edge_len
            enx, enz = ez_u, -ex_u
            if (ax + bx) * 0.5 - cx != 0.0 or (az + bz) * 0.5 - cz != 0.0:
                if (((ax + bx) * 0.5 - cx) * enx + ((az + bz) * 0.5 - cz) * enz) < 0:
                    enx, enz = -enx, -enz
            da_x = ax + (bx - ax) * 0.23 + enx * 0.03
            da_z = az + (bz - az) * 0.23 + enz * 0.03
            db_x = ax + (bx - ax) * 0.77 + enx * 0.03
            db_z = az + (bz - az) * 0.77 + enz * 0.03
            acc.add_quad(
                to_blender_xyz(db_x, y0 + 0.05, db_z),
                to_blender_xyz(da_x, y0 + 0.05, da_z),
                to_blender_xyz(da_x, y0 + min(2.25, door_h - 0.18), da_z),
                to_blender_xyz(db_x, y0 + min(2.25, door_h - 0.18), db_z),
                atlas_uv(0.05, 0.60, 0), atlas_uv(0.35, 0.60, 0),
                atlas_uv(0.35, 0.90, 0), atlas_uv(0.05, 0.90, 0),
                c_door_frame, c_door_frame, c_door_panel, c_door_panel,
            )
            # Upper stairwell window column
            for s_i in range(n_strips):
                ya = y0 + door_h + s_i * dy
                yb = y0 + door_h + (s_i + 1) * dy
                acc.add_quad(
                    to_blender_xyz(bx, ya, bz),
                    to_blender_xyz(ax, ya, az),
                    to_blender_xyz(ax, yb, az),
                    to_blender_xyz(bx, yb, bz),
                    atlas_uv(0.0, 0.04, band), atlas_uv(0.25, 0.04, band),
                    atlas_uv(0.25, 0.96, band), atlas_uv(0.0, 0.96, band),
                    tint, tint, tint, tint,
                )
        else:
            # Narrow return cheeks: 100% smooth plaster (Band 0 upper half, zero dark stripes!)
            acc.add_quad(
                to_blender_xyz(bx, y0, bz),
                to_blender_xyz(ax, y0, az),
                to_blender_xyz(ax, y0 + h, az),
                to_blender_xyz(bx, y0 + h, bz),
                atlas_uv(0.0, 0.56, 0), atlas_uv(0.25, 0.56, 0),
                atlas_uv(0.25, 0.94, 0), atlas_uv(0.0, 0.94, 0),
                c_bot_pl, c_bot_pl, tint, tint,
            )


def add_sculpted_gatehouse(acc: MeshAccumulator, gx: float, gy: float, gz: float, yaw: float, span: float):
    """Sculpt a realistic Shanghai Pudong residential compound entrance gatehouse (瑞和苑东门 / 北门) with grounded concrete plaza apron."""
    ca, sa = math.cos(yaw), math.sin(yaw)

    def loc(lx: float, lz: float) -> tuple[float, float]:
        # lx = across gate width, lz = forward along exit direction
        return (gx + lx * ca + lz * sa, gz - lx * sa + lz * ca)

    # 0. Grounded paved concrete entrance plaza apron (eliminates blurry green satellite ground under East Gate!)
    apron_w = span + 7.4
    apron_d = 11.0
    ap_x, ap_z = loc(0.4, 0.8)
    add_extruded_box(
        acc, ap_x, gy - 0.04, ap_z, apron_w, 0.14, apron_d, yaw,
        band=0, tint=(0.82, 0.82, 0.80), v_min=0.58, v_max=0.92,
    )

    # 1. Twin warm-stone smooth portal columns (zero vertical curb-joint stripes!) + plinth bases
    half_s = span * 0.5
    col_x1, col_z1 = loc(-half_s, 0.0)
    col_x2, col_z2 = loc(+half_s, 0.0)
    add_extruded_box(acc, col_x1, gy + 0.06, col_z1, 1.32, 0.62, 1.42, yaw, band=0, tint=(0.66, 0.63, 0.59), v_min=0.06, v_max=0.44)
    add_extruded_box(acc, col_x2, gy + 0.06, col_z2, 1.32, 0.62, 1.42, yaw, band=0, tint=(0.66, 0.63, 0.59), v_min=0.06, v_max=0.44)
    add_extruded_box(acc, col_x1, gy + 0.68, col_z1, 1.15, 4.18, 1.25, yaw, band=0, tint=(0.91, 0.87, 0.79))
    add_extruded_box(acc, col_x2, gy + 0.68, col_z2, 1.15, 4.18, 1.25, yaw, band=0, tint=(0.91, 0.87, 0.79))

    # 2. Overhanging smooth warm-stone portal lintel beam + terracotta cap molding
    add_extruded_box(acc, gx, gy + 4.45, gz, span + 2.4, 0.85, 1.95, yaw, band=0, tint=(0.89, 0.84, 0.75))
    add_extruded_box(acc, gx, gy + 5.30, gz, span + 2.8, 0.24, 2.25, yaw, band=0, tint=(0.66, 0.45, 0.36))

    # 3. Single-story glazed guard/security booth (门卫室, 1-story UV v_min=0.04..v_max=0.47, u_scale=12m -> 1 clean window row!)
    bx_g, bz_g = loc(half_s + 2.1, -0.6)
    add_extruded_box(
        acc, bx_g, gy + 0.06, bz_g, 2.7, 3.12, 3.2, yaw,
        band=6, tint=(0.94, 0.92, 0.88), v_min=0.04, v_max=0.47, u_scale=12.0,
    )
    add_extruded_box(acc, bx_g, gy + 3.18, bz_g, 3.05, 0.22, 3.55, yaw, band=0, tint=(0.64, 0.45, 0.37))

    # 4. Vehicle barrier cabinet & red-white arm (道闸)
    cab_x, cab_z = loc(-half_s + 0.95, 0.45)
    add_extruded_box(acc, cab_x, gy + 0.08, cab_z, 0.45, 1.12, 0.45, yaw, band=0, tint=(0.84, 0.61, 0.25))
    arm_x, arm_z = loc(-0.6, 0.45)
    add_extruded_box(acc, arm_x, gy + 1.00, arm_z, span * 0.58, 0.10, 0.10, yaw, band=0, tint=(0.90, 0.34, 0.28))


def add_street_lamp(acc: MeshAccumulator, x: float, y: float, z: float, arm_dx: float, arm_dz: float):
    """Add a sleek 8.2m Shanghai Pudong tapered curved-arm galvanized cobra-head street light pole (40 tris, smooth Band 0!)."""
    yaw = math.atan2(arm_dx, arm_dz)
    c_steel = (0.78, 0.81, 0.84)
    c_steel_hi = (0.83, 0.86, 0.89)
    # 1. Tapered galvanized mast (0..7.25m, smooth Band 0 upper!)
    add_extruded_box(acc, x, y, z, 0.16, 7.25, 0.16, yaw, band=0, tint=c_steel)
    # 2. Curved sweeping swan-neck outreach arm (2 angled segments arching cleanly toward carriageway!)
    a1x, a1z = x + arm_dx * 0.30, z + arm_dz * 0.30
    add_extruded_box(acc, a1x, y + 7.12, a1z, 0.085, 0.52, 0.56, yaw, band=0, tint=c_steel_hi)
    a2x, a2z = x + arm_dx * 1.05, z + arm_dz * 1.05
    add_extruded_box(acc, a2x, y + 7.60, a2z, 0.075, 0.10, 1.24, yaw, band=0, tint=c_steel_hi)
    # 3. Streamlined cobra-head LED luminaire
    lx, lz = x + arm_dx * 1.72, z + arm_dz * 1.72
    add_extruded_box(acc, lx, y + 7.54, lz, 0.26, 0.11, 0.56, yaw, band=0, tint=(0.48, 0.52, 0.58))


def add_tapered_hedge(
    acc: MeshAccumulator,
    ax: float,
    ay: float,
    az: float,
    bx: float,
    by: float,
    bz: float,
    nx: float,
    nz: float,
    half_bot: float,
    half_top: float,
    h_base: float,
    h_top: float,
):
    """Build an organic 3-face chamfered/tapered evergreen boxwood hedge prism (6 tris/seg, pure leafy Band 8!)."""
    seg = math.hypot(bx - ax, bz - az)
    if seg < 0.4:
        return
    u1 = seg / 2.6
    al_b = to_blender_xyz(ax + nx * half_bot, ay + h_base, az + nz * half_bot)
    ar_b = to_blender_xyz(ax - nx * half_bot, ay + h_base, az - nz * half_bot)
    bl_b = to_blender_xyz(bx + nx * half_bot, by + h_base, bz + nz * half_bot)
    br_b = to_blender_xyz(bx - nx * half_bot, by + h_base, bz - nz * half_bot)
    al_t = to_blender_xyz(ax + nx * half_top, ay + h_top, az + nz * half_top)
    ar_t = to_blender_xyz(ax - nx * half_top, ay + h_top, az - nz * half_top)
    bl_t = to_blender_xyz(bx + nx * half_top, by + h_top, bz + nz * half_top)
    br_t = to_blender_xyz(bx - nx * half_top, by + h_top, bz - nz * half_top)
    c_bot = (0.76, 0.80, 0.74)
    c_top = (1.02, 1.05, 0.96)
    acc.add_quad(
        al_t, ar_t, br_t, bl_t,
        atlas_uv(0.0, 0.15, 8), atlas_uv(0.0, 0.85, 8), atlas_uv(u1, 0.85, 8), atlas_uv(u1, 0.15, 8),
        c_top, c_top, c_top, c_top, force_up=True,
    )
    acc.add_quad(
        al_b, bl_b, bl_t, al_t,
        atlas_uv(0.0, 0.06, 8), atlas_uv(u1, 0.06, 8), atlas_uv(u1, 0.94, 8), atlas_uv(0.0, 0.94, 8),
        c_bot, c_bot, c_top, c_top,
    )
    acc.add_quad(
        br_b, ar_b, ar_t, br_t,
        atlas_uv(u1, 0.06, 8), atlas_uv(0.0, 0.06, 8), atlas_uv(0.0, 0.94, 8), atlas_uv(u1, 0.94, 8),
        c_bot, c_bot, c_top, c_top,
    )
    # Sealed trapezoidal end caps so hedge cuts at gates & driveways look solid!
    acc.add_quad(
        ar_b, al_b, al_t, ar_t,
        atlas_uv(0.0, 0.06, 8), atlas_uv(0.35, 0.06, 8), atlas_uv(0.35, 0.94, 8), atlas_uv(0.0, 0.94, 8),
        c_bot, c_bot, c_top, c_top,
    )
    acc.add_quad(
        bl_b, br_b, br_t, bl_t,
        atlas_uv(0.0, 0.06, 8), atlas_uv(0.35, 0.06, 8), atlas_uv(0.35, 0.94, 8), atlas_uv(0.0, 0.94, 8),
        c_bot, c_bot, c_top, c_top,
    )


SHOP_FASCIA_RGB = {
    "red": (0.76, 0.19, 0.17),
    "green": (0.14, 0.50, 0.30),
    "blue": (0.16, 0.37, 0.60),
    "ochre": (0.72, 0.44, 0.17),
}
SHOP_BAND7_U = {"red": 0.0, "green": 0.25, "blue": 0.50, "ochre": 0.75}


def _classify_shop_palette(name: str, cat: str) -> tuple[str, str]:
    nm = name or ""
    c = (cat or "").lower()
    if "京东大药房" in nm:
        return "red", "pharmacy"
    if "益丰" in nm or "复美" in nm or "好药师" in nm or "药房" in nm or "医药" in nm or c in ("pharmacy", "chemist"):
        return "green", "pharmacy"
    if "阳光超市" in nm:
        return "blue", "market"
    if "全家" in nm or "联华" in nm or "罗森" in nm or "银行" in nm or "移动" in nm or "联通" in nm or "电信" in nm or c in ("bank", "convenience", "mobile_phone", "telecommunication"):
        return "blue", "bank" if ("银行" in nm or c == "bank") else "shop"
    if "吉祥里" in nm or "超市" in nm or "生鲜" in nm or "果业" in nm or "巴比馒头" in nm or "红土地" in nm or c in ("supermarket", "greengrocer", "market"):
        return "red", "market"
    if c in ("restaurant", "food", "bakery", "cafe", "butcher", "deli") or any(k in nm for k in ("馒头", "面", "饭", "菜", "炒货", "煎饼", "茶", "烤", "肉", "包")):
        return "ochre", "food"
    return "ochre", "shop"


def load_5km_shops(pack_dir: Path, center_x: float, center_z: float, radius_m: float = 5000.0) -> list[dict]:
    """Load & deduplicate all real roadside shops within 5km of 瑞和苑东门 (featured + ruihe-index + annotations)."""
    with open(pack_dir / "pack.json", "r", encoding="utf-8") as fp:
        pk = json.load(fp)
    lat0 = float(pk["lat"])
    lon0 = float(pk["lon"])
    earth = 6378137.0
    rad = math.pi / 180.0
    sc = math.cos(lat0 * rad)
    y0_m = math.asinh(math.tan(lat0 * rad))

    def to_local(lat: float, lon: float) -> tuple[float, float]:
        return (
            earth * sc * (lon - lon0) * rad,
            earth * sc * (y0_m - math.asinh(math.tan(lat * rad))),
        )

    raw_items: list[dict] = [
        # Ground-truth verified storefronts from src/recognition/places.js
        {"name": "阳光超市", "cat": "market", "lat": 31.0913423, "lon": 121.5855067, "sub": "瑞阳路750号", "pal": "blue", "awning": "red"},
        {"name": "吉祥里生鲜超市", "cat": "market", "lat": 31.0908543, "lon": 121.587993, "sub": "周建路166号", "pal": "red", "awning": "red"},
        {"name": "益丰大药房", "cat": "pharmacy", "lat": 31.0925718, "lon": 121.5864812, "sub": "瑞安路214号", "pal": "green", "awning": "green"},
        {"name": "京东大药房", "cat": "pharmacy", "lat": 31.09132, "lon": 121.58855, "sub": "周建路141号", "pal": "red", "awning": "red"},
    ]

    ruihe_p = ROOT / "public/recognition/ruihe-index.json"
    if ruihe_p.exists():
        with open(ruihe_p, "r", encoding="utf-8") as fr:
            r_data = json.load(fr)
        for row in r_data.get("shops", []):
            if isinstance(row, list) and len(row) >= 4 and row[1]:
                raw_items.append({
                    "name": str(row[1]).strip(),
                    "lon": float(row[2]),
                    "lat": float(row[3]),
                    "sub": str(row[4]).strip() if len(row) > 4 and row[4] else "",
                    "cat": str(row[5]).strip() if len(row) > 5 and row[5] else "shop",
                })

    ann_p = pack_dir / "annotations.json.gz"
    if ann_p.exists():
        with gzip.open(ann_p, "rt", encoding="utf-8") as fa:
            anns = json.load(fa)
        for a in anns:
            t_a = a.get("type", "")
            if t_a in ("shop", "food", "market", "pharmacy", "bank") and a.get("name") and "lat" in a and "lon" in a:
                raw_items.append({
                    "name": str(a["name"]).strip(),
                    "lat": float(a["lat"]),
                    "lon": float(a["lon"]),
                    "sub": str(a.get("sub") or "").strip(),
                    "cat": t_a,
                })

    dedup: list[dict] = []
    for item in raw_items:
        nm = item["name"]
        if not nm or len(nm) > 26:
            continue
        x, z = to_local(item["lat"], item["lon"])
        if math.hypot(x - center_x, z - center_z) > radius_m:
            continue
        # Merge duplicates within 7m (keep first/curated entry, enrich missing address)
        dup = None
        for ex in dedup:
            d_ex = math.hypot(ex["x"] - x, ex["z"] - z)
            if d_ex < 2.4 or (d_ex < 12.0 and (ex["name"] == nm or nm in ex["name"] or ex["name"] in nm)):
                dup = ex
                break
        if dup is not None:
            if not dup["sub"] and item["sub"]:
                dup["sub"] = item["sub"]
            continue
        pal, norm_cat = _classify_shop_palette(nm, item.get("cat", "shop"))
        if item.get("pal"):
            pal = item["pal"]
        dedup.append({
            "name": nm,
            "cat": norm_cat,
            "pal": pal,
            "awning": item.get("awning", pal),
            "sub": item["sub"],
            "x": x,
            "z": z,
        })
    return dedup


def _point_in_ring(x: float, z: float, ring: list) -> bool:
    inside = False
    n = len(ring)
    for i in range(n):
        x1, z1 = ring[i]
        x2, z2 = ring[(i + 1) % n]
        if (z1 > z) != (z2 > z) and x < (x2 - x1) * (z - z1) / (z2 - z1 or 1e-6) + x1:
            inside = not inside
    return inside


def add_roadside_shop(
    acc: MeshAccumulator,
    cx: float,
    y_base: float,
    cz: float,
    fx: float,
    fz: float,
    width: float,
    depth: float,
    height: float,
    palette: str,
    awning_pal: str,
    embedded: bool = False,
    apron_reach: float = 1.4,
):
    """Build a clean, unmistakable low-poly Shanghai roadside 3D storefront unit (~38 tris):
    grounded plinth, glazed storefront glass/door (Band 7), side/rear stucco walls, protruding colored fascia signboard box,
    sloped rain awning, and solid flat parapet roof.
    """
    # Local basis: +rx = viewer's right across front facade, +fx = outward toward road!
    rx, rz = fz, -fx
    hw = width * 0.5
    hd = depth * 0.5
    sun_lit = 0.90 + 0.10 * max(-0.4, min(1.0, fx * 0.58 + fz * 0.46))

    def p(lx: float, ly: float, lz: float) -> tuple[float, float, float]:
        return to_blender_xyz(cx + rx * lx + fx * lz, y_base + ly, cz + rz * lx + fz * lz)

    u_pal = SHOP_BAND7_U.get(palette, 0.0)
    fascia_col = SHOP_FASCIA_RGB.get(palette, SHOP_FASCIA_RGB["ochre"])
    awn_col = SHOP_FASCIA_RGB.get(awning_pal, fascia_col)
    c_fasc = (fascia_col[0] * sun_lit, fascia_col[1] * sun_lit, fascia_col[2] * sun_lit)
    c_fasc_dark = (c_fasc[0] * 0.78, c_fasc[1] * 0.78, c_fasc[2] * 0.78)
    c_awn = (awn_col[0] * sun_lit * 0.92, awn_col[1] * sun_lit * 0.92, awn_col[2] * sun_lit * 0.92)
    c_wall = (0.91 * sun_lit, 0.89 * sun_lit, 0.85 * sun_lit)
    c_wall_bot = (0.76 * sun_lit, 0.75 * sun_lit, 0.72 * sun_lit)
    c_plinth = (0.56 * sun_lit, 0.55 * sun_lit, 0.53 * sun_lit)
    c_roof = (0.72, 0.73, 0.71)

    y_bot = -0.18
    y_pl = 0.28
    y_gl_top = 2.86
    y_fa_top = height  # ~3.82m
    f_out = hd + 0.40  # Fascia signboard protrudes +0.40m forward!

    # 0. Flush paved stone forecourt apron (Band 1 pure grey pavers v=0.58..0.94, strictly bounded BEFORE carriageway curb!)
    ap_w = hw + 0.42
    ap_front = hd + max(0.75, min(3.10, apron_reach))
    ap_y = 0.085
    c_ap = (0.94, 0.94, 0.92)
    u_ap = max(0.5, (width + 0.84) / 3.2)
    acc.add_quad(
        p(-ap_w, ap_y, -hd), p(ap_w, ap_y, -hd), p(ap_w, ap_y, ap_front), p(-ap_w, ap_y, ap_front),
        atlas_uv(0.0, 0.58, 1), atlas_uv(u_ap, 0.58, 1), atlas_uv(u_ap, 0.94, 1), atlas_uv(0.0, 0.94, 1),
        c_ap, c_ap, c_ap, c_ap, force_up=True,
    )
    # Raised granite doorway threshold step (+0.52m in front of storefront)
    st_f = hd + 0.52
    c_st = (0.76 * sun_lit, 0.76 * sun_lit, 0.74 * sun_lit)
    acc.add_quad(
        p(-hw, y_pl, hd), p(hw, y_pl, hd), p(hw, y_pl, st_f), p(-hw, y_pl, st_f),
        atlas_uv(0.0, 0.58, 0), atlas_uv(1.0, 0.58, 0), atlas_uv(1.0, 0.90, 0), atlas_uv(0.0, 0.90, 0),
        c_st, c_st, c_st, c_st, force_up=True,
    )
    acc.add_quad(
        p(-hw, ap_y, st_f), p(hw, ap_y, st_f), p(hw, y_pl, st_f), p(-hw, y_pl, st_f),
        atlas_uv(0.0, 0.08, 0), atlas_uv(1.0, 0.08, 0), atlas_uv(1.0, 0.42, 0), atlas_uv(0.0, 0.42, 0),
        c_plinth, c_plinth, c_st, c_st,
    )

    # 1. Grounded stone plinth collar (granite lower half of Band 0, v=0.06..0.44)
    acc.add_quad(
        p(-hw, y_bot, hd + 0.03), p(hw, y_bot, hd + 0.03), p(hw, y_pl, hd + 0.03), p(-hw, y_pl, hd + 0.03),
        atlas_uv(0.0, 0.06, 0), atlas_uv(1.0, 0.06, 0), atlas_uv(1.0, 0.44, 0), atlas_uv(0.0, 0.44, 0),
        c_plinth, c_plinth, c_plinth, c_plinth,
    )

    # 2. Front bright interior-lit glazed commercial storefront + roll-up shutter header box (Band 7, v=0.04..0.71)
    c_front_b = (0.90 * sun_lit, 0.90 * sun_lit, 0.90 * sun_lit)
    c_front_t = (1.02 * sun_lit, 1.02 * sun_lit, 1.02 * sun_lit)
    acc.add_quad(
        p(-hw, y_pl, hd), p(hw, y_pl, hd), p(hw, y_gl_top, hd), p(-hw, y_gl_top, hd),
        atlas_uv(u_pal + 0.008, 0.04, 7), atlas_uv(u_pal + 0.242, 0.04, 7),
        atlas_uv(u_pal + 0.242, 0.71, 7), atlas_uv(u_pal + 0.008, 0.71, 7),
        c_front_b, c_front_b, c_front_t, c_front_t,
    )

    # 3. Side & rear walls: 100% SMOOTH warm stucco (Band 0 UPPER half v=0.56..0.94 -> ZERO corrugated stripes!)
    # Left side (-hw)
    acc.add_quad(
        p(-hw, y_bot, -hd), p(-hw, y_bot, hd), p(-hw, y_fa_top, hd), p(-hw, y_fa_top, -hd),
        atlas_uv(0.0, 0.56, 0), atlas_uv(1.0, 0.56, 0), atlas_uv(1.0, 0.94, 0), atlas_uv(0.0, 0.94, 0),
        c_wall_bot, c_wall_bot, c_wall, c_wall,
    )
    # Right side (+hw)
    acc.add_quad(
        p(hw, y_bot, hd), p(hw, y_bot, -hd), p(hw, y_fa_top, -hd), p(hw, y_fa_top, hd),
        atlas_uv(0.0, 0.56, 0), atlas_uv(1.0, 0.56, 0), atlas_uv(1.0, 0.94, 0), atlas_uv(0.0, 0.94, 0),
        c_wall_bot, c_wall_bot, c_wall, c_wall,
    )
    if not embedded:
        # Rear wall (-hd)
        acc.add_quad(
            p(hw, y_bot, -hd), p(-hw, y_bot, -hd), p(-hw, y_fa_top, -hd), p(hw, y_fa_top, -hd),
            atlas_uv(0.0, 0.56, 0), atlas_uv(1.0, 0.56, 0), atlas_uv(1.0, 0.94, 0), atlas_uv(0.0, 0.94, 0),
            c_wall_bot, c_wall_bot, c_wall, c_wall,
        )

    # 4. Protruding 3D Colored Fascia Signboard Box (门头招牌箱: smooth Band 0 upper v=0.58..0.94, zero vertical ribs!)
    fw = hw + 0.06
    acc.add_quad(
        p(-fw, y_gl_top, f_out), p(fw, y_gl_top, f_out), p(fw, y_fa_top, f_out), p(-fw, y_fa_top, f_out),
        atlas_uv(0.1, 0.58, 0), atlas_uv(0.9, 0.58, 0), atlas_uv(0.9, 0.92, 0), atlas_uv(0.1, 0.92, 0),
        c_fasc_dark, c_fasc_dark, c_fasc, c_fasc,
    )
    # Fascia left/right/top/bottom returns
    acc.add_quad(
        p(-fw, y_gl_top, hd), p(-fw, y_gl_top, f_out), p(-fw, y_fa_top, f_out), p(-fw, y_fa_top, hd),
        atlas_uv(0.1, 0.58, 0), atlas_uv(0.4, 0.58, 0), atlas_uv(0.4, 0.92, 0), atlas_uv(0.1, 0.92, 0),
        c_fasc_dark, c_fasc_dark, c_fasc, c_fasc,
    )
    acc.add_quad(
        p(fw, y_gl_top, f_out), p(fw, y_gl_top, hd), p(fw, y_fa_top, hd), p(fw, y_fa_top, f_out),
        atlas_uv(0.1, 0.58, 0), atlas_uv(0.4, 0.58, 0), atlas_uv(0.4, 0.92, 0), atlas_uv(0.1, 0.92, 0),
        c_fasc_dark, c_fasc_dark, c_fasc, c_fasc,
    )
    acc.add_quad(
        p(-fw, y_fa_top, hd), p(fw, y_fa_top, hd), p(fw, y_fa_top, f_out), p(-fw, y_fa_top, f_out),
        atlas_uv(0.1, 0.58, 0), atlas_uv(0.9, 0.58, 0), atlas_uv(0.9, 0.92, 0), atlas_uv(0.1, 0.92, 0),
        c_fasc, c_fasc, c_fasc, c_fasc, force_up=True,
    )
    acc.add_quad(
        p(-fw, y_gl_top, f_out), p(fw, y_gl_top, f_out), p(fw, y_gl_top, hd), p(-fw, y_gl_top, hd),
        atlas_uv(0.1, 0.58, 0), atlas_uv(0.9, 0.58, 0), atlas_uv(0.9, 0.92, 0), atlas_uv(0.1, 0.92, 0),
        c_fasc_dark, c_fasc_dark, c_fasc_dark, c_fasc_dark,
    )

    # 5. Sloped rain awning canopy (雨棚 jutting +0.86m over sidewalk, smooth Band 0 upper!)
    a_out = hd + 0.86
    acc.add_quad(
        p(-hw, y_gl_top + 0.02, hd), p(hw, y_gl_top + 0.02, hd), p(hw, y_gl_top - 0.22, a_out), p(-hw, y_gl_top - 0.22, a_out),
        atlas_uv(0.1, 0.58, 0), atlas_uv(0.9, 0.58, 0), atlas_uv(0.9, 0.92, 0), atlas_uv(0.1, 0.92, 0),
        c_awn, c_awn, c_awn, c_awn, force_up=True,
    )

    # 6. Flat parapet roof deck + trim coping (smooth concrete Band 0 upper!)
    acc.add_quad(
        p(-hw, y_fa_top, -hd), p(hw, y_fa_top, -hd), p(hw, y_fa_top, hd), p(-hw, y_fa_top, hd),
        atlas_uv(0.1, 0.58, 0), atlas_uv(0.9, 0.58, 0), atlas_uv(0.9, 0.92, 0), atlas_uv(0.1, 0.92, 0),
        c_roof, c_roof, c_roof, c_roof, force_up=True,
    )


def build_chunk_scene(
    slice_data: dict,
    sat_png: Path,
    atlas_maps: tuple[Path, Path, Path],
    asphalt_maps: tuple[Path, Path, Path],
    all_shops: list[dict] | None = None,
):
    """Populate clean Blender scene with 6 consolidated PBR meshes:
    SatGround, RoadAsphalt (crisp seamless PBR asphalt!), SatRoofs, StreetCorridor, BuildingFacades (incl. 3D Shops!), CanalWater.
    """
    bpy.ops.wm.read_factory_settings(use_empty=True)
    atlas_diff, atlas_nor, atlas_rough = atlas_maps
    asph_diff, asph_nor, asph_rough = asphalt_maps

    x0 = float(slice_data["x0"])
    z0 = float(slice_data["z0"])
    tile_m = float(slice_data["tileMeters"])
    tx = int(slice_data["tx"])
    tz = int(slice_data["tz"])
    cheb_tile = max(abs(tx - 2), abs(tz - 2))

    sat_acc = MeshAccumulator(f"SatGround_{tx}_{tz}")
    road_acc = MeshAccumulator(f"RoadAsphalt_{tx}_{tz}")
    roof_acc = MeshAccumulator(f"SatRoofs_{tx}_{tz}")
    cor_acc = MeshAccumulator(f"StreetCorridor_{tx}_{tz}")
    bld_acc = MeshAccumulator(f"BuildingFacades_{tx}_{tz}")
    wat_acc = MeshAccumulator(f"CanalWater_{tx}_{tz}")
    chunk_tree_pits: list[list[float]] = []
    chunk_shrubs: list[list[float]] = []
    chunk_shops_out: list[dict] = []

    # ---------------- 1. Canal-Carved Land Terrain (Satellite Orthophoto Mapped) + Exact Surface Height Index ----------------
    l_verts = slice_data["landVerts"]
    l_idx = slice_data["landIndices"]
    c_land = (1.0, 1.0, 1.0)
    SG_CELL = 60.0
    sg_grid: dict[tuple[int, int], list[tuple[float, float, float, float, float, float, float, float, float]]] = {}
    for k in range(0, len(l_idx), 3):
        v0 = l_verts[l_idx[k]]
        v1 = l_verts[l_idx[k + 1]]
        v2 = l_verts[l_idx[k + 2]]
        sat_acc.add_tri(
            to_blender_xyz(v0[0], v0[1], v0[2]),
            to_blender_xyz(v1[0], v1[1], v1[2]),
            to_blender_xyz(v2[0], v2[1], v2[2]),
            sat_uv(v0[0], v0[2], x0, z0, tile_m),
            sat_uv(v1[0], v1[2], x0, z0, tile_m),
            sat_uv(v2[0], v2[2], x0, z0, tile_m),
            c_land, c_land, c_land,
            force_up=True,
        )
        t_rec = (v0[0], v0[1], v0[2], v1[0], v1[1], v1[2], v2[0], v2[1], v2[2])
        cx0 = int(math.floor(min(v0[0], v1[0], v2[0]) / SG_CELL))
        cx1 = int(math.floor(max(v0[0], v1[0], v2[0]) / SG_CELL))
        cz0 = int(math.floor(min(v0[2], v1[2], v2[2]) / SG_CELL))
        cz1 = int(math.floor(max(v0[2], v1[2], v2[2]) / SG_CELL))
        for cx_i in range(cx0, cx1 + 1):
            for cz_i in range(cz0, cz1 + 1):
                sg_grid.setdefault((cx_i, cz_i), []).append(t_rec)

    def sat_ground_y(x: float, z: float, fallback_y: float) -> float:
        """Exact barycentric elevation on SatGround triangles so roads/sidewalks NEVER sink beneath coarse terrain chords!"""
        tris = sg_grid.get((int(math.floor(x / SG_CELL)), int(math.floor(z / SG_CELL))))
        if not tris:
            return fallback_y
        best_y = fallback_y
        for x0t, y0t, z0t, x1t, y1t, z1t, x2t, y2t, z2t in tris:
            if x < min(x0t, x1t, x2t) - 0.05 or x > max(x0t, x1t, x2t) + 0.05:
                continue
            if z < min(z0t, z1t, z2t) - 0.05 or z > max(z0t, z1t, z2t) + 0.05:
                continue
            den = (z1t - z2t) * (x0t - x2t) + (x2t - x1t) * (z0t - z2t)
            if abs(den) < 1e-6:
                continue
            l0 = ((z1t - z2t) * (x - x2t) + (x2t - x1t) * (z - z2t)) / den
            l1 = ((z2t - z0t) * (x - x2t) + (x0t - x2t) * (z - z2t)) / den
            l2 = 1.0 - l0 - l1
            if l0 >= -0.02 and l1 >= -0.02 and l2 >= -0.02:
                ty = l0 * y0t + l1 * y1t + l2 * y2t
                if ty > best_y:
                    best_y = ty
        return best_y

    # ---------------- 2. Sunken Canal Bed, Stone Revetments & Pudong Water ----------------
    w_verts = slice_data["waterVerts"]
    w_idx = slice_data["waterIndices"]
    c_bed = (0.58, 0.64, 0.60)
    c_wat = (0.86, 0.94, 0.92)
    for k in range(0, len(w_idx), 3):
        v0 = w_verts[w_idx[k]]
        v1 = w_verts[w_idx[k + 1]]
        v2 = w_verts[w_idx[k + 2]]
        # Sunken canal bed (-1.55m) mapped to satellite water tone
        sat_acc.add_tri(
            to_blender_xyz(v0[0], v0[1] - 1.55, v0[2]),
            to_blender_xyz(v1[0], v1[1] - 1.55, v1[2]),
            to_blender_xyz(v2[0], v2[1] - 1.55, v2[2]),
            sat_uv(v0[0], v0[2], x0, z0, tile_m),
            sat_uv(v1[0], v1[2], x0, z0, tile_m),
            sat_uv(v2[0], v2[2], x0, z0, tile_m),
            c_bed, c_bed, c_bed,
            force_up=True,
        )
        # Reflective Pudong river water surface (-0.62m below bank!)
        wat_acc.add_tri(
            to_blender_xyz(v0[0], v0[1] - 0.62, v0[2]),
            to_blender_xyz(v1[0], v1[1] - 0.62, v1[2]),
            to_blender_xyz(v2[0], v2[1] - 0.62, v2[2]),
            sat_uv(v0[0], v0[2], x0, z0, tile_m),
            sat_uv(v1[0], v1[2], x0, z0, tile_m),
            sat_uv(v2[0], v2[2], x0, z0, tile_m),
            c_wat, c_wat, c_wat,
            force_up=True,
        )

    # Sloped stone revetment walls + top granite coping along every canal bank!
    for ring in slice_data["bankRings"]:
        u_acc = 0.0
        for i in range(len(ring) - 1):
            ax, ay, az = ring[i]
            bx, by, bz = ring[i + 1]
            seg = math.hypot(bx - ax, bz - az)
            if seg < 0.25:
                continue
            u0 = u_acc / 6.0
            u1 = (u_acc + seg) / 6.0
            u_acc += seg
            # Revetment wall (double-sided via backface_culling=False!) from y+0.14 down to y-1.55
            p_a_top = to_blender_xyz(ax, ay + 0.14, az)
            p_b_top = to_blender_xyz(bx, by + 0.14, bz)
            p_b_bot = to_blender_xyz(bx, by - 1.55, bz)
            p_a_bot = to_blender_xyz(ax, ay - 1.55, az)
            cor_acc.add_quad(
                p_a_bot, p_b_bot, p_b_top, p_a_top,
                atlas_uv(u0, 0.04, 2), atlas_uv(u1, 0.04, 2),
                atlas_uv(u1, 0.95, 2), atlas_uv(u0, 0.95, 2),
                (0.68, 0.70, 0.66), (0.68, 0.70, 0.66),
                (0.95, 0.94, 0.91), (0.95, 0.94, 0.91),
            )

    # ---------------- 3. Crisp Seamless PBR Asphalt Roads + Painted Chinese Lane Markings & Storm Grates ----------------
    def asph_uv(wx: float, wz: float) -> tuple[float, float]:
        # World-planar 6m x 6m tiling -> zero UV seams at road intersections & crisp close-up mineral grain!
        return (wx / 6.0, wz / 6.0)

    def add_road_stripe(x0s, y0s, z0s, x1s, y1s, z1s, nx_u, nz_u, half_w, col):
        cor_acc.add_quad(
            to_blender_xyz(x0s + nx_u * half_w, y0s, z0s + nz_u * half_w),
            to_blender_xyz(x0s - nx_u * half_w, y0s, z0s - nz_u * half_w),
            to_blender_xyz(x1s - nx_u * half_w, y1s, z1s - nz_u * half_w),
            to_blender_xyz(x1s + nx_u * half_w, y1s, z1s + nz_u * half_w),
            atlas_uv(0.2, 0.8, 0), atlas_uv(0.8, 0.8, 0), atlas_uv(0.8, 0.9, 0), atlas_uv(0.2, 0.9, 0),
            col, col, col, col,
            force_up=True,
        )

    for rd in slice_data["roads"]:
        raw_pts = rd["p"]
        if len(raw_pts) < 2:
            continue
        # Subdivide road segments longer than 14m so asphalt tracks SatGround hills smoothly with zero chord clipping!
        pts = [raw_pts[0]]
        for k_s in range(len(raw_pts) - 1):
            p0s, p1s = raw_pts[k_s], raw_pts[k_s + 1]
            sl = math.hypot(p1s[0] - p0s[0], p1s[2] - p0s[2])
            if sl > 14.0:
                n_sub = int(math.ceil(sl / 14.0))
                for s_i in range(1, n_sub):
                    tf = s_i / n_sub
                    sx_i = p0s[0] + (p1s[0] - p0s[0]) * tf
                    sy_i = p0s[1] + (p1s[1] - p0s[1]) * tf
                    sz_i = p0s[2] + (p1s[2] - p0s[2]) * tf
                    pts.append([sx_i, sy_i, sz_i])
            pts.append(p1s)

        cls_id = int(rd["c"])
        w = float(rd["w"])
        hw = w * 0.5
        # Strictly layered vertical offset by road hierarchy so main roads sit cleanly over SatGround & side lanes!
        y_off = 0.106 if cls_id == 0 else (0.094 if cls_id == 1 else (0.080 if cls_id == 2 else 0.064))

        normals = []
        n_pts = len(pts)
        for i in range(n_pts):
            p_prev = pts[max(0, i - 1)]
            p_next = pts[min(n_pts - 1, i + 1)]
            dx = p_next[0] - p_prev[0]
            dz = p_next[2] - p_prev[2]
            L = math.hypot(dx, dz) or 1.0
            normals.append((-dz / L, dx / L))

        # Slight crown brightness + darker gutter AO along curbs (matches zhou-ruihe.webp realistic weathered asphalt!)
        c_center = (1.02, 1.02, 1.03) if cls_id <= 2 else (1.06, 1.05, 1.04)
        c_gutter = (0.78, 0.79, 0.80) if cls_id <= 2 else (0.86, 0.86, 0.86)
        c_white_line = (0.94, 0.95, 0.95)
        c_yellow_line = (0.95, 0.78, 0.30)
        s_acc = 0.0
        for i in range(n_pts - 1):
            ax, ay, az = pts[i]
            bx, by, bz = pts[i + 1]
            nax, naz = normals[i]
            nbx, nbz = normals[i + 1]
            seg_len = math.hypot(bx - ax, bz - az)
            if seg_len < 0.15:
                continue

            alx, alz = ax + nax * hw, az + naz * hw
            arx, arz = ax - nax * hw, az - naz * hw
            blx, blz = bx + nbx * hw, bz + nbz * hw
            brx, brz = bx - nbx * hw, bz - nbz * hw

            ya_base = max(sat_ground_y(ax, az, ay), sat_ground_y(alx, alz, ay), sat_ground_y(arx, arz, ay))
            yb_base = max(sat_ground_y(bx, bz, by), sat_ground_y(blx, blz, by), sat_ground_y(brx, brz, by))
            ya = ya_base + y_off
            yb = yb_base + y_off
            pa_l = to_blender_xyz(alx, ya - 0.012, alz)
            pa_c = to_blender_xyz(ax, ya + 0.016, az)
            pa_r = to_blender_xyz(arx, ya - 0.012, arz)
            pb_l = to_blender_xyz(blx, yb - 0.012, blz)
            pb_c = to_blender_xyz(bx, yb + 0.016, bz)
            pb_r = to_blender_xyz(brx, yb - 0.012, brz)

            # Paved carriageways use dedicated crisp PBR Asphalt (`road_acc`)
            road_acc.add_quad(
                pa_l, pa_c, pb_c, pb_l,
                asph_uv(alx, alz), asph_uv(ax, az), asph_uv(bx, bz), asph_uv(blx, blz),
                c_gutter, c_center, c_center, c_gutter, force_up=True,
            )
            road_acc.add_quad(
                pa_c, pa_r, pb_r, pb_c,
                asph_uv(ax, az), asph_uv(arx, arz), asph_uv(brx, brz), asph_uv(bx, bz),
                c_center, c_gutter, c_gutter, c_center, force_up=True,
            )

            dx_u = (bx - ax) / seg_len
            dz_u = (bz - az) / seg_len
            nx_s, nz_s = -dz_u, dx_u

            # Crisp solid white curb edge lines on arterial/collector streets (w >= 6.8m)
            if cls_id <= 2 and w >= 6.8 and seg_len >= 1.2:
                edge_off = hw - 0.34
                for sgn_e in (-1.0, 1.0):
                    add_road_stripe(
                        ax + nax * edge_off * sgn_e, ya + 0.014, az + naz * edge_off * sgn_e,
                        bx + nbx * edge_off * sgn_e, yb + 0.014, bz + nbz * edge_off * sgn_e,
                        nx_s, nz_s, 0.075, c_white_line,
                    )
                # Gutter stormwater cast-iron drainage grates (雨水箅子) every ~32m on arterials
                if cls_id <= 1:
                    g_step = 32.0
                    gd = (g_step - (s_acc % g_step)) % g_step
                    while gd + 1.0 <= seg_len:
                        tg = gd / seg_len
                        gx_g = ax + (bx - ax) * tg + nx_s * (hw - 0.22)
                        gy_g = ya + (yb - ya) * tg + 0.010
                        gz_g = az + (bz - az) * tg + nz_s * (hw - 0.22)
                        add_road_stripe(
                            gx_g - dx_u * 0.36, gy_g, gz_g - dz_u * 0.36,
                            gx_g + dx_u * 0.36, gy_g, gz_g + dz_u * 0.36,
                            nx_s, nz_s, 0.18, (0.20, 0.22, 0.23),
                        )
                        gd += g_step

            # Double solid yellow centerlines on wide arterials (w >= 11.2m), or dashed white/yellow dividers!
            if cls_id <= 2 and w >= 11.2 and seg_len >= 2.0:
                for y_off_c in (-0.15, 0.15):
                    add_road_stripe(
                        ax + nax * y_off_c, ya + 0.026, az + naz * y_off_c,
                        bx + nbx * y_off_c, yb + 0.026, bz + nbz * y_off_c,
                        nx_s, nz_s, 0.065, c_yellow_line,
                    )
                # Additional white dashed lane dividers on left & right halves!
                dash_step = 9.0
                d = (dash_step - (s_acc % dash_step)) % dash_step
                lane_off = hw * 0.50
                while d + 3.4 <= seg_len:
                    t0_d = d / seg_len
                    t1_d = (d + 3.2) / seg_len
                    for l_sgn in (-1.0, 1.0):
                        mx0 = ax + (bx - ax) * t0_d + nx_s * lane_off * l_sgn
                        my0_d = ya + (yb - ya) * t0_d + 0.022
                        mz0 = az + (bz - az) * t0_d + nz_s * lane_off * l_sgn
                        mx1 = ax + (bx - ax) * t1_d + nx_s * lane_off * l_sgn
                        my1_d = ya + (yb - ya) * t1_d + 0.022
                        mz1 = az + (bz - az) * t1_d + nz_s * lane_off * l_sgn
                        add_road_stripe(mx0, my0_d, mz0, mx1, my1_d, mz1, nx_s, nz_s, 0.075, c_white_line)
                    d += dash_step
            elif cls_id <= 2 and w >= 6.8 and seg_len >= 4.0:
                dash_step = 9.0
                d = (dash_step - (s_acc % dash_step)) % dash_step
                c_line = c_yellow_line if cls_id <= 1 else c_white_line
                while d + 3.4 <= seg_len:
                    t0_d = d / seg_len
                    t1_d = (d + 3.2) / seg_len
                    mx0, my0_d, mz0 = ax + (bx - ax) * t0_d, ya + (yb - ya) * t0_d + 0.026, az + (bz - az) * t0_d
                    mx1, my1_d, mz1 = ax + (bx - ax) * t1_d, ya + (yb - ya) * t1_d + 0.026, az + (bz - az) * t1_d
                    add_road_stripe(mx0, my0_d, mz0, mx1, my1_d, mz1, nx_s, nz_s, 0.08, c_line)
                    d += dash_step
            s_acc += seg_len

    # ---------------- 4. 3D Raised Granite Curbs & Brick Tactile Sidewalks ----------------
    for sw in slice_data["sidewalks"]:
        pts = sw["p"]
        if len(pts) < 2:
            continue
        sw_w = float(sw["w"])
        hsw = sw_w * 0.5
        curb_h = 0.215
        n_pts = len(pts)
        normals = []
        for i in range(n_pts):
            p_prev = pts[max(0, i - 1)]
            p_next = pts[min(n_pts - 1, i + 1)]
            dx = p_next[0] - p_prev[0]
            dz = p_next[2] - p_prev[2]
            L = math.hypot(dx, dz) or 1.0
            normals.append((-dz / L, dx / L))

        u_run = 0.0
        for i in range(n_pts - 1):
            ax, ay_raw, az = pts[i]
            bx, by_raw, bz = pts[i + 1]
            seg = math.hypot(bx - ax, bz - az)
            if seg < 0.25:
                continue
            nax, naz = normals[i]
            nbx, nbz = normals[i + 1]
            alx, alz = ax + nax * hsw, az + naz * hsw
            arx, arz = ax - nax * hsw, az - naz * hsw
            blx, blz = bx + nbx * hsw, bz + nbz * hsw
            brx, brz = bx - nbx * hsw, bz - nbz * hsw

            ay = max(sat_ground_y(ax, az, ay_raw), sat_ground_y(alx, alz, ay_raw), sat_ground_y(arx, arz, ay_raw))
            by = max(sat_ground_y(bx, bz, by_raw), sat_ground_y(blx, blz, by_raw), sat_ground_y(brx, brz, by_raw))

            u0 = u_run / 3.2
            u1 = (u_run + seg) / 3.2
            u_run += seg

            # Smooth senior-accessible curb ramp height at strip start/end -> zero hollow open ends!
            ha_curb = 0.095 if (i == 0 and seg > 1.2) else curb_h
            hb_curb = 0.095 if (i == n_pts - 2 and seg > 1.2) else curb_h
            if n_pts == 2 and seg <= 3.0:
                ha_curb = hb_curb = curb_h

            # Raised sidewalk top surface (Band 1: warm permeable brick + yellow blind-guide tactile strip)
            pa_l_t = to_blender_xyz(alx, ay + ha_curb, alz)
            pa_r_t = to_blender_xyz(arx, ay + ha_curb, arz)
            pb_r_t = to_blender_xyz(brx, by + hb_curb, brz)
            pb_l_t = to_blender_xyz(blx, by + hb_curb, blz)
            c_sw = (0.96, 0.95, 0.94)
            cor_acc.add_quad(
                pa_l_t, pa_r_t, pb_r_t, pb_l_t,
                atlas_uv(u0, 0.02, 1), atlas_uv(u0, 0.98, 1),
                atlas_uv(u1, 0.98, 1), atlas_uv(u1, 0.02, 1),
                c_sw, c_sw, c_sw, c_sw,
                force_up=True,
            )
            # 3D vertical granite curb risers on both edges + closed end caps (Band 0 lower granite half v=0.06..0.44!)
            pa_l_b = to_blender_xyz(alx, ay + 0.03, alz)
            pb_l_b = to_blender_xyz(blx, by + 0.03, blz)
            pa_r_b = to_blender_xyz(arx, ay + 0.03, arz)
            pb_r_b = to_blender_xyz(brx, by + 0.03, brz)
            c_cb_b = (0.72, 0.72, 0.70)
            c_cb_t = (0.95, 0.95, 0.93)
            cor_acc.add_quad(
                pa_l_b, pb_l_b, pb_l_t, pa_l_t,
                atlas_uv(u0, 0.06, 0), atlas_uv(u1, 0.06, 0), atlas_uv(u1, 0.44, 0), atlas_uv(u0, 0.44, 0),
                c_cb_b, c_cb_b, c_cb_t, c_cb_t,
            )
            cor_acc.add_quad(
                pb_r_b, pa_r_b, pa_r_t, pb_r_t,
                atlas_uv(u1, 0.06, 0), atlas_uv(u0, 0.06, 0), atlas_uv(u0, 0.44, 0), atlas_uv(u1, 0.44, 0),
                c_cb_b, c_cb_b, c_cb_t, c_cb_t,
            )
            if i == 0:
                cor_acc.add_quad(
                    pa_r_b, pa_l_b, pa_l_t, pa_r_t,
                    atlas_uv(0, 0.06, 0), atlas_uv(1, 0.06, 0), atlas_uv(1, 0.44, 0), atlas_uv(0, 0.44, 0),
                    c_cb_b, c_cb_b, c_cb_t, c_cb_t,
                )
                # Tier-3 detail (zhou-ruihe.webp & zhou-ruian.webp): Red-and-white reflective bollard at curb ramp!
                if sw.get("c", 2) <= 1 and seg >= 4.0:
                    add_extruded_box(cor_acc, ax, ay + 0.08, az, 0.13, 0.52, 0.13, 0.0, band=0, tint=(0.94, 0.28, 0.24))
                    add_extruded_box(cor_acc, ax, ay + 0.60, az, 0.13, 0.26, 0.13, 0.0, band=0, tint=(0.98, 0.98, 0.98))
            if i == n_pts - 2:
                cor_acc.add_quad(
                    pb_l_b, pb_r_b, pb_r_t, pb_l_t,
                    atlas_uv(0, 0.06, 0), atlas_uv(1, 0.06, 0), atlas_uv(1, 0.44, 0), atlas_uv(0, 0.44, 0),
                    c_cb_b, c_cb_b, c_cb_t, c_cb_t,
                )

            # Tier-3 detail (zhou-ruihe.webp & zhoujian-ruihe.webp):
            # 3-Rail Silver Guardrails + Curved-Arm Lamps + Dense 9m Tree Pits + Organic Shrub Verge Anchors!
            sw_cls = sw.get("c", 2)
            if sw_cls <= 2 and seg >= 3.8 and n_pts >= 2:
                mx_c, my_c, mz_c = (ax + bx) * 0.5, (ay + by) * 0.5 + curb_h, (az + bz) * 0.5
                near_gate = any(
                    (mx_c - gt["x"]) ** 2 + (mz_c - gt["z"]) ** 2 < 81.0
                    for gt in slice_data.get("gates", [])
                )
                # Pick the sidewalk edge (+nax or -nax) closer to the carriageway!
                p_plus_x, p_plus_z = mx_c + nax * hsw, mz_c + naz * hsw
                p_minus_x, p_minus_z = mx_c - nax * hsw, mz_c - naz * hsw
                d_plus = 1e9
                d_minus = 1e9
                for rd_chk in slice_data["roads"]:
                    if rd_chk["c"] > 2:
                        continue
                    for rpx, _, rpz in rd_chk["p"][::2]:
                        dp = (rpx - p_plus_x) ** 2 + (rpz - p_plus_z) ** 2
                        dm = (rpx - p_minus_x) ** 2 + (rpz - p_minus_z) ** 2
                        if dp < d_plus:
                            d_plus = dp
                        if dm < d_minus:
                            d_minus = dm
                road_sgn = 1.0 if d_plus <= d_minus else -1.0
                edge_sgn = 0.84 * road_sgn
                yaw_sw = math.atan2(bx - ax, bz - az)
                dx_sw, dz_sw = (bx - ax) / seg, (bz - az) / seg
                nx_sw, nz_sw = -dz_sw, dx_sw

                if not near_gate and (n_pts <= 3 or (i > 0 and i < n_pts - 1)):
                    rx_m, rz_m = mx_c + nax * (hsw * edge_sgn), mz_c + naz * (hsw * edge_sgn)
                    my_mid = (ay + ha_curb + by + hb_curb) * 0.5
                    # Authentic 3-rail Shanghai silver pedestrian guardrail in central 2km core, 2-rail in mid ring, 1-rail in outer ring!
                    add_extruded_box(cor_acc, rx_m, my_mid + 0.88, rz_m, 0.052, 0.052, seg * 0.97, yaw_sw, band=0, tint=(0.84, 0.87, 0.89))
                    if sw_cls <= 1 and cheb_tile <= 1:
                        add_extruded_box(cor_acc, rx_m, my_mid + 0.56, rz_m, 0.042, 0.042, seg * 0.97, yaw_sw, band=0, tint=(0.81, 0.84, 0.87))
                    if sw_cls <= 1 and cheb_tile == 0:
                        add_extruded_box(cor_acc, rx_m, my_mid + 0.28, rz_m, 0.042, 0.042, seg * 0.97, yaw_sw, band=0, tint=(0.79, 0.82, 0.85))
                    post_step = (4.8 if cheb_tile == 0 else (7.0 if cheb_tile == 1 else 11.0)) if sw_cls <= 1 else (7.5 if cheb_tile <= 1 else 12.0)
                    n_posts = max(1, int(round(seg / post_step)))
                    for p_i in range(n_posts + 1):
                        tp = p_i / n_posts
                        px_p = ax + (bx - ax) * tp + nax * (hsw * edge_sgn)
                        py_p = ay + (by - ay) * tp + ha_curb + (hb_curb - ha_curb) * tp
                        pz_p = az + (bz - az) * tp + naz * (hsw * edge_sgn)
                        add_extruded_box(cor_acc, px_p, py_p, pz_p, 0.064, 0.93, 0.064, yaw_sw, band=0, tint=(0.75, 0.78, 0.81))

                # Curved-arm galvanized Shanghai street lamps along arterial sidewalks (zhou-ruihe.webp!)
                prev_run = u_run - seg
                if sw_cls <= 1:
                    lamp_step = 36.0 if cheb_tile <= 1 else 54.0
                    ld = (lamp_step - (prev_run % lamp_step)) % lamp_step
                    while ld + 1.5 <= seg:
                        tl = ld / seg
                        lx_p = ax + (bx - ax) * tl + nax * (hsw * 0.74 * road_sgn)
                        ly_p = ay + (by - ay) * tl + ha_curb + (hb_curb - ha_curb) * tl
                        lz_p = az + (bz - az) * tl + naz * (hsw * 0.74 * road_sgn)
                        if not any((lx_p - gt["x"]) ** 2 + (lz_p - gt["z"]) ** 2 < 64.0 for gt in slice_data.get("gates", [])):
                            add_street_lamp(cor_acc, lx_p, ly_p, lz_p, nax * road_sgn, naz * road_sgn)
                        ld += lamp_step

                # Flush granite-rimmed sidewalk tree pits (exact ramp-interpolated height -> zero floating pits on curb ramps!)
                pit_step = (9.5 if cheb_tile == 0 else (13.0 if cheb_tile == 1 else 18.0)) if sw_cls <= 1 else (12.5 if cheb_tile <= 1 else 20.0)
                pd = (pit_step - ((prev_run + 4.0) % pit_step)) % pit_step
                while pd + 1.4 <= seg:
                    tp = pd / seg
                    # Keep tree pits at least 1.4m inside sloped ramp starts/ends so they sit 100% flat!
                    if (i == 0 and pd < 1.6) or (i == n_pts - 2 and seg - pd < 1.6):
                        pd += pit_step
                        continue
                    px_t = ax + (bx - ax) * tp + nax * (hsw * 0.22 * -road_sgn)
                    py_t = ay + (by - ay) * tp + ha_curb + (hb_curb - ha_curb) * tp
                    pz_t = az + (bz - az) * tp + naz * (hsw * 0.22 * -road_sgn)
                    near_g_or_c = any(
                        (px_t - gt["x"]) ** 2 + (pz_t - gt["z"]) ** 2 < 81.0
                        for gt in slice_data.get("gates", [])
                    ) or any(
                        (px_t - cr[0]) ** 2 + (pz_t - cr[2]) ** 2 < 49.0
                        for cr in slice_data.get("crossings", [])
                    )
                    if not near_g_or_c:
                        r_out, r_in = 0.64, 0.50
                        c_gr = (0.72, 0.73, 0.71)
                        c_so = (0.26, 0.23, 0.18)
                        cor_acc.add_quad(
                            to_blender_xyz(px_t - dx_sw * r_out - nx_sw * r_out, py_t + 0.012, pz_t - dz_sw * r_out - nz_sw * r_out),
                            to_blender_xyz(px_t + dx_sw * r_out - nx_sw * r_out, py_t + 0.012, pz_t + dz_sw * r_out - nz_sw * r_out),
                            to_blender_xyz(px_t + dx_sw * r_out + nx_sw * r_out, py_t + 0.012, pz_t + dz_sw * r_out + nz_sw * r_out),
                            to_blender_xyz(px_t - dx_sw * r_out + nx_sw * r_out, py_t + 0.012, pz_t - dz_sw * r_out + nz_sw * r_out),
                            atlas_uv(0.1, 0.58, 0), atlas_uv(0.9, 0.58, 0), atlas_uv(0.9, 0.90, 0), atlas_uv(0.1, 0.90, 0),
                            c_gr, c_gr, c_gr, c_gr, force_up=True,
                        )
                        cor_acc.add_quad(
                            to_blender_xyz(px_t - dx_sw * r_in - nx_sw * r_in, py_t + 0.020, pz_t - dz_sw * r_in - nz_sw * r_in),
                            to_blender_xyz(px_t + dx_sw * r_in - nx_sw * r_in, py_t + 0.020, pz_t + dz_sw * r_in - nz_sw * r_in),
                            to_blender_xyz(px_t + dx_sw * r_in + nx_sw * r_in, py_t + 0.020, pz_t + dz_sw * r_in + nz_sw * r_in),
                            to_blender_xyz(px_t - dx_sw * r_in + nx_sw * r_in, py_t + 0.020, pz_t - dz_sw * r_in + nz_sw * r_in),
                            atlas_uv(0.1, 0.2, 2), atlas_uv(0.9, 0.2, 2), atlas_uv(0.9, 0.8, 2), atlas_uv(0.1, 0.8, 2),
                            c_so, c_so, c_so, c_so, force_up=True,
                        )
                        chunk_tree_pits.append([round(px_t, 1), round(pz_t, 1)])
                    pd += pit_step

                # Low granite planter curb + soil bed + exported organic shrub anchors (replaces geometric flat-top green prism!)
                if sw_cls <= 1 and seg >= 4.2 and not near_gate:
                    back_off = hsw + 0.72
                    hx_m = mx_c - nax * road_sgn * back_off
                    hz_m = mz_c - naz * road_sgn * back_off
                    near_bld_shop = any(
                        (hx_m - b_it["cx"]) ** 2 + (hz_m - b_it["cz"]) ** 2 < 144.0 and b_it.get("shop")
                        for b_it in slice_data["buildings"]
                    )
                    if not near_bld_shop:
                        ha_x = ax + dx_sw * (seg * 0.04) - nax * road_sgn * back_off
                        ha_z = az + dz_sw * (seg * 0.04) - naz * road_sgn * back_off
                        hb_x = bx - dx_sw * (seg * 0.04) - nbx * road_sgn * back_off
                        hb_z = bz - dz_sw * (seg * 0.04) - nbz * road_sgn * back_off
                        ha_y = sat_ground_y(ha_x, ha_z, ay)
                        hb_y = sat_ground_y(hb_x, hb_z, by)
                        # Crisp low granite planter border curb (v=0.06..0.44 granite blocks)
                        add_extruded_box(
                            cor_acc, hx_m, (ha_y + hb_y) * 0.5 + 0.02, hz_m, 1.24, 0.19, seg * 0.94, yaw_sw,
                            band=0, tint=(0.74, 0.75, 0.73), v_min=0.06, v_max=0.44,
                        )
                        # Emit dense organic multi-height shrub & spherical boxwood anchors for GPU InstancedMesh foliage!
                        sh_step = 3.2 if cheb_tile == 0 else (4.5 if cheb_tile == 1 else 7.5)
                        n_sh = max(1, int(seg / sh_step))
                        for k_sh in range(n_sh):
                            tf_s = (k_sh + 0.5) / n_sh
                            sx_b = ha_x + (hb_x - ha_x) * tf_s
                            sz_b = ha_z + (hb_z - ha_z) * tf_s
                            sy_b = ha_y + (hb_y - ha_y) * tf_s + 0.16
                            kind_b = 1 if ((int(round(sx_b + sz_b)) % 5) == 0) else 0
                            chunk_shrubs.append([round(sx_b, 1), round(sy_b, 2), round(sz_b, 1), kind_b])

    # Road-oriented Zebra Crosswalks (斑马线) + White Stop Bars (停止线) at BOTH surveyed crossings & auto-detected major intersections!
    def _draw_crosswalk_and_stopbars(cx_z: float, cy_z: float, cz_z: float, tx_r: float, tz_r: float, rw_c: float, both_sides: bool = True, stop_sgn: float = 1.0):
        nx_r, nz_r = -tz_r, tx_r
        n_bars = max(5, min(11, int(round((rw_c - 1.0) / 0.88))))
        for s_i in range(n_bars):
            off_lat = (s_i - (n_bars - 1) * 0.5) * 0.88
            sx0 = cx_z + nx_r * off_lat - tx_r * 1.95
            sz0 = cz_z + nz_r * off_lat - tz_r * 1.95
            sx1 = cx_z + nx_r * off_lat + tx_r * 1.95
            sz1 = cz_z + nz_r * off_lat + tz_r * 1.95
            y_bar = max(cy_z, sat_ground_y(sx0, sz0, cy_z), sat_ground_y(sx1, sz1, cy_z)) + 0.130
            add_road_stripe(sx0, y_bar, sz0, sx1, y_bar, sz1, nx_r, nz_r, 0.21, (0.94, 0.95, 0.95))
        signs = (-1.0, 1.0) if both_sides else (stop_sgn,)
        for sb_sgn in signs:
            sb_x = cx_z + tx_r * 2.95 * sb_sgn
            sb_z = cz_z + tz_r * 2.95 * sb_sgn
            y_sb = max(cy_z, sat_ground_y(sb_x, sb_z, cy_z)) + 0.128
            add_road_stripe(
                sb_x - nx_r * (rw_c * 0.44), y_sb, sb_z - nz_r * (rw_c * 0.44),
                sb_x + nx_r * (rw_c * 0.44), y_sb, sb_z + nz_r * (rw_c * 0.44),
                tx_r, tz_r, 0.16, (0.93, 0.94, 0.94),
            )

    drawn_crossings: list[tuple[float, float]] = []
    for cx_z, cy_raw, cz_z in slice_data.get("crossings", []):
        cy_z = sat_ground_y(cx_z, cz_z, cy_raw)
        best_d2 = 1e9
        tx_r, tz_r = 0.0, -1.0
        rw_c = 10.0
        for rd_c in slice_data["roads"]:
            if rd_c["c"] > 2:
                continue
            pts_c = rd_c["p"]
            for k_c in range(len(pts_c) - 1):
                ax_c, _, az_c = pts_c[k_c]
                bx_c, _, bz_c = pts_c[k_c + 1]
                mx_r, mz_r = (ax_c + bx_c) * 0.5, (az_c + bz_c) * 0.5
                d2 = (mx_r - cx_z) ** 2 + (mz_r - cz_z) ** 2
                if d2 < best_d2:
                    seg_c = math.hypot(bx_c - ax_c, bz_c - az_c)
                    if seg_c > 0.5:
                        best_d2 = d2
                        tx_r, tz_r = (bx_c - ax_c) / seg_c, (bz_c - az_c) / seg_c
                        rw_c = float(rd_c["w"])
        _draw_crosswalk_and_stopbars(cx_z, cy_z, cz_z, tx_r, tz_r, rw_c, both_sides=True)
        drawn_crossings.append((cx_z, cz_z))

    # Auto-synthesize oriented zebra crosswalks & stop bars at major c<=2 street junctions (周东南路×瑞和路 / 瑞安路 / 周建路 etc.!)
    major_segs: list[tuple[int, float, float, float, float, float, float, float, float]] = []
    for rd_idx, rd_m in enumerate(slice_data["roads"]):
        if int(rd_m["c"]) > 2:
            continue
        pts_m = rd_m["p"]
        w_m = float(rd_m["w"])
        for k_m in range(len(pts_m) - 1):
            ax_m, ay_m, az_m = pts_m[k_m]
            bx_m, _, bz_m = pts_m[k_m + 1]
            sl_m = math.hypot(bx_m - ax_m, bz_m - az_m)
            if sl_m >= 2.2:
                major_segs.append((rd_idx, w_m, ax_m, az_m, bx_m, bz_m, (bx_m - ax_m) / sl_m, (bz_m - az_m) / sl_m, sl_m))

    def _seg_dist_2d(ax1, az1, bx1, bz1, ax2, az2, bx2, bz2):
        # Fast closest point & distance between two 2D segments
        def pt_seg(px, pz, sx1, sz1, sx2, sz2):
            vx, vz = sx2 - sx1, sz2 - sz1
            l2 = vx * vx + vz * vz or 1.0
            t = max(0.0, min(1.0, ((px - sx1) * vx + (pz - sz1) * vz) / l2))
            qx, qz = sx1 + vx * t, sz1 + vz * t
            return (px - qx) ** 2 + (pz - qz) ** 2, (px + qx) * 0.5, (pz + qz) * 0.5
        # Check exact segment intersection first
        d1x, d1z = bx1 - ax1, bz1 - az1
        d2x, d2z = bx2 - ax2, bz2 - az2
        den = d1x * d2z - d1z * d2x
        if abs(den) > 1e-5:
            t_i = ((ax2 - ax1) * d2z - (az2 - az1) * d2x) / den
            u_i = ((ax2 - ax1) * d1z - (az2 - az1) * d1x) / den
            if -0.05 <= t_i <= 1.05 and -0.05 <= u_i <= 1.05:
                t_c = max(0.0, min(1.0, t_i))
                return 0.0, ax1 + d1x * t_c, az1 + d1z * t_c
        cands = (
            pt_seg(ax1, az1, ax2, az2, bx2, bz2),
            pt_seg(bx1, bz1, ax2, az2, bx2, bz2),
            pt_seg(ax2, az2, ax1, az1, bx1, bz1),
            pt_seg(bx2, bz2, ax1, az1, bx1, bz1),
        )
        return min(cands, key=lambda c: c[0])

    junction_pts: list[list[float]] = []  # [jx, jz, max_w, count]
    n_ms = len(major_segs)
    for i_m in range(n_ms):
        r1, w1, ax1, az1, bx1, bz1, dx1, dz1, _ = major_segs[i_m]
        min_x1, max_x1 = min(ax1, bx1) - 11.0, max(ax1, bx1) + 11.0
        min_z1, max_z1 = min(az1, bz1) - 11.0, max(az1, bz1) + 11.0
        for j_m in range(i_m + 1, n_ms):
            r2, w2, ax2, az2, bx2, bz2, dx2, dz2, _ = major_segs[j_m]
            if r1 == r2:
                continue
            if abs(dx1 * dx2 + dz1 * dz2) > 0.72:
                continue
            if max(ax2, bx2) < min_x1 or min(ax2, bx2) > max_x1 or max(az2, bz2) < min_z1 or min(az2, bz2) > max_z1:
                continue
            d2_ij, mx_ij, mz_ij = _seg_dist_2d(ax1, az1, bx1, bz1, ax2, az2, bx2, bz2)
            if d2_ij <= 9.5 * 9.5:
                merged = False
                for jp in junction_pts:
                    if (jp[0] - mx_ij) ** 2 + (jp[1] - mz_ij) ** 2 < 24.0 * 24.0:
                        cnt = jp[3] + 1.0
                        jp[0] = (jp[0] * jp[3] + mx_ij) / cnt
                        jp[1] = (jp[1] * jp[3] + mz_ij) / cnt
                        jp[2] = max(jp[2], w1, w2)
                        jp[3] = cnt
                        merged = True
                        break
                if not merged:
                    junction_pts.append([mx_ij, mz_ij, max(w1, w2), 1.0])

    bridge_mid_pts = [
        ((bp[0][0] + bp[-1][0]) * 0.5, (bp[0][2] + bp[-1][2]) * 0.5)
        for br_b in slice_data.get("bridges", [])
        for bp in [br_b.get("p", [])] if len(bp) >= 2
    ]
    for jx, jz, jw, _ in junction_pts:
        arm_back = max(8.8, min(14.0, jw * 0.52 + 3.4))
        for _, w_a, ax_a, az_a, bx_a, bz_a, dx_a, dz_a, sl_a in major_segs:
            # Project junction center onto road segment
            proj = (jx - ax_a) * dx_a + (jz - az_a) * dz_a
            lat_x = ax_a + dx_a * proj - jx
            lat_z = az_a + dz_a * proj - jz
            if lat_x * lat_x + lat_z * lat_z > 13.0 * 13.0:
                continue
            for dir_sgn in (-1.0, 1.0):
                s_arm = proj + dir_sgn * arm_back
                if s_arm < 1.5 or s_arm > sl_a - 1.5:
                    continue
                px_cw = ax_a + dx_a * s_arm
                pz_cw = az_a + dz_a * s_arm
                if any((px_cw - dx_c) ** 2 + (pz_cw - dz_c) ** 2 < 12.5 * 12.5 for dx_c, dz_c in drawn_crossings):
                    continue
                if any((px_cw - bmx) ** 2 + (pz_cw - bmz) ** 2 < 24.0 * 24.0 for bmx, bmz in bridge_mid_pts):
                    continue
                py_cw = sat_ground_y(px_cw, pz_cw, float(slice_data["landVerts"][0][1]) if slice_data["landVerts"] else 3.2)
                _draw_crosswalk_and_stopbars(px_cw, py_cw, pz_cw, dx_a, dz_a, w_a, both_sides=False, stop_sgn=dir_sgn)
                drawn_crossings.append((px_cw, pz_cw))

    # ---------------- 5. Planted Median Greenbelts on Wide Arterials (Low Granite Curb + Organic Instanced Shrubs!) ----------------
    for med in slice_data["medians"]:
        pts = med["p"]
        hm = float(med["w"]) * 0.5
        for i in range(len(pts) - 1):
            ax, ay_raw, az = pts[i]
            bx, by_raw, bz = pts[i + 1]
            seg = math.hypot(bx - ax, bz - az)
            if seg < 0.8:
                continue
            ay = sat_ground_y(ax, az, ay_raw)
            by = sat_ground_y(bx, bz, by_raw)
            yaw_m = math.atan2(bx - ax, bz - az)
            mx_med, my_med, mz_med = (ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5
            add_extruded_box(
                cor_acc, mx_med, my_med + 0.02, mz_med, max(0.75, hm * 1.9), 0.18, seg * 0.96, yaw_m,
                band=0, tint=(0.74, 0.75, 0.73), v_min=0.06, v_max=0.44,
            )
            med_sh_step = 3.2 if cheb_tile == 0 else (4.6 if cheb_tile == 1 else 7.5)
            n_ms_sh = max(1, int(seg / med_sh_step))
            for k_ms in range(n_ms_sh):
                tf_m = (k_ms + 0.5) / n_ms_sh
                sx_m = ax + (bx - ax) * tf_m
                sz_m = az + (bz - az) * tf_m
                sy_m = ay + (by - ay) * tf_m + 0.14
                chunk_shrubs.append([round(sx_m, 1), round(sy_m, 2), round(sz_m, 1), 2])

    # ---------------- 6. 3D Pudong Canal Bridges (五灶港桥 etc. Deck Slab + Median Closure + White Parapet Railings) ----------------
    all_bridges = [b_it for b_it in slice_data["bridges"] if len(b_it.get("p", [])) >= 2]
    for br_idx, br in enumerate(all_bridges):
        pts = br["p"]
        bw = float(br["w"]) * 0.5 + 1.15
        tot_l = sum(math.hypot(pts[k][0] - pts[k - 1][0], pts[k][2] - pts[k - 1][2]) for k in range(1, len(pts))) or 1.0
        acc_l = 0.0
        for i in range(len(pts) - 1):
            ax, ay, az = pts[i]
            bx, by, bz = pts[i + 1]
            seg = math.hypot(bx - ax, bz - az)
            if seg < 0.25:
                continue
            ux_n, uz_n = -(bz - az) / seg, (bx - ax) / seg
            nx, nz = ux_n * bw, uz_n * bw
            lift_a = math.sin(min(max(acc_l / tot_l, 0.0), 1.0) * math.pi) * 0.92
            lift_b = math.sin(min(max((acc_l + seg) / tot_l, 0.0), 1.0) * math.pi) * 0.92
            acc_l += seg
            ya_d = ay + lift_a
            yb_d = by + lift_b
            u1 = seg / 2.8
            mx_b, mz_b = (ax + bx) * 0.5, (az + bz) * 0.5

            # Solid underside bridge structural soffit across carriageway width
            cor_acc.add_quad(
                to_blender_xyz(ax - nx, ya_d - 0.45, az - nz),
                to_blender_xyz(ax + nx, ya_d - 0.45, az + nz),
                to_blender_xyz(bx + nx, yb_d - 0.45, bz + nz),
                to_blender_xyz(bx - nx, yb_d - 0.45, bz - nz),
                atlas_uv(0, 0.2, 0), atlas_uv(1, 0.2, 0), atlas_uv(1, 0.8, 0), atlas_uv(0, 0.8, 0),
                (0.72, 0.73, 0.72), (0.72, 0.73, 0.72), (0.72, 0.73, 0.72), (0.72, 0.73, 0.72),
            )

            # Check each side (-1 / +1) for a parallel twin dual-carriageway bridge span (e.g. 周东南路 五灶港桥)
            for sgn in (-1.0, 1.0):
                twin_lat = None
                for o_idx, obr in enumerate(all_bridges):
                    if o_idx == br_idx:
                        continue
                    op = obr["p"]
                    omx, omz = (op[0][0] + op[-1][0]) * 0.5, (op[0][2] + op[-1][2]) * 0.5
                    dx_o, dz_o = omx - mx_b, omz - mz_b
                    if dx_o * dx_o + dz_o * dz_o > 26.0 * 26.0:
                        continue
                    lat = (dx_o * ux_n + dz_o * uz_n) * sgn
                    along = abs(dx_o * (bx - ax) / seg + dz_o * (bz - az) / seg)
                    if 2.5 <= lat <= 19.0 and along <= max(tot_l, 18.0):
                        twin_lat = lat
                        break

                px_a, pz_a = ax + nx * sgn, az + nz * sgn
                px_b, pz_b = bx + nx * sgn, bz + nz * sgn
                if twin_lat is not None:
                    # Inner median between dual carriageways: bridge the gap with a solid median planter deck (zero open water slot!)
                    if br_idx < o_idx:
                        med_reach = twin_lat
                        mx_a2, mz_a2 = ax + ux_n * sgn * med_reach, az + uz_n * sgn * med_reach
                        mx_b2, mz_b2 = bx + ux_n * sgn * med_reach, bz + uz_n * sgn * med_reach
                        c_med = (0.34, 0.46, 0.31)
                        cor_acc.add_quad(
                            to_blender_xyz(px_a, ya_d + 0.32, pz_a),
                            to_blender_xyz(mx_a2, ya_d + 0.32, mz_a2),
                            to_blender_xyz(mx_b2, yb_d + 0.32, mz_b2),
                            to_blender_xyz(px_b, yb_d + 0.32, pz_b),
                            atlas_uv(0.0, 0.55, 3), atlas_uv(1.0, 0.55, 3),
                            atlas_uv(u1, 0.75, 3), atlas_uv(0.0, 0.75, 3),
                            c_med, c_med, c_med, c_med,
                            force_up=True,
                        )
                    continue

                # Outer bridge beam + 1.08m white Pudong stone parapet railing (smooth concrete Band 0 upper!)
                p_bot_a = to_blender_xyz(px_a, ya_d - 0.52, pz_a)
                p_bot_b = to_blender_xyz(px_b, yb_d - 0.52, pz_b)
                p_top_b = to_blender_xyz(px_b, yb_d + 1.12, pz_b)
                p_top_a = to_blender_xyz(px_a, ya_d + 1.12, pz_a)
                c_br_b = (0.78, 0.78, 0.76)
                c_br_t = (0.96, 0.96, 0.94)
                cor_acc.add_quad(
                    p_bot_a, p_bot_b, p_top_b, p_top_a,
                    atlas_uv(0.0, 0.56, 0), atlas_uv(u1, 0.56, 0),
                    atlas_uv(u1, 0.94, 0), atlas_uv(0.0, 0.94, 0),
                    c_br_b, c_br_b, c_br_t, c_br_t,
                )
                ix_a, iz_a = ax + nx * sgn * 0.94, az + nz * sgn * 0.94
                ix_b, iz_b = bx + nx * sgn * 0.94, bz + nz * sgn * 0.94
                cor_acc.add_quad(
                    to_blender_xyz(px_a, ya_d + 1.12, pz_a),
                    to_blender_xyz(ix_a, ya_d + 1.12, iz_a),
                    to_blender_xyz(ix_b, yb_d + 1.12, iz_b),
                    to_blender_xyz(px_b, yb_d + 1.12, pz_b),
                    atlas_uv(0, 0.60, 0), atlas_uv(0.2, 0.60, 0), atlas_uv(u1, 0.90, 0), atlas_uv(u1, 0.60, 0),
                    c_br_t, c_br_t, c_br_t, c_br_t,
                    force_up=True,
                )

    # ---------------- 7. Elevated Expressway Viaducts (S32 申嘉湖高速 Box Girder + Piers) ----------------
    for ev in slice_data["elevated"]:
        pts = ev["p"]
        hw = float(ev["w"]) * 0.5
        deck_h = 7.8
        for i in range(len(pts) - 1):
            ax, ay, az = pts[i]
            bx, by, bz = pts[i + 1]
            seg = math.hypot(bx - ax, bz - az)
            if seg < 0.5:
                continue
            nx, nz = -(bz - az) / seg * hw, (bx - ax) / seg * hw
            u1 = seg / 6.0
            c_dk = (0.52, 0.54, 0.57)
            c_bm = (0.76, 0.77, 0.76)
            # Viaduct asphalt deck (routed to crisp PBR RoadAsphalt!)
            road_acc.add_quad(
                to_blender_xyz(ax + nx, ay + deck_h, az + nz),
                to_blender_xyz(ax - nx, ay + deck_h, az - nz),
                to_blender_xyz(bx - nx, by + deck_h, bz - nz),
                to_blender_xyz(bx + nx, by + deck_h, bz + nz),
                asph_uv(ax + nx, az + nz), asph_uv(ax - nx, az - nz),
                asph_uv(bx - nx, bz - nz), asph_uv(bx + nx, bz + nz),
                (0.92, 0.93, 0.95), (0.92, 0.93, 0.95), (0.92, 0.93, 0.95), (0.92, 0.93, 0.95), force_up=True,
            )
            # Underside soffit + side crash/sound barrier beams (smooth concrete Band 0 upper!)
            cor_acc.add_quad(
                to_blender_xyz(ax - nx * 0.75, ay + deck_h - 1.35, az - nz * 0.75),
                to_blender_xyz(ax + nx * 0.75, ay + deck_h - 1.35, az + nz * 0.75),
                to_blender_xyz(bx + nx * 0.75, by + deck_h - 1.35, bz + nz * 0.75),
                to_blender_xyz(bx - nx * 0.75, by + deck_h - 1.35, bz - nz * 0.75),
                atlas_uv(0, 0.58, 0), atlas_uv(1, 0.58, 0), atlas_uv(1, 0.92, 0), atlas_uv(0, 0.92, 0),
                (0.58, 0.59, 0.60), (0.58, 0.59, 0.60), (0.58, 0.59, 0.60), (0.58, 0.59, 0.60),
            )
            for sgn in (-1.0, 1.0):
                cor_acc.add_quad(
                    to_blender_xyz(ax + nx * sgn, ay + deck_h - 1.25, az + nz * sgn),
                    to_blender_xyz(bx + nx * sgn, by + deck_h - 1.25, bz + nz * sgn),
                    to_blender_xyz(bx + nx * sgn, by + deck_h + 1.05, bz + nz * sgn),
                    to_blender_xyz(ax + nx * sgn, ay + deck_h + 1.05, az + nz * sgn),
                    atlas_uv(0, 0.56, 0), atlas_uv(u1, 0.56, 0), atlas_uv(u1, 0.94, 0), atlas_uv(0, 0.94, 0),
                    (0.68, 0.69, 0.69), (0.68, 0.69, 0.69), c_bm, c_bm,
                )
        for px, py, pz in ev["piers"]:
            add_extruded_box(cor_acc, px, py - 0.3, pz, 1.6, deck_h - 1.5, 1.6, 0.0, band=0, tint=(0.78, 0.79, 0.78))
            # Concrete T-cap hammerhead beam (盖梁) supporting viaduct box girder
            add_extruded_box(cor_acc, px, py + deck_h - 1.9, pz, 5.4, 0.85, 2.0, 0.0, band=0, tint=(0.72, 0.73, 0.73))

    # ---------------- 8. Compound Perimeter Walls + Organic Privet Shrubs & Sculpted Gatehouses ----------------
    for wl in slice_data["walls"]:
        pts = wl["p"]
        u_w = 0.0
        for i in range(len(pts) - 1):
            ax, ay, az = pts[i]
            bx, by, bz = pts[i + 1]
            seg = math.hypot(bx - ax, bz - az)
            if seg < 0.4:
                continue
            u0 = u_w / 6.0
            u1 = (u_w + seg) / 6.0
            u_w += seg
            bld_acc.add_quad(
                to_blender_xyz(ax, ay - 0.05, az),
                to_blender_xyz(bx, by - 0.05, bz),
                to_blender_xyz(bx, by + 2.18, bz),
                to_blender_xyz(ax, ay + 2.18, az),
                atlas_uv(u0, 0.02, 3), atlas_uv(u1, 0.02, 3),
                atlas_uv(u1, 0.96, 3), atlas_uv(u0, 0.96, 3),
                (0.80, 0.80, 0.78), (0.80, 0.80, 0.78),
                (0.99, 0.99, 0.97), (0.99, 0.99, 0.97),
            )
            # Emit organic lush privet shrub anchors along compound wall (core 6kmx6km rings!)
            if seg >= 2.6 and cheb_tile <= 1:
                wsh_step = 3.8 if cheb_tile == 0 else 5.6
                n_wsh = max(1, int(seg / wsh_step))
                for k_ws in range(n_wsh):
                    tf_w = (k_ws + 0.5) / n_wsh
                    wx_s = ax + (bx - ax) * tf_w
                    wz_s = az + (bz - az) * tf_w
                    wy_s = sat_ground_y(wx_s, wz_s, (ay + by) * 0.5) + 0.35
                    chunk_shrubs.append([round(wx_s, 1), round(wy_s, 2), round(wz_s, 1), 3])

    for gt in slice_data["gates"]:
        gy_g = sat_ground_y(gt["x"], gt["z"], gt["y"])
        add_sculpted_gatehouse(bld_acc, gt["x"], gy_g, gt["z"], gt.get("yaw", 1.45), gt.get("span", 8.8))

    # ---------------- 9. 3-Tier Shanghai Pudong Architecture (2D Blueprint + 2D Street-Photo Calibrated!) ----------------
    sun_dir_xz = (0.58, 0.46)
    shop_u_off = {"red": 0.0, "green": 0.25, "blue": 0.50, "ochre": 0.75}
    for b in slice_data["buildings"]:
        cx, cz = float(b["cx"]), float(b["cz"])
        y0 = float(b["y0"])
        h = float(b["h"])
        min_h = float(b["minH"])
        y_bot = y0 + min_h - 0.25
        y_top = y0 + h
        wall_h = max(2.8, y_top - (y0 + min_h))

        ring = b["ring"]
        n_r = len(ring)
        rgb = b["rgb"]
        r_s, g_s, b_s = rgb[0] / 255.0, rgb[1] / 255.0, rgb[2] / 255.0
        archetype = b.get("archetype", "pudong_gold_ivory")
        is_roadside = bool(b["roadside"])

        # Calibrate tint & band from 2D building blueprint archetype + satellite tone
        if archetype == "transit_civic_grey" or archetype == "school_cream_ochre" or h > 27.0:
            facade_band = 6
            base_tint = (0.94, 0.94, 0.93) if archetype == "transit_civic_grey" else (0.98, 0.95, 0.90)
        elif archetype == "pudong_sand_terracotta":
            facade_band = 4
            base_tint = (0.96, 0.91, 0.88)
        else:
            # pudong_gold_ivory (zhou-ruihe.webp: warm wheat-gold 1-5F + crisp ivory-white 6F!)
            facade_band = 4
            base_tint = (
                min(1.03, 0.90 + r_s * 0.16),
                min(1.02, 0.90 + g_s * 0.15),
                min(1.00, 0.89 + b_s * 0.14),
            )

        floors_n = max(1, int(b.get("floors") or round(wall_h / 3.0)))
        has_two_tone_top = (facade_band == 4 and floors_n >= 4 and min_h < 0.5)
        top_story_h = min(3.15, wall_h * 0.22) if has_two_tone_top else 0.0
        y_cornice = y_top - top_story_h

        has_shop = bool(b["shop"]) and min_h < 0.5 and wall_h >= 5.2
        shop_h = 3.85 if has_shop else 0.0
        plinth_h = 0.68 if (is_roadside and not has_shop and min_h < 0.5 and wall_h >= 4.5) else 0.0
        s_pal_u = shop_u_off.get(b.get("shopPalette", "red"), 0.0)

        for i in range(n_r):
            ax, az = ring[i]
            bx, bz = ring[(i + 1) % n_r]
            edge_l = math.hypot(bx - ax, bz - az)
            if edge_l < 0.25:
                continue
            mx, mz = (ax + bx) * 0.5, (az + bz) * 0.5
            nx, nz = (bz - az) / edge_l, -(bx - ax) / edge_l
            if (mx - cx) * nx + (mz - cz) * nz < 0:
                nx, nz = -nx, -nz
            sun_lit = 0.88 + 0.14 * max(-0.6, min(1.0, nx * sun_dir_xz[0] + nz * sun_dir_xz[1]))

            c_wall_top = (base_tint[0] * sun_lit * 0.96, base_tint[1] * sun_lit * 0.96, base_tint[2] * sun_lit * 0.96)
            c_wall_mid = (base_tint[0] * sun_lit, base_tint[1] * sun_lit, base_tint[2] * sun_lit)
            c_wall_bot = (base_tint[0] * sun_lit * 0.74, base_tint[1] * sun_lit * 0.74, base_tint[2] * sun_lit * 0.73)
            c_ivory_top = (0.98 * sun_lit, 0.98 * sun_lit, 0.96 * sun_lit)

            u_bays = max(0.5, round(edge_l / 3.6 * 2.0) * 0.5) * 0.25

            # Tier-1: Grounded Dark Granite Plinth + Shadow Collar (zero floating boxes!)
            y_body_start = y0 + min_h
            if plinth_h > 0.0:
                y_plinth_top = y0 + plinth_h
                y_body_start = y_plinth_top
                px_a, pz_a = ax + nx * 0.06, az + nz * 0.06
                px_b, pz_b = bx + nx * 0.06, bz + nz * 0.06
                c_pl_b = (0.48 * sun_lit, 0.47 * sun_lit, 0.45 * sun_lit)
                c_pl_t = (0.64 * sun_lit, 0.62 * sun_lit, 0.59 * sun_lit)
                bld_acc.add_quad(
                    to_blender_xyz(px_b, y_bot, pz_b),
                    to_blender_xyz(px_a, y_bot, pz_a),
                    to_blender_xyz(px_a, y_plinth_top, pz_a),
                    to_blender_xyz(px_b, y_plinth_top, pz_b),
                    atlas_uv(0.0, 0.1, 0), atlas_uv(max(0.25, edge_l / 4.0), 0.1, 0),
                    atlas_uv(max(0.25, edge_l / 4.0), 0.85, 0), atlas_uv(0.0, 0.85, 0),
                    c_pl_b, c_pl_b, c_pl_t, c_pl_t,
                )

            if has_shop and edge_l >= 3.2:
                y_shop_top = y0 + shop_h
                y_body_start = y_shop_top
                # Brand-matched single-bay or multi-bay storefront UVs
                bld_acc.add_quad(
                    to_blender_xyz(bx, y_bot, bz),
                    to_blender_xyz(ax, y_bot, az),
                    to_blender_xyz(ax, y_shop_top, az),
                    to_blender_xyz(bx, y_shop_top, bz),
                    atlas_uv(s_pal_u + 0.005, 0.04, 7), atlas_uv(s_pal_u + 0.245, 0.04, 7),
                    atlas_uv(s_pal_u + 0.245, 0.95, 7), atlas_uv(s_pal_u + 0.005, 0.95, 7),
                    (0.86 * sun_lit, 0.86 * sun_lit, 0.86 * sun_lit),
                    (0.86 * sun_lit, 0.86 * sun_lit, 0.86 * sun_lit),
                    (0.99 * sun_lit, 0.99 * sun_lit, 0.99 * sun_lit),
                    (0.99 * sun_lit, 0.99 * sun_lit, 0.99 * sun_lit),
                )
                # 3D protruding shopfront awning / sign fascia canopy (+0.72m outward)
                aw_ax, aw_az = ax + nx * 0.72, az + nz * 0.72
                aw_bx, aw_bz = bx + nx * 0.72, bz + nz * 0.72
                c_aw = (0.90 * sun_lit, 0.88 * sun_lit, 0.86 * sun_lit)
                bld_acc.add_quad(
                    to_blender_xyz(ax, y_shop_top + 0.06, az),
                    to_blender_xyz(bx, y_shop_top + 0.06, bz),
                    to_blender_xyz(aw_bx, y_shop_top - 0.16, aw_bz),
                    to_blender_xyz(aw_ax, y_shop_top - 0.16, aw_az),
                    atlas_uv(s_pal_u + 0.02, 0.76, 7), atlas_uv(s_pal_u + 0.23, 0.76, 7),
                    atlas_uv(s_pal_u + 0.23, 0.93, 7), atlas_uv(s_pal_u + 0.02, 0.93, 7),
                    c_aw, c_aw, c_aw, c_aw,
                    force_up=True,
                )

            # Main body stories up to y_cornice (tiled cleanly in 2-story vertical courses)
            main_h = max(0.5, y_cornice - y_body_start)
            n_strips = max(1, int(math.ceil((main_h / 3.0) / 2.0)))
            dy = main_h / n_strips
            for s_i in range(n_strips):
                ya_s = (y_bot if (s_i == 0 and plinth_h == 0.0 and not has_shop) else y_body_start + s_i * dy)
                yb_s = y_body_start + (s_i + 1) * dy
                cb = c_wall_bot if s_i == 0 else c_wall_mid
                ct = c_wall_top if (s_i == n_strips - 1 and not has_two_tone_top) else c_wall_mid
                bld_acc.add_quad(
                    to_blender_xyz(bx, ya_s, bz),
                    to_blender_xyz(ax, ya_s, az),
                    to_blender_xyz(ax, yb_s, az),
                    to_blender_xyz(bx, yb_s, bz),
                    atlas_uv(0.0, 0.04, facade_band), atlas_uv(u_bays, 0.04, facade_band),
                    atlas_uv(u_bays, 0.96, facade_band), atlas_uv(0.0, 0.96, facade_band),
                    cb, cb, ct, ct,
                )
                # Tier-2 detail: Solid 3D overhanging horizontal balcony/sunshade slab (+0.34m deep, 0.22m thick) on core roadside facades!
                if is_roadside and cheb_tile <= 1 and edge_l >= 7.0 and yb_s < y_top - 1.2:
                    lx_a, lz_a = ax + nx * 0.34, az + nz * 0.34
                    lx_b, lz_b = bx + nx * 0.34, bz + nz * 0.34
                    c_ld = (0.90 * sun_lit, 0.89 * sun_lit, 0.86 * sun_lit)
                    c_ld_f = (0.84 * sun_lit, 0.83 * sun_lit, 0.80 * sun_lit)
                    c_ld_u = (0.68 * sun_lit, 0.68 * sun_lit, 0.66 * sun_lit)
                    # Top face
                    bld_acc.add_quad(
                        to_blender_xyz(ax, yb_s - 0.04, az),
                        to_blender_xyz(bx, yb_s - 0.04, bz),
                        to_blender_xyz(lx_b, yb_s - 0.06, lz_b),
                        to_blender_xyz(lx_a, yb_s - 0.06, lz_a),
                        atlas_uv(0, 0.60, 0), atlas_uv(1, 0.60, 0), atlas_uv(1, 0.90, 0), atlas_uv(0, 0.90, 0),
                        c_ld, c_ld, c_ld, c_ld, force_up=True,
                    )
                    # Solid front fascia edge (0.20m vertical thickness!)
                    bld_acc.add_quad(
                        to_blender_xyz(lx_b, yb_s - 0.26, lz_b),
                        to_blender_xyz(lx_a, yb_s - 0.26, lz_a),
                        to_blender_xyz(lx_a, yb_s - 0.06, lz_a),
                        to_blender_xyz(lx_b, yb_s - 0.06, lz_b),
                        atlas_uv(0, 0.60, 0), atlas_uv(1, 0.60, 0), atlas_uv(1, 0.90, 0), atlas_uv(0, 0.90, 0),
                        c_ld_f, c_ld_f, c_ld, c_ld,
                    )
                    # Underside soffit shadow edge
                    bld_acc.add_quad(
                        to_blender_xyz(lx_a, yb_s - 0.26, lz_a),
                        to_blender_xyz(lx_b, yb_s - 0.26, lz_b),
                        to_blender_xyz(bx, yb_s - 0.24, bz),
                        to_blender_xyz(ax, yb_s - 0.24, az),
                        atlas_uv(0, 0.60, 0), atlas_uv(1, 0.60, 0), atlas_uv(1, 0.90, 0), atlas_uv(0, 0.90, 0),
                        c_ld_u, c_ld_u, c_ld_u, c_ld_u,
                    )

            # Tier-1/2 (zhou-ruihe.webp 1:1!): Solid 3D overhanging cornice molding + Crisp Ivory-White 6th Floor!
            if has_two_tone_top and top_story_h > 0.5:
                bld_acc.add_quad(
                    to_blender_xyz(bx, y_cornice, bz),
                    to_blender_xyz(ax, y_cornice, az),
                    to_blender_xyz(ax, y_top, az),
                    to_blender_xyz(bx, y_top, bz),
                    atlas_uv(0.0, 0.48, 5), atlas_uv(u_bays, 0.48, 5),
                    atlas_uv(u_bays, 0.96, 5), atlas_uv(0.0, 0.96, 5),
                    c_ivory_top, c_ivory_top, c_ivory_top, c_ivory_top,
                )
                if is_roadside and edge_l >= 5.0:
                    cx_a, cz_a = ax + nx * 0.26, az + nz * 0.26
                    cx_b, cz_b = bx + nx * 0.26, bz + nz * 0.26
                    c_iv_d = (0.84 * sun_lit, 0.84 * sun_lit, 0.82 * sun_lit)
                    bld_acc.add_quad(
                        to_blender_xyz(ax, y_cornice + 0.14, az),
                        to_blender_xyz(bx, y_cornice + 0.14, bz),
                        to_blender_xyz(cx_b, y_cornice + 0.10, cz_b),
                        to_blender_xyz(cx_a, y_cornice + 0.10, cz_a),
                        atlas_uv(0, 0.60, 0), atlas_uv(1, 0.60, 0), atlas_uv(1, 0.90, 0), atlas_uv(0, 0.90, 0),
                        c_ivory_top, c_ivory_top, c_ivory_top, c_ivory_top, force_up=True,
                    )
                    bld_acc.add_quad(
                        to_blender_xyz(cx_b, y_cornice - 0.08, cz_b),
                        to_blender_xyz(cx_a, y_cornice - 0.08, cz_a),
                        to_blender_xyz(cx_a, y_cornice + 0.10, cz_a),
                        to_blender_xyz(cx_b, y_cornice + 0.10, cz_b),
                        atlas_uv(0, 0.60, 0), atlas_uv(1, 0.60, 0), atlas_uv(1, 0.90, 0), atlas_uv(0, 0.90, 0),
                        c_iv_d, c_iv_d, c_ivory_top, c_ivory_top,
                    )

            # Tier-2 signature detail (zhou-ruihe.webp left side!): 3D Protruding Tan Staircase Core Bays + grounded 1F unit door!
            if is_roadside and facade_band == 4 and edge_l >= 16.0 and floors_n >= 4 and not has_shop:
                n_cores = max(1, min(3, int(edge_l // 15.5)))
                yaw_edge = math.atan2(bx - ax, bz - az)
                for c_idx in range(n_cores):
                    t_c_pos = (c_idx + 1) / (n_cores + 1)
                    sx_t = ax + (bx - ax) * t_c_pos + nx * 0.24
                    sz_t = az + (bz - az) * t_c_pos + nz * 0.24
                    add_stair_core_bay(
                        bld_acc, sx_t, y0, sz_t, 0.52, h + 0.65, 2.75, yaw_edge,
                        band=4, tint=(0.74 * sun_lit, 0.63 * sun_lit, 0.50 * sun_lit),
                    )
            elif is_roadside and archetype == "transit_civic_grey" and edge_l >= 10.0:
                # Tier-3 detail (zhoujian-ruihe.webp): White exterior PVC rainwater downspout pipe!
                yaw_edge = math.atan2(bx - ax, bz - az)
                px_d = ax + (bx - ax) * 0.18 + nx * 0.08
                pz_d = az + (bz - az) * 0.18 + nz * 0.08
                add_extruded_box(bld_acc, px_d, y0, pz_d, 0.11, h, 0.11, yaw_edge, band=0, tint=(0.95, 0.96, 0.96))

        # Roof construction: Clean Band-9 Architectural Pitched Tile Roofs (zero blurry green satellite tree bleed!) + Sat-UV Flat Roofs
        ux, uz = float(b["axis"][0]), float(b["axis"][1])
        vx_p, vz_p = -uz, ux
        ss = [(px - cx) * ux + (pz - cz) * uz for px, pz in ring]
        ts = [(px - cx) * vx_p + (pz - cz) * vz_p for px, pz in ring]
        s_min, s_max = min(ss), max(ss)
        t_min, t_max = min(ts), max(ts)
        span_l = max(1.0, s_max - s_min)
        span_w = max(1.0, t_max - t_min)
        poly_area_est = abs(
            sum(ring[k][0] * ring[(k + 1) % n_r][1] - ring[(k + 1) % n_r][0] * ring[k][1] for k in range(n_r))
        ) * 0.5
        rect_fill = poly_area_est / (span_l * span_w)

        if b["roof"] == "pitched" and rect_fill >= 0.72 and span_w <= 22.0:
            # Authentic Shanghai Pudong 4-slope overhanging hipped tile roof (Band 9 normal-mapped tiles, ZERO green satellite smears!)
            mc_s = (s_min + s_max) * 0.5
            mc_t = (t_min + t_max) * 0.5
            hl = span_l * 0.5 + 0.36
            hw_r = span_w * 0.5 + 0.36
            ridge_hl = max(0.0, hl - hw_r * 0.82)
            ridge_h = min(2.65, max(1.35, span_w * 0.17))

            def st_to_xz(sv: float, tv: float) -> tuple[float, float]:
                return (cx + (mc_s + sv) * ux + (mc_t + tv) * vx_p, cz + (mc_s + sv) * uz + (mc_t + tv) * vz_p)

            e0 = st_to_xz(-hl, -hw_r)
            e1 = st_to_xz(+hl, -hw_r)
            e2 = st_to_xz(+hl, +hw_r)
            e3 = st_to_xz(-hl, +hw_r)
            r0 = st_to_xz(-ridge_hl, 0.0)
            r1 = st_to_xz(+ridge_hl, 0.0)

            pe0 = to_blender_xyz(e0[0], y_top - 0.06, e0[1])
            pe1 = to_blender_xyz(e1[0], y_top - 0.06, e1[1])
            pe2 = to_blender_xyz(e2[0], y_top - 0.06, e2[1])
            pe3 = to_blender_xyz(e3[0], y_top - 0.06, e3[1])
            pr0 = to_blender_xyz(r0[0], y_top + ridge_h, r0[1])
            pr1 = to_blender_xyz(r1[0], y_top + ridge_h, r1[1])

            # Warm weathered terracotta-slate on Pudong apartments, crisp architectural slate-grey on civic/school buildings
            if archetype in ("transit_civic_grey", "school_cream_ochre"):
                rf_tint = (0.86, 0.90, 0.96)
            elif archetype == "pudong_sand_terracotta":
                rf_tint = (1.08, 0.78, 0.66)
            else:
                # De-greened authentic Shanghai Pudong warm slate-terracotta roof tone
                rf_tint = (1.02, 0.84, 0.74) if ((int(abs(cx + cz)) % 3) != 0) else (0.78, 0.80, 0.84)

            c_rf_e = (rf_tint[0] * 0.86, rf_tint[1] * 0.86, rf_tint[2] * 0.86)
            c_rf_r = (rf_tint[0] * 1.04, rf_tint[1] * 1.04, rf_tint[2] * 1.04)
            u_long = max(0.5, (hl * 2.0) / 5.5)
            u_short = max(0.35, (hw_r * 2.0) / 5.5)
            bld_acc.add_quad(
                pe0, pe1, pr1, pr0,
                atlas_uv(0.0, 0.04, 9), atlas_uv(u_long, 0.04, 9),
                atlas_uv(u_long * 0.88, 0.96, 9), atlas_uv(u_long * 0.12, 0.96, 9),
                c_rf_e, c_rf_e, c_rf_r, c_rf_r, force_up=True,
            )
            bld_acc.add_quad(
                pe2, pe3, pr0, pr1,
                atlas_uv(0.0, 0.04, 9), atlas_uv(u_long, 0.04, 9),
                atlas_uv(u_long * 0.88, 0.96, 9), atlas_uv(u_long * 0.12, 0.96, 9),
                c_rf_e, c_rf_e, c_rf_r, c_rf_r, force_up=True,
            )
            bld_acc.add_tri(
                pe1, pe2, pr1,
                atlas_uv(0.0, 0.04, 9), atlas_uv(u_short, 0.04, 9), atlas_uv(u_short * 0.5, 0.96, 9),
                c_rf_e, c_rf_e, c_rf_r, force_up=True,
            )
            bld_acc.add_tri(
                pe3, pe0, pr0,
                atlas_uv(0.0, 0.04, 9), atlas_uv(u_short, 0.04, 9), atlas_uv(u_short * 0.5, 0.96, 9),
                c_rf_e, c_rf_e, c_rf_r, force_up=True,
            )
            # Full eaves soffit closure (smooth Band 0 upper!) facing downward
            c_sof = (0.86, 0.85, 0.83)
            bld_acc.add_quad(
                pe1, pe0, pe3, pe2,
                atlas_uv(0.0, 0.58, 0), atlas_uv(1.0, 0.58, 0),
                atlas_uv(1.0, 0.92, 0), atlas_uv(0.0, 0.92, 0),
                c_sof, c_sof, c_sof, c_sof,
            )
        else:
            # Flat satellite-UV roof deck + 0.45m perimeter parapet coping!
            cap_v = b["capV"]
            cap_i = b["capI"]
            c_flat = (0.98, 0.98, 0.98)
            for k in range(0, len(cap_i), 3):
                q0, q1, q2 = cap_v[cap_i[k]], cap_v[cap_i[k + 1]], cap_v[cap_i[k + 2]]
                roof_acc.add_tri(
                    to_blender_xyz(q0[0], y_top, q0[1]),
                    to_blender_xyz(q1[0], y_top, q1[1]),
                    to_blender_xyz(q2[0], y_top, q2[1]),
                    sat_uv(q0[0], q0[1], x0, z0, tile_m),
                    sat_uv(q1[0], q1[1], x0, z0, tile_m),
                    sat_uv(q2[0], q2[1], x0, z0, tile_m),
                    c_flat, c_flat, c_flat,
                    force_up=True,
                )
            if b["roadside"]:
                p_h = 0.44
                c_par = (0.86, 0.85, 0.83)
                for i in range(n_r):
                    ax, az = ring[i]
                    bx, bz = ring[(i + 1) % n_r]
                    u1 = max(0.2, math.hypot(bx - ax, bz - az) / 4.0)
                    bld_acc.add_quad(
                        to_blender_xyz(bx, y_top, bz),
                        to_blender_xyz(ax, y_top, az),
                        to_blender_xyz(ax, y_top + p_h, az),
                        to_blender_xyz(bx, y_top + p_h, bz),
                        atlas_uv(0, 0.58, 0), atlas_uv(u1, 0.58, 0), atlas_uv(u1, 0.92, 0), atlas_uv(0, 0.92, 0),
                        c_par, c_par, c_par, c_par,
                    )

    # ---------------- 10. Low-Poly 3D Roadside Shops (店铺建模: 独立 1 层商铺体块 & 住宅底商外凸门头) ----------------
    tile_shops = [
        sh for sh in (all_shops or [])
        if x0 <= sh["x"] < x0 + tile_m and z0 <= sh["z"] < z0 + tile_m
    ]
    if tile_shops:
        surf_roads = [rd for rd in slice_data["roads"] if int(rd["c"]) <= 3 and len(rd["p"]) >= 2]
        # Pass A: compute road-facing orientation, curb setback & embedded-vs-standalone anchor for every shop in this tile
        placed_shops: list[dict] = []
        for s_idx, sh in enumerate(tile_shops):
            sx, sz = float(sh["x"]), float(sh["z"])
            # Find nearest surface road segment within 85m
            best_d2 = 85.0 * 85.0
            rx_n, rz_n = sx, sz + 8.0
            rw_n = 6.4
            for rd_s in surf_roads:
                pts_r = rd_s["p"]
                for k_r in range(len(pts_r) - 1):
                    ax_r, _, az_r = pts_r[k_r]
                    bx_r, _, bz_r = pts_r[k_r + 1]
                    vx_r, vz_r = bx_r - ax_r, bz_r - az_r
                    l2_r = vx_r * vx_r + vz_r * vz_r or 1.0
                    t_r = max(0.0, min(1.0, ((sx - ax_r) * vx_r + (sz - az_r) * vz_r) / l2_r))
                    px_r, pz_r = ax_r + vx_r * t_r, az_r + vz_r * t_r
                    d2_r = (sx - px_r) ** 2 + (sz - pz_r) ** 2
                    if d2_r < best_d2:
                        best_d2 = d2_r
                        rx_n, rz_n = px_r, pz_r
                        rw_n = float(rd_s["w"])
            d_road = math.sqrt(best_d2)
            if d_road > 0.4:
                fx_s, fz_s = (rx_n - sx) / d_road, (rz_n - sz) / d_road
            else:
                fx_s, fz_s = 0.0, 1.0

            # Check whether this shop sits inside OR within 13.0m of a road-facing outer edge of a multi-story building!
            host_bld = None
            snap_edge = None  # (ex_b, ez_b, efx, efz)
            for b_chk in slice_data["buildings"]:
                if (b_chk["cx"] - sx) ** 2 + (b_chk["cz"] - sz) ** 2 < 48.0 * 48.0:
                    if _point_in_ring(sx, sz, b_chk["ring"]):
                        host_bld = b_chk
                        break

            if host_bld is None:
                best_snap_d = 13.0
                for b_chk in slice_data["buildings"]:
                    if (b_chk["cx"] - sx) ** 2 + (b_chk["cz"] - sz) ** 2 > 54.0 * 54.0:
                        continue
                    ring_b = b_chk["ring"]
                    for ei in range(len(ring_b)):
                        x1, z1 = ring_b[ei]
                        x2, z2 = ring_b[(ei + 1) % len(ring_b)]
                        el = math.hypot(x2 - x1, z2 - z1)
                        if el < 3.0:
                            continue
                        enx, enz = (z2 - z1) / el, -(x2 - x1) / el
                        emx, emz = (x1 + x2) * 0.5, (z1 + z2) * 0.5
                        if (emx - b_chk["cx"]) * enx + (emz - b_chk["cz"]) * enz < 0:
                            enx, enz = -enx, -enz
                        if enx * fx_s + enz * fz_s < 0.25:
                            continue
                        vx_e, vz_e = x2 - x1, z2 - z1
                        t_raw = ((sx - x1) * vx_e + (sz - z1) * vz_e) / (el * el)
                        if t_raw < -0.15 or t_raw > 1.15:
                            continue
                        t_e = max(0.08, min(0.92, t_raw))
                        px_e, pz_e = x1 + vx_e * t_e, z1 + vz_e * t_e
                        d_pin = math.hypot(px_e - sx, pz_e - sz)
                        d_to_rd = math.hypot(px_e - rx_n, pz_e - rz_n)
                        if d_pin < best_snap_d and d_to_rd >= rw_n * 0.5 + 2.4:
                            best_snap_d = d_pin
                            host_bld = b_chk
                            snap_edge = (px_e, pz_e, enx, enz)

            embedded = False
            depth_s = 4.2
            if host_bld is not None:
                # Snap protruding 3D storefront bay cleanly onto the building edge facing the nearest road!
                embedded = True
                depth_s = 2.40 if snap_edge is not None else 1.50
                if snap_edge is not None:
                    ex_b, ez_b, efx, efz = snap_edge
                else:
                    ring_b = host_bld["ring"]
                    best_ed = 1e9
                    ex_b, ez_b = sx, sz
                    efx, efz = fx_s, fz_s
                    for ei in range(len(ring_b)):
                        x1, z1 = ring_b[ei]
                        x2, z2 = ring_b[(ei + 1) % len(ring_b)]
                        el = math.hypot(x2 - x1, z2 - z1)
                        if el < 2.2:
                            continue
                        enx, enz = (z2 - z1) / el, -(x2 - x1) / el
                        emx, emz = (x1 + x2) * 0.5, (z1 + z2) * 0.5
                        if (emx - host_bld["cx"]) * enx + (emz - host_bld["cz"]) * enz < 0:
                            enx, enz = -enx, -enz
                        if enx * fx_s + enz * fz_s < 0.25:
                            continue
                        vx_e, vz_e = x2 - x1, z2 - z1
                        t_e = max(0.15, min(0.85, ((sx - x1) * vx_e + (sz - z1) * vz_e) / (el * el)))
                        px_e, pz_e = x1 + vx_e * t_e, z1 + vz_e * t_e
                        d_e = math.hypot(px_e - rx_n, pz_e - rz_n) + math.hypot(px_e - sx, pz_e - sz) * 0.45
                        if d_e < best_ed:
                            best_ed = d_e
                            ex_b, ez_b = px_e, pz_e
                            efx, efz = enx, enz
                fx_s, fz_s = efx, efz
                out_push = 0.85 if snap_edge is not None else 0.45
                sx = ex_b + fx_s * out_push
                sz = ez_b + fz_s * out_push
            else:
                # Standalone 1-story shop: ensure front glass + awning never intrude into carriageway or sidewalk!
                min_d_road = rw_n * 0.5 + 4.75
                if d_road < min_d_road and best_d2 < 84.0 * 84.0:
                    push_back = min_d_road - d_road
                    sx -= fx_s * push_back
                    sz -= fz_s * push_back

            # Skip if pushed into a canal bank or overlaps a compound gatehouse
            if any((sx - gt["x"]) ** 2 + (sz - gt["z"]) ** 2 < 81.0 for gt in slice_data.get("gates", [])):
                continue

            d_curb_avail = max(0.85, math.hypot(sx - rx_n, sz - rz_n) - rw_n * 0.5 - depth_s * 0.5 - 0.45)
            placed_shops.append({
                "id": f"sh_{tx}_{tz}_{s_idx}",
                "name": sh["name"],
                "cat": sh["cat"],
                "pal": sh["pal"],
                "awning": sh.get("awning", sh["pal"]),
                "sub": sh["sub"],
                "x": sx,
                "z": sz,
                "fx": fx_s,
                "fz": fz_s,
                "d": depth_s,
                "emb": embedded,
                "apron": min(1.35, d_curb_avail) if embedded else min(2.85, d_curb_avail),
            })

        # Pass B: dynamic non-overlapping storefront width along dense commercial rows (e.g. 瑞安路 / 周建路!)
        for i_s, ps in enumerate(placed_shops):
            min_gap = 12.0
            for j_s, os_p in enumerate(placed_shops):
                if i_s == j_s:
                    continue
                gap = math.hypot(ps["x"] - os_p["x"], ps["z"] - os_p["z"])
                if gap < min_gap:
                    min_gap = gap
            shop_w = max(3.3, min(5.4, min_gap - 0.12)) if min_gap < 6.0 else (4.8 if not ps["emb"] else 4.6)
            shop_h = 3.82
            gy_s = sat_ground_y(ps["x"], ps["z"], float(slice_data["landVerts"][0][1]) if slice_data["landVerts"] else 3.2)
            add_roadside_shop(
                bld_acc,
                ps["x"], gy_s, ps["z"],
                ps["fx"], ps["fz"],
                shop_w, ps["d"], shop_h,
                ps["pal"], ps["awning"],
                embedded=ps["emb"],
                apron_reach=ps["apron"],
            )
            yaw_s = math.atan2(ps["fx"], ps["fz"])
            chunk_shops_out.append({
                "id": ps["id"],
                "n": ps["name"],
                "cat": ps["cat"],
                "pal": ps["pal"],
                "sub": ps["sub"],
                "x": round(ps["x"], 2),
                "y": round(gy_s, 2),
                "z": round(ps["z"], 2),
                "fx": round(ps["fx"], 4),
                "fz": round(ps["fz"], 4),
                "yaw": round(yaw_s, 4),
                "w": round(shop_w, 2),
                "h": shop_h,
                "fd": round(ps["d"] * 0.5 + 0.40, 2),
                "emb": 1 if ps["emb"] else 0,
            })

        # Pass C: Continuous paved commercial sidewalks along c=3 shop streets (e.g. 周建路!) that lack OSM sidewalk strips
        for rd_c3 in slice_data["roads"]:
            if int(rd_c3["c"]) != 3 or len(rd_c3["p"]) < 2:
                continue
            pts_c3 = rd_c3["p"]
            hw_c3 = float(rd_c3["w"]) * 0.5
            for k3 in range(len(pts_c3) - 1):
                ax3, ay3_r, az3 = pts_c3[k3]
                bx3, by3_r, bz3 = pts_c3[k3 + 1]
                sl3 = math.hypot(bx3 - ax3, bz3 - az3)
                if sl3 < 1.2:
                    continue
                mx3, mz3 = (ax3 + bx3) * 0.5, (az3 + bz3) * 0.5
                if not any((mx3 - ps["x"]) ** 2 + (mz3 - ps["z"]) ** 2 < 24.0 * 24.0 for ps in placed_shops):
                    continue
                nx3, nz3 = -(bz3 - az3) / sl3, (bx3 - ax3) / sl3
                u_sw3 = sl3 / 3.2
                for sgn3 in (-1.0, 1.0):
                    in_off = hw_c3 + 0.05
                    out_off = hw_c3 + 2.35
                    ax_i, az_i = ax3 + nx3 * in_off * sgn3, az3 + nz3 * in_off * sgn3
                    ax_o, az_o = ax3 + nx3 * out_off * sgn3, az3 + nz3 * out_off * sgn3
                    bx_i, bz_i = bx3 + nx3 * in_off * sgn3, bz3 + nz3 * in_off * sgn3
                    bx_o, bz_o = bx3 + nx3 * out_off * sgn3, bz3 + nz3 * out_off * sgn3
                    ya3 = max(sat_ground_y(ax_i, az_i, ay3_r), sat_ground_y(ax_o, az_o, ay3_r)) + 0.145
                    yb3 = max(sat_ground_y(bx_i, bz_i, by3_r), sat_ground_y(bx_o, bz_o, by3_r)) + 0.145
                    c_sw3 = (0.94, 0.94, 0.92)
                    cor_acc.add_quad(
                        to_blender_xyz(ax_i, ya3, az_i), to_blender_xyz(ax_o, ya3, az_o),
                        to_blender_xyz(bx_o, yb3, bz_o), to_blender_xyz(bx_i, yb3, bz_i),
                        atlas_uv(0.0, 0.58, 1), atlas_uv(0.0, 0.94, 1),
                        atlas_uv(u_sw3, 0.94, 1), atlas_uv(u_sw3, 0.58, 1),
                        c_sw3, c_sw3, c_sw3, c_sw3, force_up=True,
                    )
                    cor_acc.add_quad(
                        to_blender_xyz(ax_i, ya3 - 0.14, az_i), to_blender_xyz(bx_i, yb3 - 0.14, bz_i),
                        to_blender_xyz(bx_i, yb3, bz_i), to_blender_xyz(ax_i, ya3, az_i),
                        atlas_uv(0.0, 0.06, 0), atlas_uv(u_sw3, 0.06, 0),
                        atlas_uv(u_sw3, 0.44, 0), atlas_uv(0.0, 0.44, 0),
                        (0.70, 0.70, 0.68), (0.70, 0.70, 0.68), (0.92, 0.92, 0.90), (0.92, 0.92, 0.90),
                    )

    # Create PBR Materials & Blender Mesh Objects (strict matte stucco/asphalt: metallic=0.0, gloss driven strictly by rough_path!)
    sat_mat = make_pbr_material(f"SatWorldMat_{tx}_{tz}", sat_png, roughness=0.92, metallic=0.0)
    road_mat = make_pbr_material(
        f"RoadAsphaltMat_{tx}_{tz}",
        asph_diff,
        roughness=0.90,
        metallic=0.0,
        normal_path=asph_nor,
        rough_path=asph_rough,
    )
    cor_mat = make_pbr_material(
        f"StreetArchMat_{tx}_{tz}",
        atlas_diff,
        roughness=0.90,
        metallic=0.0,
        normal_path=atlas_nor,
        rough_path=atlas_rough,
    )
    wat_mat = make_pbr_material(f"CanalWaterMat_{tx}_{tz}", None, base_rgba=(0.16, 0.29, 0.28, 1.0), roughness=0.11, metallic=0.18)

    objs = [
        sat_acc.to_blender_object(sat_mat),
        road_acc.to_blender_object(road_mat),
        roof_acc.to_blender_object(sat_mat),
        cor_acc.to_blender_object(cor_mat),
        bld_acc.to_blender_object(cor_mat),
        wat_acc.to_blender_object(wat_mat),
    ]

    n_tris = (
        len(sat_acc.faces)
        + len(road_acc.faces)
        + len(roof_acc.faces)
        + len(cor_acc.faces)
        + len(bld_acc.faces)
        + len(wat_acc.faces)
    )
    return n_tris, tuple(o for o in objs if o is not None), chunk_tree_pits, chunk_shrubs, chunk_shops_out


def render_east_gate_previews(out_dir: Path, chunk_shops: list[dict] | None = None):
    """Render four high-resolution Blender 4.2 verification shots right on the central East Gate chunk (2,2)."""
    out_dir.mkdir(parents=True, exist_ok=True)
    scene = bpy.context.scene
    # Use EEVEE Next in Blender 4.2 (or WORKBENCH fallback if headless GPU driver lacks OpenGL 4.3)
    available = {e.bl_idname for e in bpy.types.RenderEngine.__subclasses__() if hasattr(e, "bl_idname")}
    if "BLENDER_EEVEE_NEXT" in available:
        scene.render.engine = "BLENDER_EEVEE_NEXT"
    elif "BLENDER_EEVEE" in available:
        scene.render.engine = "BLENDER_EEVEE"
    else:
        scene.render.engine = "CYCLES"
        scene.cycles.samples = 24

    # Natural Shanghai humid overcast-daylight sun + sky world
    world = bpy.data.worlds.new("PudongDaySky")
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs[0].default_value = (0.72, 0.80, 0.87, 1.0)
        bg.inputs[1].default_value = 1.05
    scene.world = world

    sun_data = bpy.data.lights.new(name="SunLight", type="SUN")
    sun_data.energy = 3.0
    sun_data.color = (1.0, 0.97, 0.92)
    sun_obj = bpy.data.objects.new(name="SunLight", object_data=sun_data)
    bpy.context.collection.objects.link(sun_obj)
    sun_obj.rotation_euler = (math.radians(42), math.radians(18), math.radians(-35))

    cam_data = bpy.data.cameras.new("VerifyCam")
    cam_data.lens = 26.0
    cam_data.clip_end = 4000.0
    cam_obj = bpy.data.objects.new("VerifyCam", cam_data)
    bpy.context.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    def look_at(eye_xyz, target_xyz):
        cam_obj.location = Vector(eye_xyz)
        direction = Vector(target_xyz) - Vector(eye_xyz)
        rot_quat = direction.to_track_quat("-Z", "Y")
        cam_obj.rotation_euler = rot_quat.to_euler()

    scene.render.resolution_x = 1280
    scene.render.resolution_y = 720
    scene.render.image_settings.file_format = "PNG"

    # Shot 1: Standing on 周东南路 looking straight at 瑞和苑东门 + 42号楼 + 五灶港桥
    look_at(to_blender_xyz(324.0, 7.2, 12.0), to_blender_xyz(295.0, 5.5, -18.0))
    p1 = out_dir / "blender_east_gate_street.png"
    scene.render.filepath = str(p1)
    try:
        bpy.ops.render.render(write_still=True)
        print(f"[render] saved {p1}", flush=True)
    except Exception as exc:
        print(f"[render] EEVEE headless fallback to CYCLES ({exc})", flush=True)
        scene.render.engine = "CYCLES"
        scene.cycles.samples = 16
        bpy.ops.render.render(write_still=True)

    # Shot 2: Low bird's-eye view over 瑞和苑东门, 周东南路, 五灶港桥 & S32 overpass
    look_at(to_blender_xyz(420.0, 95.0, 140.0), to_blender_xyz(260.0, 6.0, -70.0))
    p2 = out_dir / "blender_east_gate_aerial.png"
    scene.render.filepath = str(p2)
    bpy.ops.render.render(write_still=True)
    print(f"[render] saved {p2}", flush=True)

    # Shot 3: Untextured Solid Clay Cutaway / Geometry Audit Render (Pillar 6: exposes pure 3D relief without color camouflage!)
    clay_mat = bpy.data.materials.new(name="AuditClayMat")
    clay_mat.use_nodes = True
    c_bsdf = clay_mat.node_tree.nodes.get("Principled BSDF")
    if c_bsdf:
        c_bsdf.inputs["Base Color"].default_value = (0.78, 0.77, 0.75, 1.0)
        c_bsdf.inputs["Roughness"].default_value = 0.85
    scene.view_layers[0].material_override = clay_mat
    look_at(to_blender_xyz(332.0, 11.5, 22.0), to_blender_xyz(280.0, 6.5, -24.0))
    p3 = out_dir / "blender_east_gate_clay.png"
    scene.render.filepath = str(p3)
    bpy.ops.render.render(write_still=True)
    scene.view_layers[0].material_override = None
    print(f"[render] saved {p3}", flush=True)

    # Shot 4: Dynamically above-ground eye-level view of 瑞安路 3D roadside shop arcade (anchored to 益丰大药房 exact DEM elevation!)
    hero_shop = None
    for sh_c in (chunk_shops or []):
        if "益丰大药房" in sh_c.get("n", ""):
            hero_shop = sh_c
            break
    if hero_shop is None and chunk_shops:
        hero_shop = chunk_shops[0]
    if hero_shop is not None:
        hx, hy, hz = float(hero_shop["x"]), float(hero_shop["y"]), float(hero_shop["z"])
        hfx, hfz = float(hero_shop["fx"]), float(hero_shop["fz"])
        # Side tangent along the shop row
        hrx, hrz = hfz, -hfx
        eye_x = hx + hfx * 11.5 - hrx * 12.0
        eye_z = hz + hfz * 11.5 - hrz * 12.0
        tgt_x = hx + hfx * 1.5 + hrx * 7.0
        tgt_z = hz + hfz * 1.5 + hrz * 7.0
        look_at(to_blender_xyz(eye_x, hy + 2.6, eye_z), to_blender_xyz(tgt_x, hy + 2.1, tgt_z))
    else:
        look_at(to_blender_xyz(176.0, 9.6, -514.0), to_blender_xyz(202.0, 8.8, -525.0))
    p4 = out_dir / "blender_shop_street.png"
    scene.render.filepath = str(p4)
    bpy.ops.render.render(write_still=True)
    print(f"[render] saved {p4}", flush=True)


def main():
    t0 = time.time()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    atlas_maps = build_procedural_pbr_atlas(PREP_DIR)
    asphalt_maps = build_asphalt_pbr_maps(PREP_DIR)

    with gzip.open(PREP_DIR / "corridors_5km.json.gz", "rt", encoding="utf-8") as f:
        meta_corridors = json.load(f)
    grid = meta_corridors["grid"]
    center_meta = meta_corridors["center"]
    n_grid = int(grid["n"])
    all_shops_input = load_5km_shops(PACK_DIR, float(center_meta["x"]), float(center_meta["z"]), float(grid.get("radiusMeters", 5000)))
    print(f"[blender] loaded {len(all_shops_input)} unique real 5km roadside shops to model", flush=True)

    chunk_entries = []
    bridge_spans = []
    elevated_spans = []
    all_tree_pits = []
    all_shrubs = []
    all_built_shops = []
    total_tris = 0
    total_bytes = 0

    for tz in range(n_grid):
        for tx in range(n_grid):
            t_c = time.time()
            slice_p = SLICES_DIR / f"slice_{tx}_{tz}.json.gz"
            sat_p = TEX_DIR / f"sat_{tx}_{tz}.png"
            with gzip.open(slice_p, "rt", encoding="utf-8") as f:
                sdata = json.load(f)
            for br in sdata.get("bridges", []):
                if len(br.get("p", [])) >= 2:
                    bridge_spans.append({"w": br["w"], "p": [[pt[0], pt[2]] for pt in br["p"]]})
            for ev in sdata.get("elevated", []):
                if len(ev.get("p", [])) >= 2:
                    elevated_spans.append({"w": ev["w"], "p": [[pt[0], pt[2]] for pt in ev["p"]]})

            n_tris, _, chunk_pits, chunk_shrubs, chunk_shops = build_chunk_scene(sdata, sat_p, atlas_maps, asphalt_maps, all_shops_input)
            all_tree_pits.extend(chunk_pits)
            all_shrubs.extend(chunk_shrubs)
            all_built_shops.extend(chunk_shops)

            # On center chunk (2, 2) containing 瑞和苑东门, export GLB FIRST (before adding lights/camera), then render previews!
            glb_name = f"chunk_{tx}_{tz}.glb"
            glb_path = OUT_DIR / glb_name
            cheb = max(abs(tx - 2), abs(tz - 2))
            img_q = 86 if cheb == 0 else (80 if cheb == 1 else 75)

            bpy.ops.export_scene.gltf(
                filepath=str(glb_path),
                export_format="GLB",
                export_yup=True,
                export_apply=True,
                export_texcoords=True,
                export_normals=True,
                export_vertex_color="MATERIAL",
                export_image_format="WEBP",
                export_image_quality=img_q,
                use_visible=True,
            )

            if tx == 2 and tz == 2:
                render_east_gate_previews(RENDER_DIR, chunk_shops)

            sz = glb_path.stat().st_size
            total_tris += n_tris
            total_bytes += sz
            chunk_entries.append({
                "tx": tx,
                "tz": tz,
                "key": f"{tx}-{tz}",
                "x0": sdata["x0"],
                "z0": sdata["z0"],
                "x1": sdata["x1"],
                "z1": sdata["z1"],
                "cx": (sdata["x0"] + sdata["x1"]) * 0.5,
                "cz": (sdata["z0"] + sdata["z1"]) * 0.5,
                "file": f"blender_5km/{glb_name}",
                "triangles": n_tris,
                "bytes": sz,
            })
            print(
                f"[blender {tx}-{tz}] exported {glb_name}: {n_tris:,} tris, {sz / 1024:.0f} KB in {time.time() - t_c:.1f}s",
                flush=True,
            )

    manifest = {
        "version": "4.0.0",
        "generator": f"Blender {bpy.app.version_string}",
        "builtAt": time.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "center": center_meta,
        "grid": grid,
        "totalTriangles": total_tris,
        "totalBytes": total_bytes,
        "totalMB": round(total_bytes / (1024 * 1024), 2),
        "chunks": chunk_entries,
        "bridges": bridge_spans,
        "elevated": elevated_spans,
        "treePits": all_tree_pits,
        "shrubs": all_shrubs,
        "shops": all_built_shops,
    }
    man_path = OUT_DIR / "manifest.json"
    man_path.write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    # Wire blender5km metadata into ruiheyuan-10km/pack.json safely
    pack_json_str = os.path.normpath(str(PACK_DIR / "pack.json"))
    with open(pack_json_str, "r", encoding="utf-8") as fp:
        pack_data = json.load(fp)
    pack_data["blender5km"] = {
        "manifestFile": "blender_5km/manifest.json",
        "center": center_meta,
        "grid": grid,
        "totalMB": manifest["totalMB"],
        "totalTriangles": total_tris,
    }
    existing_files = [
        f for f in pack_data.get("files", [])
        if isinstance(f, dict) and not str(f.get("path", "")).startswith("blender_5km/")
    ]
    existing_files.append({"path": "blender_5km/manifest.json", "bytes": man_path.stat().st_size})
    plan2d_p = OUT_DIR / "plan2d.json.gz"
    if plan2d_p.exists():
        existing_files.append({"path": "blender_5km/plan2d.json.gz", "bytes": plan2d_p.stat().st_size})
    existing_files.extend({"path": c["file"], "bytes": c["bytes"]} for c in chunk_entries)
    pack_data["files"] = existing_files
    pack_data["totalBytes"] = sum(int(f.get("bytes", 0)) for f in existing_files)
    pack_data["totalMB"] = round(pack_data["totalBytes"] / (1024 * 1024), 1)
    with open(pack_json_str + ".tmp", "w", encoding="utf-8") as fp:
        json.dump(pack_data, fp, ensure_ascii=False, indent=2)
    os.replace(pack_json_str + ".tmp", pack_json_str)

    # Also keep public/models/immersive/catalog.json 100% synced with pack.json!
    cat_json_str = os.path.normpath(str(PACK_DIR.parent / "catalog.json"))
    if os.path.exists(cat_json_str):
        with open(cat_json_str, "r", encoding="utf-8") as fc:
            cat_data = json.load(fc)
        for pk in cat_data.get("packs", []):
            if pk.get("id") == "ruiheyuan-10km":
                pk["totalBytes"] = pack_data["totalBytes"]
                pk["totalMB"] = round(pack_data["totalBytes"] / (1024 * 1024), 2)
                pk["fileCount"] = len(existing_files)
                pk["blender5km"] = pack_data["blender5km"]
        with open(cat_json_str + ".tmp", "w", encoding="utf-8") as fc:
            json.dump(cat_data, fc, ensure_ascii=False, indent=2)
        os.replace(cat_json_str + ".tmp", cat_json_str)

    print(
        f"\n[DONE] Blender 4.2 built all 25 chunks ({total_tris:,} tris, {manifest['totalMB']} MB) in {time.time() - t0:.1f}s!",
        flush=True,
    )


if __name__ == "__main__":
    main()
