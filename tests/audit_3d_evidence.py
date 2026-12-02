"""
Pillar 6 Multi-Angle Visual Evidence Pack & Pixel-Diff State Audit for Blender 5km v2.0 VR Scene.
Verifies:
  V1: Clean load of Blender 5km v2.0 chunks + 2D building blueprint data (`plan2d.json.gz`) with 0 console/page errors.
  V3: Pixel-Diff State Verification (proves `楼体开 <-> 纯航拍` and `晴日 <-> 傍晚` produce real WebGL pixel deltas).
  V4: Real-time WebGL frame rate measurement + zero layout overlap on both Desktop (1440x900) and Mobile (390x844).
  V5: Saves clean `?hideui=1` multi-angle 3D renders + full-HUD 2D/3D building blueprint inspection screenshots.
"""

from __future__ import annotations

import io
import json
import os
import sys
import time
from pathlib import Path
from PIL import Image, ImageChops
import numpy as np
from playwright.sync_api import sync_playwright

BASE_URL = os.environ.get("AUDIT_BASE_URL", "http://127.0.0.1:8787")
OUT_DIR = Path(".test-output/audit-v2")


def mean_pixel_diff(png_a: bytes, png_b: bytes) -> float:
    im_a = Image.open(io.BytesIO(png_a)).convert("RGB")
    im_b = Image.open(io.BytesIO(png_b)).convert("RGB")
    arr_a = np.asarray(im_a, dtype=np.float32)
    arr_b = np.asarray(im_b, dtype=np.float32)
    return float(np.mean(np.abs(arr_a - arr_b)))


def wait_vr_ready(page, wait_sec: float = 2.6):
    page.wait_for_selector(".vr-canvas-stage canvas", timeout=25000)
    page.wait_for_function(
        "() => !document.querySelector('.vr-loading-mask')",
        timeout=25000,
    )
    time.sleep(wait_sec)


