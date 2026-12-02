"""End-to-end Playwright verification for 10km offline space packs, VR walkthrough & AR street guide."""
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8787"
OUT_DIR = Path(__file__).resolve().parents[1] / ".test-output" / "immersive-e2e"
OUT_DIR.mkdir(parents=True, exist_ok=True)

INSTRUMENT = """(() => {
  window.spoken = [];
  Object.defineProperty(window, 'speechSynthesis', {
    value: { speak: u => window.spoken.push(u.text), cancel: () => {} }
  });
  Object.defineProperty(navigator, 'geolocation', {
    value: {
      getCurrentPosition: ok => ok({
        coords: { latitude: 30.2512, longitude: 120.1619, accuracy: 8, heading: 0, speed: 1 },
        timestamp: Date.now()
      }),
      watchPosition: () => 1,
      clearWatch: () => {}
    }
  });
})()"""


def route_fixture(request):
    raw = request.request.url.split("/driving/")[1].split("?")[0]
    start, end = [[float(n) for n in pt.split(",")] for pt in raw.split(";")]
    mid = [(start[0] + end[0]) / 2, end[1]]
    coords = [start, mid, end]
    steps = [
        {"maneuver": {"type": "depart", "modifier": "straight", "location": start}, "name": "湖滨路"},
        {"maneuver": {"type": "turn", "modifier": "left", "location": mid}, "name": "延安路"},
        {"maneuver": {"type": "arrive", "modifier": "straight", "location": end}, "name": "终点"},
    ]
    request.fulfill(
        json={
            "code": "Ok",
            "routes": [
                {
                    "distance": 1450,
                    "duration": 1140,
                    "geometry": {"coordinates": coords},
                    "legs": [{"steps": steps}],
                }
            ],
            "waypoints": [{"distance": 2}, {"distance": 3}],
        },
        headers={"access-control-allow-origin": "*"},
    )


