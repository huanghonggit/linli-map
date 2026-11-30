import React, { useEffect, useRef, useState } from "react";
import {
  X,
  ArrowUp,
  RotateCcw,
  RotateCw,
  Volume2,
  Eye,
  Sun,
  Glasses,
  Play,
  Pause,
  Compass,
  WifiOff,
  Camera,
  Download,
  LoaderCircle,
  MapPin,
  Satellite,
  Building2,
} from "lucide-react";
import { createImmersiveWorld } from "./streetWorld.js";
import { direction, distanceText } from "../geo.js";
import { enableAudio, speak } from "../services.js";
import { isPackDownloaded } from "../offline/packManager.js";

const LIGHTING_ORDER = [
  ["day", "晴日"],
  ["golden", "暖阳"],
  ["clear", "柔和"],
];

export default function VrWalkthrough({
  pack,
  initialGeo,
  route,
  voice,
  onClose,
  onOpenAr,
  onOpenDownloads,
  notify,
}) {
  const stageRef = useRef(null);
  const worldRef = useRef(null);
  const lastSpokenSign = useRef("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [hud, setHud] = useState(null);
  const [elevated, setElevated] = useState(false);
  const [stereo, setStereo] = useState(false);
  const [gyroOn, setGyroOn] = useState(false);
  const [lighting, setLighting] = useState("day");
  const [sceneStyle, setSceneStyle] = useState("satellite");
  const [showBuildings, setShowBuildings] = useState(true);
  const [speedMult, setSpeedMult] = useState(1);
  const [walkingForward, setWalkingForward] = useState(false);
  const offlineReady = isPackDownloaded(pack.id);

  useEffect(() => {
    const ctl = new AbortController();
    setLoading(true);
    setError("");
    createImmersiveWorld({
      container: stageRef.current,
      packId: pack.id,
      initialGeo,
      routeCoords: route?.coords || null,
      lighting: "day",
      sceneStyle: "satellite",
      signal: ctl.signal,
      onHudUpdate: (snap) => setHud(snap),
    })
      .then((world) => {
        if (ctl.signal.aborted) {
          world.dispose();
          return;
        }
        worldRef.current = world;
        setLoading(false);
        const onResize = () => world.resize();
        window.addEventListener("resize", onResize);
        ctl.signal.addEventListener(
          "abort",
          () => window.removeEventListener("resize", onResize),
          { once: true },
        );
      })
      .catch((err) => {
        if (!ctl.signal.aborted) {
          setError(err?.message || "无法载入 10 公里实景空间");
          setLoading(false);
        }
      });

    return () => {
      ctl.abort();
      worldRef.current?.dispose();
      worldRef.current = null;
    };
  }, [pack.id]);

  // Auto voice announcement at major intersections when walking or auto-touring
  useEffect(() => {
    if (!voice || !hud?.nearestSign) return;
    const sg = hud.nearestSign;
    if (sg.distance <= 32) {
      const key = `${sg.r1}-${sg.r2}`;
      if (lastSpokenSign.current !== key) {
        lastSpokenSign.current = key;
        speak(`前方到达${sg.r1}与${sg.r2}路口`);
      }
    }
  }, [hud?.nearestSign?.r1, hud?.nearestSign?.r2, hud?.nearestSign?.distance, voice]);

  // Keyboard navigation (WASD / Arrow keys / Escape)
  useEffect(() => {
    function onKeyDown(e) {
      const w = worldRef.current;
      if (!w) return;
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowUp" || e.key === "w" || e.key === "W") w.setMove(1);
      else if (e.key === "ArrowDown" || e.key === "s" || e.key === "S") w.setMove(-0.7);
      else if (e.key === "ArrowLeft" || e.key === "a" || e.key === "A") w.setTurn(-1.35);
      else if (e.key === "ArrowRight" || e.key === "d" || e.key === "D") w.setTurn(1.35);
    }
    function onKeyUp(e) {
      const w = worldRef.current;
      if (!w) return;
      if (["ArrowUp", "ArrowDown", "w", "W", "s", "S"].includes(e.key)) w.setMove(0);
      if (["ArrowLeft", "ArrowRight", "a", "A", "d", "D"].includes(e.key)) w.setTurn(0);
    }
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [onClose]);

  // Optional smartphone VR gyroscope head-tracking
  useEffect(() => {
    if (!gyroOn) return;
    function onOrient(e) {
      const heading =
        typeof e.webkitCompassHeading === "number"
          ? e.webkitCompassHeading
          : typeof e.alpha === "number"
            ? (360 - e.alpha) % 360
            : null;
      if (heading === null) return;
      const pitch =
        typeof e.beta === "number" ? ((e.beta - 82) * Math.PI) / 180 : null;
      worldRef.current?.setAbsoluteHeading(heading, pitch);
    }
    window.addEventListener("deviceorientationabsolute", onOrient, true);
    window.addEventListener("deviceorientation", onOrient, true);
    return () => {
      window.removeEventListener("deviceorientationabsolute", onOrient, true);
      window.removeEventListener("deviceorientation", onOrient, true);
    };
  }, [gyroOn]);

  async function toggleGyro() {
    if (gyroOn) {
      setGyroOn(false);
      notify?.("已关闭手机体感环看");
      return;
    }
    try {
      if (
        typeof DeviceOrientationEvent !== "undefined" &&
        typeof DeviceOrientationEvent.requestPermission === "function"
      ) {
        const perm = await DeviceOrientationEvent.requestPermission();
        if (perm !== "granted") {
          notify?.("未获得陀螺仪权限，请继续用手指拖动环看");
          return;
        }
      }
      setGyroOn(true);
      notify?.("已开启 VR 体感环看，转动手机即可环顾街景");
    } catch {
      notify?.("此设备不支持体感环看，请直接拖动屏幕或点按钮转向");
    }
  }

  // Pointer drag 360 look-around
  const dragRef = useRef(null);
  function onPointerDown(e) {
    dragRef.current = { x: e.clientX, y: e.clientY };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  }
  function onPointerMove(e) {
    if (!dragRef.current) return;
    const dx = e.clientX - dragRef.current.x;
    const dy = e.clientY - dragRef.current.y;
    dragRef.current = { x: e.clientX, y: e.clientY };
    worldRef.current?.lookDelta(dx, dy);
  }
  function onPointerUp() {
    dragRef.current = null;
  }

  function speakSurroundings() {
    enableAudio();
    const snap = worldRef.current?.getSnapshot() || hud;
    if (!snap) return;
    const parts = [];
    if (snap.currentRoad) parts.push(`您现在位于${snap.currentRoad}附近`);
    parts.push(`面朝${direction(snap.headingDeg)}方向`);
    if (snap.nearestSign) {
      parts.push(
        `附近 ${snap.nearestSign.distance} 米是${snap.nearestSign.r1}与${snap.nearestSign.r2}路口`,
      );
    }
    if (snap.visiblePois?.length) {
      const top = snap.visiblePois
        .slice(0, 2)
        .map((p) => `${p.name}，距离约 ${distanceText(p.distance)}`)
        .join("；");
      parts.push(`前方可见：${top}`);
    }
    const text = parts.join("。") + "。";
    speak(text);
    notify?.(text);
  }

  function cycleLighting() {
    const idx = LIGHTING_ORDER.findIndex(([k]) => k === lighting);
    const [nextKey, label] = LIGHTING_ORDER[(idx + 1) % LIGHTING_ORDER.length];
    worldRef.current?.setLighting(nextKey);
    setLighting(nextKey);
    notify?.(`VR 实景光影已切至${label}`);
  }

  function toggleWalk() {
    const next = !walkingForward;
    setWalkingForward(next);
    worldRef.current?.setMove(next ? 1 : 0);
  }

  return (
    <div
      className="vr-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`${pack.name} 第一人称 VR 实景认路`}
    >
      <div
        ref={stageRef}
        className="vr-canvas-stage"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      />

      {/* Floating 3D real-world POI & street signs projected over the VR view */}
      {!stereo && hud?.visiblePois && (
        <div className="vr-poi-layer" aria-hidden="false">
          {hud.visiblePois.map((poi, idx) => (
            <button
              key={`${poi.name}-${idx}`}
              type="button"
              className={`vr-sign-chip ${poi.type}`}
              style={{ left: `${poi.screenX}px`, top: `${poi.screenY}px` }}
              onClick={() => {
                enableAudio();
                speak(`${poi.name}，${poi.label}，距离您约 ${distanceText(poi.distance)}`);
                notify?.(`${poi.name} · 约 ${distanceText(poi.distance)}`);
              }}
            >
              <MapPin size={14} />
              <strong>{poi.name}</strong>
              <span>{distanceText(poi.distance)}</span>
            </button>
          ))}
        </div>
      )}

      {stereo && <div className="vr-stereo-divider" aria-hidden="true" />}

      {/* Top HUD Bar */}
      <header className="vr-topbar">
        <div className="vr-status-pill">
          <Compass size={18} />
          <div>
            <strong>
              {hud?.currentRoad || pack.city} · 面朝
              {direction(hud?.headingDeg || 0)}
            </strong>
            <small>
              {hud?.nearestSign
                ? `前方路口：${hud.nearestSign.r1} × ${hud.nearestSign.r2}（${hud.nearestSign.distance}米）`
                : `${sceneStyle === "satellite" ? (hud?.liveSatelliteReady ? "超清卫星实景 · 0.26m" : "离线卫星实景") : "街景三维建模"} · ${offlineReady ? "已离线就绪" : "在线流式"}`}
            </small>
          </div>
        </div>
        <div className="vr-top-actions">
          {!offlineReady && onOpenDownloads && (
            <button
              type="button"
              className="vr-pill-btn accent"
              onClick={onOpenDownloads}
            >
              <Download size={16} />
              <span>存离线</span>
            </button>
          )}
          {offlineReady && (
            <span className="vr-offline-badge">
              <WifiOff size={14} /> 离线
            </span>
          )}
          {onOpenAr && (
            <button
              type="button"
              className="vr-pill-btn"
              onClick={() => {
                const pos = hud?.geo || initialGeo;
                onOpenAr(pos);
              }}
            >
              <Camera size={16} />
              <span>切 AR</span>
            </button>
          )}
          <button
            type="button"
            className="vr-pill-btn close"
            aria-label="退出 VR 实景"
            onClick={onClose}
          >
            <X size={20} />
            <span>退出</span>
          </button>
        </div>
      </header>

      {/* Side quick toggles */}
      <div className="vr-side-tools">
        <button
          type="button"
          className={sceneStyle === "satellite" ? "active" : ""}
          title="切换卫星实景底图 / 三维街道建模"
          onClick={() => {
            const next = sceneStyle === "satellite" ? "model" : "satellite";
            const applied = worldRef.current?.setSceneStyle?.(next) || next;
            setSceneStyle(applied);
            notify?.(
              applied === "satellite"
                ? "已切回卫星实景 VR 模式"
                : "已切换为街道建模 VR 模式",
            );
          }}
        >
          <Satellite size={18} />
          <span>{sceneStyle === "satellite" ? "卫星实景" : "街道建模"}</span>
        </button>
        <button
          type="button"
          className={showBuildings ? "active" : ""}
          title="显示或隐藏三维楼体（隐藏后为纯航拍卫星实景）"
          onClick={() => {
            const next = worldRef.current?.toggleBuildings?.() ?? !showBuildings;
            setShowBuildings(next);
            notify?.(next ? "已显示三维建筑楼体" : "已切换为纯航拍卫星实景");
          }}
        >
          <Building2 size={18} />
          <span>{showBuildings ? "楼体开" : "纯航拍"}</span>
        </button>
        <button
          type="button"
          className={elevated ? "active" : ""}
          onClick={() => setElevated(worldRef.current?.toggleElevated() ?? false)}
        >
          <Eye size={18} />
          <span>{elevated ? "回地面" : "高处看"}</span>
        </button>
        <button type="button" onClick={cycleLighting}>
          <Sun size={18} />
          <span>
            {LIGHTING_ORDER.find(([k]) => k === lighting)?.[1] || "晴日"}
          </span>
        </button>
        <button
          type="button"
          className={gyroOn ? "active" : ""}
          onClick={toggleGyro}
        >
          <Compass size={18} />
          <span>{gyroOn ? "体感开" : "体感看"}</span>
        </button>
        <button
          type="button"
          className={stereo ? "active" : ""}
          onClick={() => setStereo(worldRef.current?.toggleStereo() ?? false)}
        >
          <Glasses size={18} />
          <span>VR分屏</span>
        </button>
      </div>

      {/* Senior-friendly large walking control dock */}
      <div className="vr-controls-dock">
        <div className="vr-dock-row">
          <button
            type="button"
            className="vr-nav-btn"
            aria-label="向左转看"
            onClick={() => worldRef.current?.turnBy(-35)}
          >
            <RotateCcw size={22} />
            <span>左转看</span>
          </button>
          <button
            type="button"
            className={"vr-nav-btn primary-walk" + (walkingForward ? " active" : "")}
            onPointerDown={() => {
              setWalkingForward(true);
              worldRef.current?.setMove(1);
            }}
            onPointerUp={() => {
              setWalkingForward(false);
              worldRef.current?.setMove(0);
            }}
            onPointerLeave={() => {
              if (walkingForward) {
                setWalkingForward(false);
                worldRef.current?.setMove(0);
              }
            }}
            onClick={toggleWalk}
          >
            <ArrowUp size={24} />
            <span>{walkingForward ? "正在走（点停）" : "按住/点往前走"}</span>
          </button>
          <button
            type="button"
            className="vr-nav-btn"
            aria-label="向右转看"
            onClick={() => worldRef.current?.turnBy(35)}
          >
            <RotateCw size={22} />
            <span>右转看</span>
          </button>
        </div>

        <div className="vr-dock-sub">
          <button type="button" className="vr-sub-btn" onClick={speakSurroundings}>
            <Volume2 size={18} />
            播报周围地标
          </button>
          {Array.isArray(route?.coords) && route.coords.length >= 2 && (
            <button
              type="button"
              className={"vr-sub-btn route-sim" + (hud?.autoWalk ? " active" : "")}
              onClick={() => {
                const running = worldRef.current?.toggleAutoWalk();
                if (running) {
                  enableAudio();
                  speak("开始沿规划路线模拟走一遍，请留意路口路牌。");
                }
              }}
            >
              {hud?.autoWalk ? <Pause size={17} /> : <Play size={17} />}
              {hud?.autoWalk
                ? `暂停模拟 (${hud.routePercent}%)`
                : "沿路线模拟走一遍"}
            </button>
          )}
          <button
            type="button"
            className="vr-sub-btn"
            onClick={() => {
              const next = speedMult === 1 ? 2 : speedMult === 2 ? 0.6 : 1;
              setSpeedMult(next);
              worldRef.current?.setSpeed(next);
            }}
          >
            步速：{speedMult === 0.6 ? "慢步" : speedMult === 2 ? "快走" : "正常"}
          </button>
        </div>
      </div>

      {loading && (
        <div className="vr-loading-mask" role="status">
          <LoaderCircle size={32} className="spin" />
          <strong>正在进入 {pack.name} 真实街道…</strong>
          <small>支持手指拖动 360° 环看、按按钮漫游与语音报路口</small>
        </div>
      )}

      {error && (
        <div className="vr-loading-mask" role="alert">
          <strong>实景空间暂时无法加载</strong>
          <p>{error}</p>
          <button type="button" className="primary" onClick={onClose}>
            返回地图
          </button>
        </div>
      )}
    </div>
  );
}
