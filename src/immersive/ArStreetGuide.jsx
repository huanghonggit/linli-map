import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  X,
  Compass,
  Volume2,
  MapPin,
  Navigation,
  Camera,
  CameraOff,
  Glasses,
  LocateFixed,
} from "lucide-react";
import { bearing, direction, distanceText, meters } from "../geo.js";
import { enableAudio, locate, speak } from "../services.js";
import { gunzipBuffer } from "../map/meshDecoder.js";
import { fetchPackResource, loadPackManifest } from "../offline/packManager.js";
import { packProjection } from "./streetWorld.js";

function signedAngleDiff(targetDeg, headingDeg) {
  let d = ((targetDeg - headingDeg + 540) % 360) - 180;
  if (d < -180) d += 360;
  return d;
}

export default function ArStreetGuide({
  pack,
  center,
  target,
  fallbackPlaces = [],
  onClose,
  onOpenVr,
  notify,
}) {
  const videoRef = useRef(null);
  const [cameraState, setCameraState] = useState("starting"); // starting | live | simulated
  const [pos, setPos] = useState(center);
  const [gpsStatus, setGpsStatus] = useState("using-center");
  const [heading, setHeading] = useState(0);
  const [compassLive, setCompassLive] = useState(false);
  const [packPois, setPackPois] = useState([]);

  // 1. Open rear camera for real-world AR overlay (graceful simulated fallback on desktop/denied)
  useEffect(() => {
    let stream = null;
    let alive = true;
    async function startCamera() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraState("simulated");
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
        if (!alive) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
        setCameraState("live");
      } catch {
        if (alive) setCameraState("simulated");
      }
    }
    void startCamera();
    return () => {
      alive = false;
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  // 2. Listen to device compass / gyroscope when available
  useEffect(() => {
    function onOrient(e) {
      const h =
        typeof e.webkitCompassHeading === "number"
          ? e.webkitCompassHeading
          : typeof e.alpha === "number"
            ? (360 - e.alpha) % 360
            : null;
      if (h !== null && Number.isFinite(h)) {
        setHeading(Math.round(h));
        setCompassLive(true);
      }
    }
    window.addEventListener("deviceorientationabsolute", onOrient, true);
    window.addEventListener("deviceorientation", onOrient, true);
    return () => {
      window.removeEventListener("deviceorientationabsolute", onOrient, true);
      window.removeEventListener("deviceorientation", onOrient, true);
    };
  }, []);

  // 3. Load nearby real POIs & street intersection signs from offline 10km pack (cache-first!)
  useEffect(() => {
    if (!pack?.id || !pos) return;
    const ctl = new AbortController();
    (async () => {
      try {
        const manifest = await loadPackManifest(pack.id, ctl.signal);
        const proj = packProjection(manifest);
        const loc = proj.toLocal(pos);
        const half = manifest.halfWidth;
        const bw = manifest.blockWidth;
        const gx = Math.max(0, Math.min(manifest.tileGrid - 1, Math.floor((loc.x + half) / bw)));
        const gz = Math.max(0, Math.min(manifest.tileGrid - 1, Math.floor((loc.z + half) / bw)));
        const stLookup = new Map(manifest.streetChunks.map((c) => [`${c.gx}-${c.gz}`, c]));
        const collected = [];
        for (let dx = -1; dx <= 1; dx++) {
          for (let dz = -1; dz <= 1; dz++) {
            const entry = stLookup.get(`${gx + dx}-${gz + dz}`);
            if (!entry) continue;
            try {
              const res = await fetchPackResource(
                `/models/immersive/${pack.id}/${entry.file}`,
                ctl.signal,
              );
              const raw = await gunzipBuffer(await res.arrayBuffer());
              const data = JSON.parse(new TextDecoder().decode(raw));
              for (const p of data.pois || []) {
                collected.push({
                  id: `poi-${p.name}-${p.x}-${p.z}`,
                  name: p.name,
                  label: p.label || "地标",
                  type: p.type || "landmark",
                  lat: p.lat,
                  lon: p.lon,
                });
              }
              for (const sg of data.signs || []) {
                const g = proj.toGeo(sg.x, sg.z);
                collected.push({
                  id: `sign-${sg.r1}-${sg.r2}-${sg.x}`,
                  name: `${sg.r1} × ${sg.r2}`,
                  label: "路口",
                  type: "junction",
                  lat: g.lat,
                  lon: g.lon,
                });
              }
            } catch {
              /* ignore single missing tile */
            }
          }
        }
        if (!ctl.signal.aborted) setPackPois(collected);
      } catch {
        /* fallbackPlaces still work */
      }
    })();
    return () => ctl.abort();
  }, [pack?.id, Math.round((pos?.lat || 0) * 100), Math.round((pos?.lon || 0) * 100)]);

  async function refreshGps() {
    setGpsStatus("locating");
    try {
      const fix = await locate({ forCenter: true });
      setPos({ lat: fix.lat, lon: fix.lon });
      setGpsStatus("live");
      notify?.(`已更新您的实景定位（误差约 ${Math.round(fix.accuracy || 10)} 米）`);
    } catch (err) {
      setGpsStatus("using-center");
      notify?.(err.message || "暂未获取 GPS，当前以地图中心模拟 AR 实景");
    }
  }

  // Merge target + user/community places + offline 10km POIs & intersections
  const candidates = useMemo(() => {
    const merged = [
      ...(target ? [{ ...target, isTarget: true, label: "目的地" }] : []),
      ...fallbackPlaces.map((p) => ({ ...p, label: p.hint || "地点" })),
      ...packPois,
    ];
    const seen = new Set();
    return merged
      .filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon))
      .map((p) => {
        const d = meters(pos, p);
        const brg = bearing(pos, p);
        return { ...p, distance: d, bearing: brg };
      })
      .filter((p) => {
        if (!p.isTarget && (p.distance > 900 || p.distance < 8)) return false;
        const key = `${p.name}-${Math.round(p.bearing / 8)}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => Number(Boolean(b.isTarget)) - Number(Boolean(a.isTarget)) || a.distance - b.distance);
  }, [pos, target, fallbackPlaces, packPois]);

  const FOV = 68;
  const inView = useMemo(() => {
    const list = [];
    for (const item of candidates) {
      const diff = signedAngleDiff(item.bearing, heading);
      if (Math.abs(diff) > FOV * 0.42) continue;
      const xPct = Math.max(14, Math.min(86, 50 + (diff / FOV) * 90));
      // Closer landmarks sit slightly lower in perspective; farther ones near horizon
      const depthNorm = Math.min(1, item.distance / 700);
      const yPct = 44 - depthNorm * 14 + (list.length % 3) * 10;
      if (
        list.some(
          (other) =>
            Math.abs(other.xPct - xPct) < 15 && Math.abs(other.yPct - yPct) < 9,
        )
      ) {
        continue;
      }
      list.push({ ...item, diff, xPct, yPct });
      if (list.length >= 6) break;
    }
    return list;
  }, [candidates, heading]);

  const targetGuidance = useMemo(() => {
    if (!target) return null;
    const d = meters(pos, target);
    const brg = bearing(pos, target);
    const diff = signedAngleDiff(brg, heading);
    return {
      name: target.name,
      distance: d,
      diff,
      hint:
        Math.abs(diff) <= 18
          ? `正前方直行约 ${distanceText(d)}`
          : diff > 0
            ? `请向右转 ${Math.round(diff)}°（${direction(brg)}方向，约 ${distanceText(d)}）`
            : `请向左转 ${Math.round(-diff)}°（${direction(brg)}方向，约 ${distanceText(d)}）`,
    };
  }, [pos, target, heading]);

  // Horizontal touch drag to sweep heading in simulated / non-compass devices
  const dragX = useRef(null);
  function onDown(e) {
    dragX.current = e.clientX;
  }
  function onMove(e) {
    if (dragX.current === null) return;
    const dx = e.clientX - dragX.current;
    dragX.current = e.clientX;
    setHeading((h) => (Math.round(h - dx * 0.35) + 360) % 360);
  }
  function onUp() {
    dragX.current = null;
  }

  function speakAhead() {
    enableAudio();
    const parts = [`当前面朝${direction(heading)}方向`];
    if (targetGuidance) parts.push(`前往${targetGuidance.name}，${targetGuidance.hint}`);
    if (inView.length) {
      const names = inView
        .filter((x) => !x.isTarget)
        .slice(0, 3)
        .map((x) => `${x.name}，距离约 ${distanceText(x.distance)}`)
        .join("；");
      if (names) parts.push(`前方视野内有：${names}`);
    } else {
      parts.push("当前正前方 900 米内暂无已收录路标，可左右转动机身查看其他方向");
    }
    const text = parts.join("。") + "。";
    speak(text);
    notify?.(text);
  }

  return (
    <div
      className="ar-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="AR 实景相机认路"
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
    >
      {cameraState === "live" ? (
        <video
          ref={videoRef}
          className="ar-video"
          playsInline
          muted
          autoPlay
        />
      ) : (
        <div className="ar-simulated-bg">
          <div className="ar-horizon-grid" />
          <div className="ar-sim-badge">
            <CameraOff size={16} />
            <span>
              {cameraState === "starting"
                ? "正在启动实景相机…"
                : "实景模拟模式（左右拖动画面或滑动下方罗盘体验 AR 认路）"}
            </span>
          </div>
        </div>
      )}

      {/* Top Compass Strip & Actions */}
      <header className="vr-topbar">
        <div className="vr-status-pill">
          <Compass size={18} />
          <div>
            <strong>
              AR 实景认路 · 面朝{direction(heading)} ({heading}°)
            </strong>
            <small>
              {cameraState === "live" ? "后置实景相机已开启" : "模拟实景视野"} ·{" "}
              {gpsStatus === "live" ? "真实 GPS 定位中" : "基于当前地图位置"}
            </small>
          </div>
        </div>
        <div className="vr-top-actions">
          <button type="button" className="vr-pill-btn" onClick={refreshGps}>
            <LocateFixed size={16} />
            <span>定位</span>
          </button>
          {pack && onOpenVr && (
            <button
              type="button"
              className="vr-pill-btn accent"
              onClick={() => onOpenVr(pos)}
            >
              <Glasses size={16} />
              <span>切 VR</span>
            </button>
          )}
          <button
            type="button"
            className="vr-pill-btn close"
            aria-label="退出 AR 实景"
            onClick={onClose}
          >
            <X size={20} />
            <span>退出</span>
          </button>
        </div>
      </header>

      {/* Projected AR Floating Landmarks & Street Intersections */}
      <div className="ar-markers-layer">
        {inView.map((item) => (
          <button
            key={item.id}
            type="button"
            className={
              "ar-float-card" +
              (item.isTarget ? " is-target" : "") +
              (item.type === "junction" ? " is-junction" : "")
            }
            style={{ left: `${item.xPct}%`, top: `${item.yPct}%` }}
            onClick={(e) => {
              e.stopPropagation();
              enableAudio();
              speak(`${item.name}，${item.label}，在您前方约 ${distanceText(item.distance)}`);
            }}
          >
            <span className="ar-card-head">
              <MapPin size={15} />
              <strong>{item.name}</strong>
            </span>
            <small>
              {item.label} · {distanceText(item.distance)}
            </small>
          </button>
        ))}
      </div>

      {/* Bottom 3D Perspective Target Arrow & Controls */}
      <div className="ar-bottom-dock" onPointerDown={(e) => e.stopPropagation()}>
        {targetGuidance && (
          <div className="ar-arrow-box">
            <div
              className={
                "ar-arrow-disc" + (Math.abs(targetGuidance.diff) <= 18 ? " aligned" : "")
              }
              style={{ transform: `rotate(${targetGuidance.diff}deg)` }}
            >
              <Navigation size={34} />
            </div>
            <div>
              <strong>目标：{targetGuidance.name}</strong>
              <p>{targetGuidance.hint}</p>
            </div>
          </div>
        )}

        {!compassLive && (
          <label className="ar-heading-slider">
            <span>转动朝向（{direction(heading)} {heading}°）</span>
            <input
              type="range"
              min={0}
              max={359}
              value={heading}
              onChange={(e) => setHeading(Number(e.target.value))}
            />
          </label>
        )}

        <div className="vr-dock-sub">
          <button type="button" className="vr-sub-btn primary-ar" onClick={speakAhead}>
            <Volume2 size={18} />
            播报眼前方向有什么
          </button>
          <span className="ar-count-note">
            <Camera size={15} /> 当前方向可见 {inView.length} 处真实路标/地标
          </span>
        </div>
      </div>
    </div>
  );
}