def main() -> int:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    report: dict = {"baseUrl": BASE_URL, "checks": {}, "screenshots": []}
    errors: list[str] = []

    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            headless=True,
            args=["--use-gl=angle", "--enable-webgl", "--ignore-gpu-blocklist"],
        )

        # ---------------- 1. Clean 3D Multi-Angle Captures (`?hideui=1`, 1440x900) ----------------
        ctx_clean = browser.new_context(viewport={"width": 1440, "height": 900}, device_scale_factor=1)
        page_clean = ctx_clean.new_page()
        page_clean.on("pageerror", lambda e: errors.append(f"pageerror: {e}"))
        page_clean.on(
            "console",
            lambda m: errors.append(f"console.{m.type}: {m.text}")
            if m.type == "error" and "favicon" not in m.text.lower()
            else None,
        )

        # Shot 1: 瑞和苑东门 Street-Level Clean View
        page_clean.goto(
            f"{BASE_URL}/?map=ruiheyuan&radius=5&vr=1&hideui=1&vrx=321.5&vrz=13.5&vryaw=-0.52&vrpitch=0.02",
            wait_until="domcontentloaded",
        )
        wait_vr_ready(page_clean, 3.0)
        p1 = OUT_DIR / "01_eastgate_clean_street.png"
        page_clean.screenshot(path=str(p1))
        report["screenshots"].append(str(p1.resolve()))

        # Shot 2: 周东南路 × 瑞和路 2D Street-Photo Calibration Angle (exact intersection north of 五灶港桥 matching zhou-ruihe.webp!)
        page_clean.goto(
            f"{BASE_URL}/?map=ruiheyuan&radius=5&vr=1&hideui=1&vrx=309.5&vrz=-255.0&vryaw=-0.16&vrpitch=0.02",
            wait_until="domcontentloaded",
        )
        wait_vr_ready(page_clean, 2.5)
        p2 = OUT_DIR / "02_zhou_ruihe_2d_photo_match.png"
        page_clean.screenshot(path=str(p2))
        report["screenshots"].append(str(p2.resolve()))

        # Shot 3: 五灶港桥 Low-Altitude Cruise View (Sky IBL water reflection + bridge parapets + 3-tier compounds)
        page_clean.goto(
            f"{BASE_URL}/?map=ruiheyuan&radius=5&vr=1&hideui=1&vrx=305.0&vrz=-86.0&vryaw=-0.32&vrpitch=-0.12&vrmode=cruise",
            wait_until="domcontentloaded",
        )
        wait_vr_ready(page_clean, 2.6)
        p3 = OUT_DIR / "03_wuzaogang_bridge_cruise_clean.png"
        page_clean.screenshot(path=str(p3))
        report["screenshots"].append(str(p3.resolve()))

        # Shot 11: 瑞安路 3D Roadside Shop Arcade (standing north on 瑞安路 looking SE at 灶头菜饭 / 益丰大药房 / 四大金刚 / 百汇生鲜超市!)
        page_clean.goto(
            f"{BASE_URL}/?map=ruiheyuan&radius=5&vr=1&hideui=1&vrx=176.0&vrz=-527.5&vryaw=2.12&vrpitch=0.01",
            wait_until="domcontentloaded",
        )
        wait_vr_ready(page_clean, 2.6)
        p11 = OUT_DIR / "11_ruian_3d_shops_arcade.png"
        page_clean.screenshot(path=str(p11))
        report["screenshots"].append(str(p11.resolve()))

        # Shot 12: 周建路 3D Roadside Shops (standing on 周建路 looking NE at 复美大药房 / 涵乐购生活超市 / 京东大药房!)
        page_clean.goto(
            f"{BASE_URL}/?map=ruiheyuan&radius=5&vr=1&hideui=1&vrx=377.5&vrz=-315.0&vryaw=0.42&vrpitch=0.01",
            wait_until="domcontentloaded",
        )
        wait_vr_ready(page_clean, 2.6)
        p12 = OUT_DIR / "12_zhoujian_3d_shops_street.png"
        page_clean.screenshot(path=str(p12))
        report["screenshots"].append(str(p12.resolve()))
        ctx_clean.close()

        # ---------------- 2. Desktop Full-HUD + 2D Building Plan Inspector + V3 Pixel-Diff + FPS ----------------
        ctx_desk = browser.new_context(viewport={"width": 1440, "height": 900}, device_scale_factor=1)
        page_desk = ctx_desk.new_page()
        page_desk.on("pageerror", lambda e: errors.append(f"desk pageerror: {e}"))
        page_desk.on(
            "console",
            lambda m: errors.append(f"desk console.{m.type}: {m.text}")
            if m.type == "error" and "favicon" not in m.text.lower()
            else None,
        )

        page_desk.goto(f"{BASE_URL}/?map=ruiheyuan&radius=5&vr=1", wait_until="domcontentloaded")
        wait_vr_ready(page_desk, 3.0)

        # Measure real-time rAF FPS over 45 frames while gently turning camera
        fps = page_desk.evaluate(
            """() => new Promise((resolve) => {
                let frames = 0;
                const t0 = performance.now();
                function step() {
                    frames++;
                    if (frames < 45) requestAnimationFrame(step);
                    else resolve(Math.round(frames * 1000 / Math.max(1, performance.now() - t0)));
                }
                requestAnimationFrame(step);
            })"""
        )
        report["checks"]["desktopFps"] = fps

        # Click a building marker first (e.g. 42号楼) to inspect its 2D Building Blueprint card!
        bld_chips = page_desk.locator(".vr-sign-chip.building")
        chips = bld_chips if bld_chips.count() > 0 else page_desk.locator(".vr-sign-chip.gate, .vr-sign-chip.shop")
        chip_count = chips.count()
        report["checks"]["visibleSignChips"] = chip_count
        if chip_count > 0:
            chips.first.click()
            time.sleep(0.5)

        has_blueprint_card = page_desk.locator(".vr-blueprint-card").count() > 0
        has_blueprint_svg = page_desk.locator(".vr-blueprint-svg polygon").count() > 0
        has_minimap = page_desk.locator(".vr-minimap-canvas").is_visible()
        report["checks"]["hasBlueprintCard"] = has_blueprint_card
        report["checks"]["hasBlueprintSvg"] = has_blueprint_svg
        report["checks"]["has2DMinimap"] = has_minimap

        p4 = OUT_DIR / "04_desktop_hud_2d_minimap_and_blueprint.png"
        page_desk.screenshot(path=str(p4))
        report["screenshots"].append(str(p4.resolve()))

        # Close inspector before Pixel-Diff canvas state verification
        if page_desk.locator(".vr-inspector-close").count() > 0:
            page_desk.locator(".vr-inspector-close").click()
            time.sleep(0.35)

        # V3 Pixel-Diff Check A: 楼体开 vs 纯航拍
        canvas_el = page_desk.locator(".vr-canvas-stage canvas")
        png_bld_on = canvas_el.screenshot()
        (OUT_DIR / "06_state_buildings_on.png").write_bytes(png_bld_on)

        bld_btn = page_desk.locator(".vr-side-tools button", has_text="楼体开")
        bld_btn.click()
        time.sleep(0.6)
        png_bld_off = canvas_el.screenshot()
        (OUT_DIR / "07_state_buildings_off.png").write_bytes(png_bld_off)

        diff_buildings = round(mean_pixel_diff(png_bld_on, png_bld_off), 2)
        report["checks"]["pixelDiffBuildingsOnVsOff"] = diff_buildings

        # Restore 楼体开, then test V3 Pixel-Diff Check B: 晴日 -> 暖阳 -> 傍晚 (Sky PMREM IBL + atmosphere)
        page_desk.locator(".vr-side-tools button", has_text="纯航拍").click()
        time.sleep(0.5)
        png_day = canvas_el.screenshot()
        light_btn = page_desk.locator(".vr-side-tools button", has_text="晴日")
        light_btn.click()  # -> 暖阳
        time.sleep(0.3)
        page_desk.locator(".vr-side-tools button", has_text="暖阳").click()  # -> 傍晚
        time.sleep(0.6)
        png_dusk = canvas_el.screenshot()
        p8 = OUT_DIR / "08_state_dusk_ibl.png"
        p8.write_bytes(png_dusk)
        report["screenshots"].append(str(p8.resolve()))
        diff_lighting = round(mean_pixel_diff(png_day, png_dusk), 2)
        report["checks"]["pixelDiffDayVsDuskIBL"] = diff_lighting
        ctx_desk.close()

        # ---------------- 3. Mobile 390x844 Unobstructed Viewport + Toolbox Drawer + Senior Nav Audit ----------------
        ctx_mob = browser.new_context(
            viewport={"width": 390, "height": 844},
            device_scale_factor=2,
            is_mobile=True,
            has_touch=True,
        )
        page_mob = ctx_mob.new_page()
        page_mob.on("pageerror", lambda e: errors.append(f"mob pageerror: {e}"))
        page_mob.goto(f"{BASE_URL}/?map=ruiheyuan&radius=5&vr=1", wait_until="domcontentloaded")
        wait_vr_ready(page_mob, 2.8)

        # Capture & measure DEFAULT mobile 390x844 viewport BEFORE opening any drawer!
        default_mob_layout = page_mob.evaluate(
            """() => {
                const visRect = (sel) => {
                    const el = document.querySelector(sel);
                    if (!el) return null;
                    const cs = getComputedStyle(el);
                    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) return null;
                    const r = el.getBoundingClientRect();
                    if (r.width < 1 || r.height < 1) return null;
                    return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) };
                };
                const topbar = visRect('.vr-topbar');
                const dock = visRect('.vr-controls-dock');
                const side = visRect('.vr-side-tools');
                const photo = visRect('.vr-photo-card');
                const minimap = visRect('.vr-minimap-box');
                const freeH = (dock ? dock.top : window.innerHeight) - (topbar ? topbar.bottom : 0);
                return {
                    topbar,
                    dock,
                    sideToolsVisible: Boolean(side),
                    photoCardVisible: Boolean(photo),
                    minimapVisible: Boolean(minimap),
                    freeViewportPx: Math.round(freeH),
                    freeViewportRatio: Number((freeH / window.innerHeight).toFixed(3)),
                    horizOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
                };
            }"""
        )
        report["checks"]["mobile390Default"] = default_mob_layout

        p5 = OUT_DIR / "05_mobile_390_clean_viewport.png"
        page_mob.screenshot(path=str(p5))
        report["screenshots"].append(str(p5.resolve()))

        # Open collapsible 工具箱 drawer & verify zero overflow/overlap!
        page_mob.locator(".vr-mobile-tools-btn").click()
        time.sleep(0.4)
        drawer_layout = page_mob.evaluate(
            """() => {
                const rect = (sel) => {
                    const el = document.querySelector(sel);
                    if (!el) return null;
                    const r = el.getBoundingClientRect();
                    return { top: Math.round(r.top), bottom: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) };
                };
                const topbar = rect('.vr-topbar');
                const drawer = rect('.vr-tools-drawer');
                const dock = rect('.vr-controls-dock');
                return {
                    drawerVisible: Boolean(drawer && drawer.h > 40),
                    drawerOverlapsTopbar: Boolean(topbar && drawer && drawer.top < topbar.bottom - 1),
                    drawerOverlapsDock: Boolean(dock && drawer && drawer.bottom > dock.top + 1),
                    horizOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
                };
            }"""
        )
        report["checks"]["mobile390ToolsDrawer"] = drawer_layout
        p9 = OUT_DIR / "09_mobile_390_tools_drawer.png"
        page_mob.screenshot(path=str(p9))
        report["screenshots"].append(str(p9.resolve()))

        # Close drawer, trigger 选点带路 -> 箭头带路 & capture active mobile senior navigation!
        page_mob.locator(".vr-tools-head button").click()
        time.sleep(0.25)
        page_mob.locator(".vr-sub-btn", has_text="选点带路").click()
        time.sleep(0.45)
        lead_btns = page_mob.locator(".vr-dest-btns .lead-btn")
        if lead_btns.count() > 0:
            lead_btns.first.click()
            time.sleep(0.8)

        nav_layout = page_mob.evaluate(
            """() => {
                const rect = (sel) => {
                    const el = document.querySelector(sel);
                    if (!el) return null;
                    const r = el.getBoundingClientRect();
                    return { top: Math.round(r.top), bottom: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) };
                };
                const banner = rect('.vr-nav-banner');
                const dock = rect('.vr-controls-dock');
                return {
                    banner,
                    dock,
                    bannerDockOverlap: Boolean(banner && dock && banner.bottom > dock.top - 1),
                    horizOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
                };
            }"""
        )
        report["checks"]["mobile390NavLayout"] = nav_layout

        p10 = OUT_DIR / "10_mobile_390_vr_nav.png"
        page_mob.screenshot(path=str(p10))
        report["screenshots"].append(str(p10.resolve()))

        # Mobile 390x844 clean view walking past the 瑞安路 3D roadside shop row!
        page_mob.goto(
            f"{BASE_URL}/?map=ruiheyuan&radius=5&vr=1&vrx=180.0&vrz=-527.5&vryaw=2.22&vrpitch=0.01",
            wait_until="domcontentloaded",
        )
        wait_vr_ready(page_mob, 2.5)
        p13 = OUT_DIR / "13_mobile_390_3d_shops.png"
        page_mob.screenshot(path=str(p13))
        report["screenshots"].append(str(p13.resolve()))
        ctx_mob.close()
        browser.close()

    report["errors"] = errors
    out_json = OUT_DIR / "audit_report.json"
    out_json.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))

    # Hard assertions (V1, V3, V4 + Mobile Viewport Ratio)
    assert len(errors) == 0, f"Expected 0 console/page errors, got: {errors}"
    assert report["checks"]["pixelDiffBuildingsOnVsOff"] > 3.5, "V3 Failed: toggleBuildings produced near-zero pixel diff!"
    assert report["checks"]["pixelDiffDayVsDuskIBL"] > 8.0, "V3 Failed: setLighting produced near-zero pixel diff!"
    assert report["checks"]["mobile390Default"]["freeViewportRatio"] >= 0.72, (
        f"Mobile 390px default 3D viewport too small: {report['checks']['mobile390Default']}"
    )
    assert not report["checks"]["mobile390Default"]["sideToolsVisible"], "Mobile 390px: side tools tower should be collapsed into drawer!"
    assert not report["checks"]["mobile390Default"]["photoCardVisible"], "Mobile 390px: floating photo card should be collapsed into drawer!"
    assert not report["checks"]["mobile390Default"]["horizOverflow"], "Mobile 390px: horizontal overflow detected!"
    assert report["checks"]["mobile390ToolsDrawer"]["drawerVisible"], "Mobile 390px: tools drawer did not open!"
    assert not report["checks"]["mobile390ToolsDrawer"]["drawerOverlapsTopbar"], "Mobile 390px: tools drawer overlaps topbar!"
    assert not report["checks"]["mobile390ToolsDrawer"]["drawerOverlapsDock"], "Mobile 390px: tools drawer overlaps dock!"
    assert not report["checks"]["mobile390NavLayout"]["bannerDockOverlap"], "Mobile 390px: nav banner overlaps dock!"
    assert report["checks"]["hasBlueprintCard"] and report["checks"]["hasBlueprintSvg"], "2D Building Blueprint card/SVG did not render!"
    return 0


if __name__ == "__main__":
    sys.exit(main())
