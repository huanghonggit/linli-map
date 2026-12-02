import React, { useEffect, useRef } from "react";
import { distanceText } from "../geo.js";

/**
 * Open-world 5km game-space live radar minimap:
 * Draws nearby OSM parks, rivers, graded roads, active route, rotating FOV vision cone & north marker.
 * Clicking anywhere inside the radar teleports the player straight to that street coordinate!
 */
export default function VrMinimap({
  worldRef,
  hud,
  onTeleportLocal,
}) {
  const canvasRef = useRef(null);
  const lastDataRef = useRef(null);
  const lastDrawRef = useRef({ x: Infinity, z: Infinity, yaw: Infinity, n: -1 });

  useEffect(() => {
    const canvas = canvasRef.current;
    const world = worldRef.current;
    if (!canvas || !world || !hud) return;
    const data = world.getMinimapData?.();
    if (!data) return;
    lastDataRef.current = data;

    const yaw = Number.isFinite(hud.yaw) ? hud.yaw : (hud.headingDeg || 0) * (Math.PI / 180);
    const prev = lastDrawRef.current;
    const rLen =
      (data.roads?.length || 0) + (data.waters?.length || 0) + (data.buildings2d?.length || 0);
    if (
      Math.hypot(data.px - prev.x, data.pz - prev.z) < 2.5 &&
      Math.abs(yaw - prev.yaw) < 0.05 &&
      rLen === prev.n
    ) {
      return;
    }
    lastDrawRef.current = { x: data.px, z: data.pz, yaw, n: rLen };

    const size = 148;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== size * dpr || canvas.height !== size * dpr) {
      canvas.width = size * dpr;
      canvas.height = size * dpr;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const cx = size / 2;
    const cy = size / 2;
    const r = size / 2 - 2;
    const scale = r / (data.rangeM || 260); // tighter 260m radius so 2D building footprints & numbers read crisply!

    ctx.clearRect(0, 0, size, size);
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.clip();

    // Solid dark architectural slate-emerald radar surface
    ctx.fillStyle = "#12211a";
    ctx.fillRect(0, 0, size, size);

    const toPx = (wx, wz) => [cx + (wx - data.px) * scale, cy + (wz - data.pz) * scale];

    // 1. Subtle distance range ring (130m)
    ctx.strokeStyle = "rgba(180, 224, 198, 0.14)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.5, 0, Math.PI * 2);
    ctx.stroke();

    // 2. Real OSM green parks
    ctx.fillStyle = "rgba(74, 152, 96, 0.36)";
    for (const poly of data.greens || []) {
      if (poly.length < 3) continue;
      ctx.beginPath();
      for (let i = 0; i < poly.length; i++) {
        const [sx, sy] = toPx(poly[i][0], poly[i][1]);
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.closePath();
      ctx.fill();
    }

    // 3. Real 5km waterways (五灶港 etc.)
    ctx.fillStyle = "rgba(68, 174, 224, 0.62)";
    for (const poly of data.waters || []) {
      if (poly.length < 3) continue;
      ctx.beginPath();
      for (let i = 0; i < poly.length; i++) {
        const [sx, sy] = toPx(poly[i][0], poly[i][1]);
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.closePath();
      ctx.fill();
    }

    // 3b. 2D Building Blueprint Footprints (`plan2d.json.gz`) + closest building number labels!
    if (data.buildings2d?.length) {
      ctx.lineWidth = 0.85;
      for (const b of data.buildings2d) {
        const ring = b.p;
        if (!ring || ring.length < 3) continue;
        ctx.beginPath();
        for (let i = 0; i < ring.length; i++) {
          const [sx, sy] = toPx(ring[i][0], ring[i][1]);
          if (i === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        }
        ctx.closePath();
        ctx.fillStyle = b.n ? "rgba(236, 214, 172, 0.42)" : "rgba(186, 204, 194, 0.25)";
        ctx.strokeStyle = b.n ? "rgba(250, 226, 174, 0.78)" : "rgba(196, 218, 206, 0.44)";
        ctx.fill();
        ctx.stroke();
      }
    }

    // 4. Real OSM surface roads
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const rd of data.roads || []) {
      if (!rd.p || rd.p.length < 2) continue;
      ctx.strokeStyle =
        rd.c === 0
          ? "#f2c86b"
          : rd.c === 1
            ? "rgba(236, 245, 240, 0.88)"
            : "rgba(155, 182, 168, 0.56)";
      ctx.lineWidth = rd.c <= 1 ? 2.8 : 1.4;
      ctx.beginPath();
      for (let i = 0; i < rd.p.length; i++) {
        const [sx, sy] = toPx(rd.p[i][0], rd.p[i][1]);
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.stroke();
    }

    // 4b. Compact building numbers on closest 6 named footprints (zero overlap check)
    if (data.buildings2d?.length) {
      ctx.font = "700 8.5px 'Microsoft YaHei UI', sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const drawnBoxes = [];
      for (const b of data.buildings2d) {
        if (!b.n || b.d2 > 145 * 145) continue;
        const [bx, by] = toPx(b.cx, b.cz);
        if (Math.hypot(bx - cx, by - cy) > r - 14 || Math.hypot(bx - cx, by - cy) < 11) continue;
        const shortN = b.n.replace(/号楼$/, "号").slice(0, 5);
        const tw = shortN.length * 7 + 4;
        if (drawnBoxes.some(([ox, oy, ow]) => Math.abs(ox - bx) < (ow + tw) * 0.5 && Math.abs(oy - by) < 11)) {
          continue;
        }
        drawnBoxes.push([bx, by, tw]);
        ctx.fillStyle = "rgba(14, 28, 21, 0.82)";
        ctx.fillRect(bx - tw * 0.5, by - 5.5, tw, 11);
        ctx.fillStyle = "#ffe89e";
        ctx.fillText(shortN, bx, by + 0.5);
        if (drawnBoxes.length >= 6) break;
      }
    }

    // 5. Active planned navigation route
    if (data.route?.length >= 2) {
      ctx.strokeStyle = "#3be68e";
      ctx.lineWidth = 3;
      ctx.beginPath();
      for (let i = 0; i < data.route.length; i++) {
        const [sx, sy] = toPx(data.route[i][0], data.route[i][1]);
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.stroke();
    }

    // 6. Player rotating 68-deg FOV vision cone (yaw=0 -> North = -Y on canvas)
    const angle = yaw - Math.PI / 2;
    ctx.fillStyle = "rgba(64, 224, 144, 0.26)";
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, 38, angle - 0.58, angle + 0.58);
    ctx.closePath();
    ctx.fill();

    // 7. Player directional marker dot
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(cx, cy, 5.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#1b9e5e";
    ctx.beginPath();
    ctx.arc(cx, cy, 3.6, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();

    // Crisp outer bezel ring
    ctx.strokeStyle = "rgba(162, 224, 188, 0.52)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
  }, [worldRef, hud]);

  function handleClick(e) {
    const data = lastDataRef.current;
    const canvas = canvasRef.current;
    if (!data || !canvas || !onTeleportLocal) return;
    const rect = canvas.getBoundingClientRect();
    const dx = e.clientX - rect.left - rect.width / 2;
    const dy = e.clientY - rect.top - rect.height / 2;
    const r = rect.width / 2 - 2;
    if (Math.hypot(dx, dy) > r) return;
    const mpp = (data.rangeM || 260) / r;
    onTeleportLocal(data.px + dx * mpp, data.pz + dy * mpp);
  }

  const radiusKm = Math.round((hud?.playRadius || 5000) / 1000);
  return (
    <div className="vr-minimap-box" aria-label="5公里实景2D建筑平面小地图">
      <div className="vr-minimap-ring">
        <span className="vr-minimap-north" aria-hidden="true">N</span>
        <canvas
          ref={canvasRef}
          className="vr-minimap-canvas"
          title="2D建筑平面实景小地图：点任意街道或楼栋位置可直接移步"
          onClick={handleClick}
        />
      </div>
      <span className="vr-minimap-cap">
        {hud?.hasBlender5km
          ? `2D建筑图 · 距东门 ${distanceText(hud?.distFromCenter || 0)}`
          : `${radiusKm}公里空间 · 距中心 ${distanceText(hud?.distFromCenter || 0)}`}
      </span>
    </div>
  );
}
