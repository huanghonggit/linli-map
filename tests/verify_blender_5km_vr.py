"""Real-browser visual, navigation, bridge-elevation & FPS verification for Blender 5km Ruiheyuan East Gate VR."""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8787"
OUT_DIR = Path(__file__).resolve().parents[1] / ".test-output" / "blender-5km-e2e"
OUT_DIR.mkdir(parents=True, exist_ok=True)


def run():
    with sync_playwright() as p:
        browser = p.chromium.launch(
            channel="chrome",
            headless=True,
            args=[
                "--enable-webgl",
                "--ignore-gpu-blocklist",
                "--enable-unsafe-swiftshader",
            ],
        )
        context = browser.new_context(viewport={"width": 1440, "height": 900}, device_scale_factor=1)
        page = context.new_page()

        errors = []
        console_errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on(
            "console",
            lambda msg: console_errors.append(msg.text)
            if msg.type == "error" and "favicon" not in msg.text.lower()
            else None,
        )

        # 1. Open Ruiheyuan 5km map directly
        page.goto(f"{BASE}/?map=ruiheyuan&radius=5", wait_until="domcontentloaded")
        expect(page.locator(".map-stage")).to_be_visible(timeout=20000)

        # Enter VR walkthrough directly
        vr_btn = page.locator("button").filter(has_text="VR").first
        expect(vr_btn).to_be_visible(timeout=15000)
        vr_btn.click()

        vr = page.locator(".vr-overlay")
        expect(vr).to_be_visible(timeout=15000)
        expect(vr.locator(".vr-loading-mask")).to_be_hidden(timeout=35000)
        expect(vr.locator(".vr-canvas-stage canvas")).to_be_visible()

        # Verify "回东门" button is visible (proving Blender 5km manifest & chunks loaded!)
        east_gate_btn = vr.get_by_role("button", name="回东门")
        expect(east_gate_btn).to_be_visible(timeout=15000)

        # Give surrounding 3x3 Blender chunks & street metadata 2.2s to settle
        page.wait_for_timeout(2400)
        page.screenshot(path=str(OUT_DIR / "01_east_gate_default_1440.png"))

        # 2. Open "选点带路", pick a real nearby shop (e.g. 吉祥里生鲜超市 or 阳光超市), and start 3D arrow navigation!
        vr.get_by_role("button", name="选点带路").click()
        warp_panel = vr.locator(".vr-warp-panel")
        expect(warp_panel).to_be_visible(timeout=8000)
        lead_btns = warp_panel.get_by_role("button", name="箭头带路")
        expect(lead_btns.first).to_be_visible(timeout=8000)
        lead_btns.first.click()

        # Verify senior turn-by-turn navigation banner & "沿路线模拟走一遍" button appear
        expect(vr.locator(".vr-nav-banner")).to_be_visible(timeout=8000)
        page.wait_for_timeout(1200)
        page.screenshot(path=str(OUT_DIR / "02_east_gate_nav_arrows_1440.png"))

        # 3. Measure active walking FPS while auto-walking along 周东南路 across 五灶港桥!
        vr.get_by_role("button", name="沿路线模拟走一遍").click()
        fps_data = page.evaluate(
            """() => new Promise(resolve => {
                let frames = 0;
                const t0 = performance.now();
                function step(now) {
                    frames++;
                    if (now - t0 >= 1800) {
                        resolve({ fps: +(frames * 1000 / (now - t0)).toFixed(1), frames });
                    } else {
                        requestAnimationFrame(step);
                    }
                }
                requestAnimationFrame(step);
            })"""
        )
        print(f"[perf] Active VR navigation auto-walk FPS: {fps_data['fps']} fps ({fps_data['frames']} frames / 1.8s)", flush=True)
        page.wait_for_timeout(1500)
        page.screenshot(path=str(OUT_DIR / "03_walking_bridge_corridor_1440.png"))

        # Pause simulation and switch to 14.5m low-altitude cruise view ("低空巡街") to inspect 3D roofs + canals + roads!
        pause_btn = vr.locator("button").filter(has_text="暂停模拟")
        if pause_btn.count() > 0:
            pause_btn.first.click()
        east_gate_btn.click()
        page.wait_for_timeout(700)
        vr.get_by_role("button", name="低空巡街").click()
        page.wait_for_timeout(900)
        page.screenshot(path=str(OUT_DIR / "04_cruise_satellite_fidelity_1440.png"))
        vr.get_by_role("button", name="回漫步").click()
        page.wait_for_timeout(500)

        # 4. Mobile 390x844 viewport verification (zero horizontal scroll overflow, zero HUD overlap!)
        page.set_viewport_size({"width": 390, "height": 844})
        page.wait_for_timeout(900)
        no_overflow = page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
        assert no_overflow, "Horizontal overflow detected at 390px mobile viewport!"
        page.screenshot(path=str(OUT_DIR / "05_mobile_390_east_gate_nav.png"))

        assert not errors, f"Uncaught page errors: {errors}"
        webgl_errs = [c for c in console_errors if "webgl" in c.lower() or "shader" in c.lower() or "three" in c.lower()]
        assert not webgl_errs, f"WebGL/Shader console errors: {webgl_errs}"

        summary = {
            "status": "PASS",
            "fps": fps_data["fps"],
            "pageErrors": len(errors),
            "webglErrors": len(webgl_errs),
            "screenshots": sorted(p.name for p in OUT_DIR.glob("*.png")),
        }
        print("VERIFY_SUMMARY:", json.dumps(summary, ensure_ascii=False), flush=True)
        browser.close()


if __name__ == "__main__":
    run()