def run():
    with sync_playwright() as p:
        browser = p.chromium.launch(
            channel="chrome",
            headless=True,
            args=["--enable-unsafe-swiftshader"],
        )
        context = browser.new_context(viewport={"width": 1280, "height": 840})
        context.add_init_script(INSTRUMENT)
        context.route("https://routing.openstreetmap.de/**", route_fixture)
        context.route("https://server.arcgisonline.com/**", lambda r: r.abort())
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))

        page.goto(BASE, wait_until="domcontentloaded")
        expect(page.locator(".map-stage")).to_be_visible(timeout=20000)

        # 1. Verify optional user-choice 10km offline pack banner appears without auto-downloading
        banner = page.locator(".offline-banner")
        expect(banner).to_be_visible(timeout=15000)
        expect(banner).to_contain_text("10公里实景空间")
        cached_before = page.evaluate(
            "async () => { const c = await caches.open('linli-immersive-packs-v2'); return (await c.keys()).length; }"
        )
        assert cached_before == 0, f"Should not auto-download before user clicks! Got {cached_before}"

        # 2. Open Offline Space Packs Download Center & verify real 10km packs
        page.get_by_role("button", name="离线空间包").click()
        dialog = page.get_by_role("dialog")
        expect(dialog).to_be_visible()
        expect(dialog.locator(".pack-card").first).to_be_visible(timeout=10000)
        pack_count = dialog.locator(".pack-card").count()
        assert pack_count >= 1, "Expected at least 1 built 10km pack"
        page.screenshot(path=str(OUT_DIR / "01_offline_packs_modal.png"))

        # 3. User opts in to download the current (Hangzhou) 10km offline pack
        hz_card = dialog.locator(".pack-card.current").first
        hz_card.get_by_role("button", name="下载离线包").click()
        expect(hz_card.get_by_text("已离线就绪")).to_be_visible(timeout=90000)
        cached_after = page.evaluate(
            "async () => { const c = await caches.open('linli-immersive-packs-v2'); return (await c.keys()).length; }"
        )
        assert cached_after >= 10, f"Expected cached pack files in Cache API, got {cached_after}"
        page.screenshot(path=str(OUT_DIR / "02_pack_downloaded.png"))

        # 4. Enter first-person 10km VR streetscape walkthrough directly from downloaded pack
        hz_card.get_by_role("button", name="进入 VR 实景认路").click()
        vr = page.locator(".vr-overlay")
        expect(vr).to_be_visible(timeout=15000)
        expect(vr.locator(".vr-loading-mask")).to_be_hidden(timeout=30000)
        expect(vr.locator(".vr-canvas-stage canvas")).to_be_visible()
        expect(vr.locator(".vr-minimap-canvas")).to_be_visible()
        expect(vr.locator(".vr-offline-badge")).to_be_visible()

        # Walk forward, turn, switch HD/Satellite/Pure-Aerial, lighting, elevated view, stereo VR, and speak
        page.wait_for_timeout(900)
        page.screenshot(path=str(OUT_DIR / "03_vr_hd_street.png"))
        vr.get_by_role("button", name="楼体开").click()
        page.wait_for_timeout(350)
        page.screenshot(path=str(OUT_DIR / "03b_vr_pure_satellite.png"))
        vr.get_by_role("button", name="纯航拍").click()
        vr.get_by_role("button", name="高清实景").click()
        page.wait_for_timeout(350)
        vr.get_by_role("button", name="纯卫星").click()
        vr.get_by_role("button", name="向右转看").click()
        vr.get_by_role("button", name="高处看").click()
        page.wait_for_timeout(450)
        page.screenshot(path=str(OUT_DIR / "04_vr_elevated.png"))
        vr.get_by_role("button", name="回地面").click()
        vr.get_by_role("button", name="晴日").click()
        vr.get_by_role("button", name="VR分屏").click()
        expect(vr.locator(".vr-stereo-divider")).to_be_visible()
        vr.get_by_role("button", name="VR分屏").click()
        vr.get_by_role("button", name="播报周围地标").click()
        assert len(page.evaluate("window.spoken")) >= 1, "VR surroundings voice announcement did not fire"

        # 5. Switch directly from VR to AR Street Guide
        vr.get_by_role("button", name="切 AR").click()
        ar = page.locator(".ar-overlay")
        expect(ar).to_be_visible(timeout=10000)
        page.wait_for_timeout(600)
        page.screenshot(path=str(OUT_DIR / "05_ar_street_guide.png"))
        ar.get_by_role("button", name="播报眼前方向有什么").click()
        assert len(page.evaluate("window.spoken")) >= 2, "AR voice readout did not fire"
        ar.get_by_role("button", name="退出 AR 实景").click()
        expect(ar).to_be_hidden()

        # 6. Plan a route to Leifeng Pagoda (~2.3km away) and verify RoutePanel offers "VR 模拟走一遍" and auto-walk
        page.locator(".landmark-card").filter(has_text="雷峰塔").click()
        page.get_by_role("button", name="去这里").click()
        expect(page.get_by_role("button", name="VR 模拟走一遍")).to_be_visible(timeout=10000)
        page.get_by_role("button", name="VR 模拟走一遍").click()
        expect(vr).to_be_visible(timeout=15000)
        expect(vr.locator(".vr-loading-mask")).to_be_hidden(timeout=30000)
        expect(vr.get_by_role("button", name="沿路线模拟走一遍")).to_be_visible()
        vr.get_by_role("button", name="沿路线模拟走一遍").click()
        page.wait_for_timeout(700)
        page.screenshot(path=str(OUT_DIR / "06_vr_route_autowalk.png"))
        vr.get_by_role("button", name="退出 VR 实景").click()

        # 7. Verify delete offline pack frees Cache API cleanly
        page.on("dialog", lambda d: d.accept())
        page.get_by_role("button", name="离线已就绪").click()
        dialog.locator(".pack-card.current").first.get_by_role("button", name="删除释放空间").click()
        expect(dialog.locator(".pack-card.current").first.get_by_role("button", name="下载离线包")).to_be_visible(timeout=10000)
        page.get_by_role("button", name="关闭窗口").click()

        # 8. Responsive overflow checks down to 320px + large text mode
        for width in [1440, 1024, 768, 390, 320]:
            page.set_viewport_size({"width": width, "height": 844})
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), f"Overflow at {width}px"
        page.get_by_role("button", name="大字模式").click()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), "Overflow at 320px large-text"

        assert not errors, f"Page errors: {errors}"
        browser.close()
        print(f"PASS: 10km offline pack ({pack_count} packs) download/delete, Cache API, VR streetscape, route auto-walk, AR guide & 320px-1440px responsive checks.")


if __name__ == "__main__":
    run()
