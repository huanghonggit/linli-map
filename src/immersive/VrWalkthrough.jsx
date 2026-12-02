import React, { useEffect, useRef, useState } from "react";
import {
  X,
  ArrowUp,
  ArrowLeft,
  ArrowRight,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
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
  Building,
  Bus,
  TrainFront,
  DoorOpen,
  Hospital,
  Pill,
  ShoppingBasket,
  GraduationCap,
  Landmark,
  Trees,
  Utensils,
  Pencil,
  Navigation,
  Star,
  Plane,
  Search,
  Store,
  House,
  CornerUpLeft,
  CornerUpRight,
  Check,
  LocateFixed,
  SlidersHorizontal,
  Map as MapIcon,
  Gauge,
  Mic,
  MicOff,
  Route,
} from "lucide-react";
import { createImmersiveWorld } from "./streetWorld.js";
import { buildSeniorVoicePrompt } from "./vrSeniorNav.js";
import VrMinimap from "./VrMinimap.jsx";
import {
  LABEL_FILTERS,
  applyCustomLabel,
  formatAnnotationSpeech,
  isShopPoi,
  loadCustomBuildingLabels,
  saveCustomBuildingLabel,
  searchAnnotations,
} from "./annotationUtils.js";
import { direction, distanceText, meters } from "../geo.js";
import { enableAudio, fromGPS, gpsProblem, quiet, speak } from "../services.js";
import { isPackDownloaded } from "../offline/packManager.js";
import { streetFile } from "../recognition/streetMedia.js";

function PoiTypeIcon({ type, size = 14 }) {
  if (type === "bus" || type === "transit") return <Bus size={size} />;
  if (type === "metro") return <TrainFront size={size} />;
  if (type === "building") return <Building2 size={size} />;
  if (type === "compound") return <Building size={size} />;
  if (type === "gate") return <DoorOpen size={size} />;
  if (type === "civic") return <Star size={size} />;
  if (type === "hospital") return <Hospital size={size} />;
  if (type === "pharmacy") return <Pill size={size} />;
  if (type === "market") return <ShoppingBasket size={size} />;
  if (type === "shop") return <Store size={size} />;
  if (type === "home") return <House size={size} />;
  if (type === "school") return <GraduationCap size={size} />;
  if (type === "bank" || type === "landmark") return <Landmark size={size} />;
  if (type === "park") return <Trees size={size} />;
  if (type === "food") return <Utensils size={size} />;
  return <MapPin size={size} />;
}

function TurnGlyph({ action }) {
  if (action === "left") return <CornerUpLeft size={26} strokeWidth={2.5} />;
  if (action === "right") return <CornerUpRight size={26} strokeWidth={2.5} />;
  if (action === "uturn" || action === "reorient") return <RotateCcw size={25} strokeWidth={2.4} />;
  if (action === "arrive") return <Check size={26} strokeWidth={2.6} />;
  return <ArrowUp size={26} strokeWidth={2.6} />;
}

function BuildingFootprintSvg({ footprint }) {
  if (!Array.isArray(footprint) || footprint.length < 3) return null;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const [x, z] of footprint) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const span = Math.max(maxX - minX, maxZ - minZ, 6);
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const pad = 7;
  const box = 54;
  const scale = (box - pad * 2) / span;
  const pts = footprint
    .map(([x, z]) => `${(box * 0.5 + (x - cx) * scale).toFixed(1)},${(box * 0.5 + (z - cz) * scale).toFixed(1)}`)
    .join(" ");
  return (
    <svg
      className="vr-blueprint-svg"
      viewBox={`0 0 ${box} ${box}`}
      width={box}
      height={box}
      aria-label="2D建筑平面轮廓图"
    >
      <rect x="0.75" y="0.75" width={box - 1.5} height={box - 1.5} rx="7" fill="#f3f6f2" stroke="#c3d3c6" strokeWidth="1.2" />
      <line x1={box * 0.5} y1="3" x2={box * 0.5} y2={box - 3} stroke="#dfe8e1" strokeWidth="0.8" strokeDasharray="2 2" />
      <line x1="3" y1={box * 0.5} x2={box - 3} y2={box * 0.5} stroke="#dfe8e1" strokeWidth="0.8" strokeDasharray="2 2" />
      <polygon points={pts} fill="#ead6ac" stroke="#285840" strokeWidth="1.6" strokeLinejoin="round" />
      <text x={box - 6} y="10" fontSize="7.5" fontWeight="700" fill="#3a5f4b" textAnchor="middle">N</text>
    </svg>
  );
}

const LIGHTING_ORDER = [
  ["day", "晴日"],
  ["golden", "暖阳"],
  ["dusk", "傍晚"],
  ["clear", "柔和"],
];

export default function VrWalkthrough({
  pack,
  initialGeo,
  route,
  target = null,
  autoNavigateTarget = null,
  homePlace = null,
  savedPlaces = [],
  photoPlaces = [],
  extraPois = [],
  voice,
  onClose,
  onOpenAr,
  onOpenDownloads,
  notify,
}) {
  const stageRef = useRef(null);
  const worldRef = useRef(null);
  const lastSpokenSign = useRef("");
  const lastSpokenTurnKey = useRef("");
  const lastStraightBucketRef = useRef(-1);
  const lastWrongWaySpokenAtRef = useRef(0);
  const navStartedAtRef = useRef(0);
  const arrivedSpoken = useRef(false);
  const walkPressAtRef = useRef(0);
  const wasWalkingOnDownRef = useRef(false);
  const walkDownActiveRef = useRef(false);
  const gpsWatchRef = useRef(null);
  const speechRecRef = useRef(null);
  const overlayStateRef = useRef({ photoPreview: false, warpOpen: false, activePoi: false, toolsOpen: false });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [hud, setHud] = useState(null);
  const [elevated, setElevated] = useState(false);
  const [cruising, setCruising] = useState(false);
  const [routeOverview, setRouteOverview] = useState(false);
  const [stereo, setStereo] = useState(false);
  const [warpOpen, setWarpOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [mobileMinimapOn, setMobileMinimapOn] = useState(false);
  const [warpTab, setWarpTab] = useState("shops");
  const [warpQuery, setWarpQuery] = useState("");
  const [gyroOn, setGyroOn] = useState(false);
  const [vrVoiceOn, setVrVoiceOn] = useState(voice !== false);
  const [gpsFollow, setGpsFollow] = useState(false);
  const [gpsStatus, setGpsStatus] = useState({ accuracy: null, inBounds: true });
  const [listeningVoice, setListeningVoice] = useState(false);
  const [lighting, setLighting] = useState("day");
  const [sceneStyle, setSceneStyle] = useState("hd");
  const [showBuildings, setShowBuildings] = useState(true);
  const [labelFilter, setLabelFilter] = useState("all");
  const [customLabels, setCustomLabels] = useState(() => loadCustomBuildingLabels());
  const [activePoi, setActivePoi] = useState(null);
  const [editingLabel, setEditingLabel] = useState("");
  const [showEditInput, setShowEditInput] = useState(false);
  const [photoPreview, setPhotoPreview] = useState(null);
  const [speedMult, setSpeedMult] = useState(1);
  const [walkingForward, setWalkingForward] = useState(false);
  const offlineReady = isPackDownloaded(pack.id);
  const speechSupported =
    typeof window !== "undefined" &&
    Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  const hideUi =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("hideui") === "1";

  useEffect(() => {
    setVrVoiceOn(voice !== false);
  }, [voice]);

  useEffect(() => {
    const ctl = new AbortController();
    setLoading(true);
    setError("");
    lastSpokenTurnKey.current = "";
    arrivedSpoken.current = false;
    createImmersiveWorld({
      container: stageRef.current,
      packId: pack.id,
      initialGeo,
      routeCoords: route?.coords || null,
      routeSteps: route?.steps || [],
      routeTargetName: target?.name || route?.targetName || "",
      photoPlaces,
      extraPois,
      lighting: "day",
      sceneStyle: "hd",
      hide3DSigns: hideUi,
      signal: ctl.signal,
      onHudUpdate: (snap) => setHud(snap),
    })
      .then((world) => {
        if (ctl.signal.aborted) {
          world.dispose();
          return;
        }
        worldRef.current = world;
        if (typeof window !== "undefined") {
          const sp = new URLSearchParams(window.location.search);
          const vrx = Number(sp.get("vrx"));
          const vrz = Number(sp.get("vrz"));
          const vryaw = sp.get("vryaw") !== null ? Number(sp.get("vryaw")) : undefined;
          const vrpitch = sp.get("vrpitch") !== null ? Number(sp.get("vrpitch")) : undefined;
          const vrmode = sp.get("vrmode") || undefined;
          const vrlight = sp.get("vrlight") || undefined;
          if (vrlight) {
            const appliedL = world.setLighting?.(vrlight);
            if (appliedL) setLighting(appliedL);
          }
          if (
            (sp.get("vrx") !== null && Number.isFinite(vrx) && Number.isFinite(vrz)) ||
            Number.isFinite(vryaw) ||
            Number.isFinite(vrpitch) ||
            vrmode
          ) {
            world.setViewPose?.({
              x: sp.get("vrx") !== null ? vrx : undefined,
              z: sp.get("vrz") !== null ? vrz : undefined,
              yaw: vryaw,
              pitch: vrpitch,
              viewMode: vrmode,
            });
            if (vrmode === "cruise") setCruising(true);
            if (vrmode === "elevated") setElevated(true);
          }
        }
        if (autoNavigateTarget && (!route?.coords || route.coords.length < 2)) {
          world.navigateTo?.(autoNavigateTarget, { autoAlign: true });
        }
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

  overlayStateRef.current = {
    photoPreview: Boolean(photoPreview),
    warpOpen: Boolean(warpOpen),
    activePoi: Boolean(activePoi),
    toolsOpen: Boolean(toolsOpen),
  };

  // Live-sync async updates to photoPlaces (e.g. ruihe-index.json), extraPois & custom building labels!
  useEffect(() => {
    if (loading || !worldRef.current) return;
    worldRef.current.updateSupplementalPois?.({
      extraPois,
      photoPlaces,
      customLabels,
    });
  }, [loading, extraPois, photoPlaces, customLabels]);

  // Live-sync external route updates if RoutePanel route resolves after mount
  const mountedRouteRef = useRef(route);
  useEffect(() => {
    if (loading || !worldRef.current || mountedRouteRef.current === route) return;
    mountedRouteRef.current = route;
    if (route?.coords?.length >= 2) {
      worldRef.current.setRoute?.(route, target?.name || route?.targetName || "目的地");
    }
  }, [loading, route, target?.name]);

  // Auto voice announcement at major intersections + active route turns, straight-segment milestones & arrival for seniors
  useEffect(() => {
    if (!vrVoiceOn) return;
    const g = hud?.navGuidance;
    if (g) {
      if (g.arrived && !arrivedSpoken.current) {
        arrivedSpoken.current = true;
        speak(buildSeniorVoicePrompt(g));
        return;
      }
      if (!g.arrived && g.wrongWay) {
        const nowMs = Date.now();
        if (nowMs - lastWrongWaySpokenAtRef.current > 14000 && nowMs - navStartedAtRef.current > 3500) {
          lastWrongWaySpokenAtRef.current = nowMs;
          speak(buildSeniorVoicePrompt(g));
        }
        return;
      }
      if (
        !g.arrived &&
        !g.wrongWay &&
        (g.turnAction === "left" || g.turnAction === "right" || g.turnAction === "uturn") &&
        g.nextTurnDist <= 42
      ) {
        const tKey = `${g.targetName}:${g.turnAction}:${Math.round(g.remainingM / 35)}`;
        if (lastSpokenTurnKey.current !== tKey) {
          lastSpokenTurnKey.current = tKey;
          speak(buildSeniorVoicePrompt(g));
        }
        return;
      }
      if (
        !g.arrived &&
        !g.wrongWay &&
        g.turnAction === "straight" &&
        g.nextTurnDist > 55 &&
        g.remainingM > 45 &&
        Date.now() - navStartedAtRef.current > 6500
      ) {
        const bucket = Math.floor(g.remainingM / 90);
        if (lastStraightBucketRef.current === -1) {
          lastStraightBucketRef.current = bucket;
        } else if (lastStraightBucketRef.current !== bucket) {
          lastStraightBucketRef.current = bucket;
          speak(buildSeniorVoicePrompt(g));
        }
      }
      return;
    }
    if (!hud?.nearestSign) return;
    const sg = hud.nearestSign;
    if (sg.distance <= 32) {
      const key = `${sg.r1}-${sg.r2}`;
      if (lastSpokenSign.current !== key) {
        lastSpokenSign.current = key;
        speak(`前方到达${sg.r1}与${sg.r2}路口`);
      }
    }
  }, [
    hud?.navGuidance?.arrived,
    hud?.navGuidance?.wrongWay,
    hud?.navGuidance?.turnAction,
    hud?.navGuidance?.nextTurnDist,
    hud?.navGuidance?.remainingM,
    hud?.navGuidance?.targetName,
    hud?.nearestSign?.r1,
    hud?.nearestSign?.r2,
    hud?.nearestSign?.distance,
    vrVoiceOn,
  ]);

  // Live GPS real-world follow (watchPosition + automatic off-route re-planning)
  useEffect(() => {
    if (!gpsFollow) {
      if (gpsWatchRef.current !== null && typeof navigator !== "undefined") {
        navigator.geolocation?.clearWatch(gpsWatchRef.current);
        gpsWatchRef.current = null;
      }
      return;
    }
    if (
      typeof navigator === "undefined" ||
      !navigator.geolocation ||
      (typeof window !== "undefined" && !window.isSecureContext)
    ) {
      setGpsFollow(false);
      const msg = "当前设备或浏览器暂不支持实时定位，请继续按按钮或点地漫游。";
      notify?.(msg);
      if (vrVoiceOn) {
        enableAudio();
        speak(msg);
      }
      return;
    }
    gpsWatchRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        const fix = fromGPS(pos);
        if (!Number.isFinite(fix.lat) || !Number.isFinite(fix.lon)) return;
        const res = worldRef.current?.syncLiveLocation?.(
          fix,
          Number.isFinite(fix.heading) && fix.heading >= 0 ? fix.heading : null,
        );
        setGpsStatus({
          accuracy: Number.isFinite(fix.accuracy) ? Math.round(fix.accuracy) : null,
          inBounds: res?.inBounds !== false,
        });
        if (res?.offRouteRerouted) {
          const msg = "您已偏离原路线，已重新规划绿色箭头路线。";
          notify?.(msg);
          if (vrVoiceOn) {
            enableAudio();
            speak(msg);
          }
        }
      },
      (err) => {
        const msg = gpsProblem(err);
        if (err?.code === 1) {
          setGpsFollow(false);
          notify?.(msg);
          if (vrVoiceOn) {
            enableAudio();
            speak(msg);
          }
        } else {
          notify?.(msg);
        }
      },
      { enableHighAccuracy: true, maximumAge: 2500, timeout: 12000 },
    );
    return () => {
      if (gpsWatchRef.current !== null && typeof navigator !== "undefined") {
        navigator.geolocation?.clearWatch(gpsWatchRef.current);
        gpsWatchRef.current = null;
      }
    };
  }, [gpsFollow, vrVoiceOn]);

  useEffect(() => () => {
    try {
      speechRecRef.current?.stop?.();
    } catch {
      /* ignore */
    }
  }, []);

  function resolveHomeTarget() {
    const validHome =
      homePlace &&
      Number.isFinite(homePlace.lat) &&
      Number.isFinite(homePlace.lon) &&
      meters(pack, homePlace) <= (hud?.playRadius || 5000)
        ? { ...homePlace, type: "home", label: "我的家" }
        : null;
    if (validHome) return validHome;
    if (hud?.quickDestinations?.home) return hud.quickDestinations.home;
    if (hud?.hasBlender5km) {
      return {
        id: "cur:gate-ruihe-e",
        name: "瑞和苑·东门",
        type: "gate",
        label: "5公里实景中心",
        sub: "周东南路出入口 · 近居委会/42号楼",
        lat: 31.0879,
        lon: 121.587729,
      };
    }
    return null;
  }

  function toggleGpsFollow() {
    enableAudio();
    setGpsFollow((prev) => {
      const next = !prev;
      if (next) {
        setWalkingForward(false);
        worldRef.current?.setMove?.(0);
        notify?.("正在开启实走实时定位跟随…");
        if (vrVoiceOn) speak("已开启实时定位跟随，手机位置将同步到实景街道。");
      } else {
        setGpsStatus({ accuracy: null, inBounds: true });
        notify?.("已关闭实时定位跟随");
      }
      return next;
    });
  }

  function handleAlignToRoute() {
    worldRef.current?.alignToRoute?.();
    setElevated(false);
    setRouteOverview(false);
    enableAudio();
    if (vrVoiceOn) speak("已为您对准脚下绿色导航箭头方向");
  }

  function startVoiceDestinationSearch() {
    const SpeechRec =
      typeof window !== "undefined" &&
      (window.SpeechRecognition || window.webkitSpeechRecognition);
    if (!SpeechRec) {
      notify?.("当前浏览器暂不支持语音输入，请直接打字搜索");
      return;
    }
    if (listeningVoice) {
      try {
        speechRecRef.current?.stop?.();
      } catch {
        /* ignore */
      }
      setListeningVoice(false);
      return;
    }
    try {
      const rec = new SpeechRec();
      rec.lang = "zh-CN";
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      speechRecRef.current = rec;
      setListeningVoice(true);
      rec.onresult = (evt) => {
        const text = (evt?.results?.[0]?.[0]?.transcript || "").trim().replace(/[。，！？、]/g, "");
        setListeningVoice(false);
        if (!text) return;
        if (/回家|回东门|带我回家|回小区/.test(text)) {
          const ht = resolveHomeTarget();
          if (ht) {
            startVrNavigationTo(ht);
            return;
          }
        }
        setWarpQuery(text);
        notify?.(`已识别“${text}”，请选择下方匹配地点`);
      };
      rec.onerror = () => {
        setListeningVoice(false);
        notify?.("没听清，请再说一次或直接输入店名/楼号");
      };
      rec.onend = () => setListeningVoice(false);
      rec.start();
    } catch {
      setListeningVoice(false);
      notify?.("暂时无法启动麦克风语音搜索");
    }
  }

  function startVrNavigationTo(rawTarget, { startWalk = false } = {}) {
    if (!rawTarget || !worldRef.current) return;
    enableAudio();
    const cur = applyCustomLabel(pack.id, rawTarget, customLabels);
    const planned = worldRef.current.navigateTo?.(cur, {
      autoAlign: true,
      startAutoWalk: startWalk,
    });
    lastSpokenTurnKey.current = "";
    lastStraightBucketRef.current = -1;
    lastWrongWaySpokenAtRef.current = 0;
    navStartedAtRef.current = Date.now();
    arrivedSpoken.current = false;
    setElevated(false);
    setRouteOverview(false);
    setActivePoi(null);
    setShowEditInput(false);
    setWarpOpen(false);
    setToolsOpen(false);
    setWarpQuery("");
    if (planned) {
      const mins = Math.max(1, Math.ceil(planned.distance / 60));
      const msg = `已标出前往${cur.name}的地面绿色导航箭头，距离约${distanceText(planned.distance)}，慢步约${mins}分钟，请顺着箭头走。`;
      if (vrVoiceOn) speak(msg);
      notify?.(`实景箭头带路：前往「${cur.name}」（约 ${distanceText(planned.distance)}）`);
    }
  }

  // Keyboard navigation (WASD / Arrow keys / Escape)
  useEffect(() => {
    function onKeyDown(e) {
      const w = worldRef.current;
      if (!w) return;
      if (e.key === "Escape") {
        if (overlayStateRef.current.photoPreview) setPhotoPreview(null);
        else if (overlayStateRef.current.toolsOpen) setToolsOpen(false);
        else if (overlayStateRef.current.warpOpen) setWarpOpen(false);
        else if (overlayStateRef.current.activePoi) {
          setActivePoi(null);
          setShowEditInput(false);
        } else {
          onClose();
        }
      }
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

  // Pointer drag 360 look-around + single-click on ground to smoothly walk/glide there (game-space control!)
  const dragRef = useRef(null);
  function onPointerDown(e) {
    dragRef.current = { x: e.clientX, y: e.clientY, dist: 0 };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  }
  function onPointerMove(e) {
    if (!dragRef.current) return;
    const dx = e.clientX - dragRef.current.x;
    const dy = e.clientY - dragRef.current.y;
    dragRef.current.x = e.clientX;
    dragRef.current.y = e.clientY;
    dragRef.current.dist += Math.hypot(dx, dy);
    worldRef.current?.lookDelta(dx, dy);
  }
  function onPointerUp(e) {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d || d.dist >= 7 || stereo || loading || !stageRef.current) return;
    const rect = stageRef.current.getBoundingClientRect();
    const ndcX = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
    const ndcY = 1 - ((e.clientY - rect.top) / Math.max(1, rect.height)) * 2;
    const hit = worldRef.current?.walkToScreenPoint?.(ndcX, ndcY);
    if (hit) {
      setWalkingForward(false);
      notify?.(`正在走向前方约 ${hit.distance} 米处`);
    }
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
        .slice(0, 3)
        .map((raw) => {
          const p = applyCustomLabel(pack.id, raw, customLabels);
          const extra = p.type === "bus" && p.sub ? `，停靠${p.sub.split("/")[0].trim()}` : "";
          return `${p.name}${extra}，约 ${distanceText(p.distance)}`;
        })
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
      className={
        "vr-overlay" +
        (hud?.navGuidance ? " has-nav-banner" : "") +
        (activePoi || warpOpen || toolsOpen ? " has-active-sheet" : "") +
        (mobileMinimapOn ? " mobile-minimap-on" : "") +
        (hideUi ? " vr-clean-stage" : "")
      }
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

      {/* Floating Amap-3D-style spatial markers anchored directly onto real building roofs & bus stops */}
      {!stereo && hud?.visiblePois && (
        <div className="vr-poi-layer" aria-hidden="false">
          {hud.visiblePois.map((rawPoi, idx) => {
            const poi = applyCustomLabel(pack.id, rawPoi, customLabels);
            const showSub =
              poi.sub &&
              (poi.tier === "near" || poi.type === "bus" || poi.type === "metro" || isShopPoi(poi.type)) &&
              !poi.sub.includes("点此标楼号");
            return (
              <button
                key={poi.id || `${poi.name}-${idx}`}
                type="button"
                className={`vr-sign-chip ${poi.type} tier-${poi.tier || "mid"}${poi.customLabeled ? " custom-labeled" : ""}${activePoi?.id && activePoi.id === poi.id ? " selected" : ""}`}
                style={{ left: `${poi.screenX}px`, top: `${poi.screenY}px` }}
                onClick={() => {
                  enableAudio();
                  const speech = formatAnnotationSpeech(poi, distanceText(poi.distance));
                  speak(speech);
                  setActivePoi(poi);
                  setShowEditInput(false);
                  setEditingLabel(poi.name);
                  notify?.(`${poi.name} · 约 ${distanceText(poi.distance)}`);
                }}
              >
                <span className="vr-chip-main">
                  <i className="vr-chip-ico">
                    <PoiTypeIcon type={poi.type} size={13} />
                  </i>
                  <strong>{poi.name}</strong>
                  <em className="vr-chip-dist">{distanceText(poi.distance)}</em>
                </span>
                {showSub && <small className="vr-chip-sub">{poi.sub}</small>}
                <i className="vr-pin-stem" aria-hidden="true" />
              </button>
            );
          })}
        </div>
      )}

      {stereo && <div className="vr-stereo-divider" aria-hidden="true" />}

      {/* Top HUD Bar */}
      <header className="vr-topbar">
        <div className="vr-hud-stack">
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
                  : hud?.nearestBus
                    ? `最近公交：${hud.nearestBus.name}（${hud.nearestBus.distance}米${hud.nearestBus.sub ? ` · ${hud.nearestBus.sub.split(" / ").slice(0, 2).join("/")}` : ""}）`
                    : `${sceneStyle === "hd" ? "5公里卫星实景游戏空间 · 点地可走" : hud?.liveSatelliteReady ? "超清卫星底图 · 0.26m" : "离线卫星底图"} · ${offlineReady ? "已离线就绪" : "在线流式"}`}
              </small>
            </div>
          </div>

          {/* Amap-3D style category annotation filter strip */}
          <div className="vr-filter-bar" role="group" aria-label="三维标注筛选">
            {LABEL_FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                aria-pressed={labelFilter === f.id}
                className={labelFilter === f.id ? "active" : ""}
                onClick={() => {
                  const applied = worldRef.current?.setLabelFilter?.(f.id) || f.id;
                  setLabelFilter(applied);
                }}
              >
                {f.label}
              </button>
            ))}
          </div>
          {gpsFollow && (
            <div className="vr-gps-pill" role="status">
              <LocateFixed size={13} aria-hidden="true" />
              <span>
                定位跟随中
                {gpsStatus.accuracy ? ` · 精度 ${gpsStatus.accuracy} 米` : " · 正在定位"}
                {gpsStatus.inBounds === false ? "（已超出5公里范围）" : ""}
              </span>
            </div>
          )}
        </div>
        <div className="vr-top-actions">
          {!offlineReady && onOpenDownloads && (
            <button
              type="button"
              className="vr-pill-btn accent vr-desktop-action"
              onClick={onOpenDownloads}
            >
              <Download size={16} />
              <span>存离线</span>
            </button>
          )}
          {offlineReady && (
            <span className="vr-offline-badge vr-desktop-action">
              <WifiOff size={14} /> 离线
            </span>
          )}
          {hud?.hasBlender5km && (
            <button
              type="button"
              className="vr-pill-btn vr-desktop-action"
              title="回到瑞和苑东门（周东南路实景起点）"
              onClick={() => {
                worldRef.current?.teleportToEastGate?.();
                setElevated(false);
                setCruising(false);
                setWalkingForward(false);
                notify?.("已回到瑞和苑东门（周东南路）");
              }}
            >
              <DoorOpen size={16} />
              <span>回东门</span>
            </button>
          )}
          {onOpenAr && (
            <button
              type="button"
              className="vr-pill-btn vr-desktop-action"
              onClick={() => {
                const pos = hud?.geo || initialGeo;
                const activeNavTarget = hud?.navGuidance?.targetGeo
                  ? {
                      id: "vr-active-target",
                      name: hud.navGuidance.targetName || "目的地",
                      type: "point",
                      ...hud.navGuidance.targetGeo,
                    }
                  : null;
                onOpenAr(pos, activeNavTarget);
              }}
            >
              <Camera size={16} />
              <span>切 AR</span>
            </button>
          )}
          <button
            type="button"
            aria-expanded={toolsOpen}
            className={"vr-pill-btn vr-mobile-tools-btn" + (toolsOpen ? " active" : "")}
            aria-label="打开实景工具箱"
            onClick={() => {
              setToolsOpen((v) => {
                const next = !v;
                if (next) {
                  setWarpOpen(false);
                  setActivePoi(null);
                  setShowEditInput(false);
                }
                return next;
              });
            }}
          >
            <SlidersHorizontal size={16} />
            <span>工具</span>
          </button>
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

        {/* Senior Companion VR Real-Scene Navigation Banner */}
        {!stereo && hud?.navGuidance && (
          <div className="vr-nav-banner-row">
            <section
              className={`vr-nav-banner ${hud.navGuidance.wrongWay ? "warn" : hud.navGuidance.arrived ? "arrived" : ""}`}
              aria-label="长辈实景箭头伴走导航"
            >
              <div className="vr-nav-turn-disc" aria-hidden="true">
                <TurnGlyph action={hud.navGuidance.turnAction} />
              </div>
              <div className="vr-nav-copy">
                <strong>{hud.navGuidance.instruction}</strong>
                <small>
                  {hud.navGuidance.landmarkCue && (
                    <em className="vr-nav-landmark">{hud.navGuidance.landmarkCue} · </em>
                  )}
                  <span>去往「{hud.navGuidance.targetName}」· </span>
                  <span className="vr-nowrap">慢步约 {hud.navGuidance.seniorMinutes} 分钟</span>
                </small>
              </div>
              <div className="vr-nav-actions">
                <button
                  type="button"
                  className={hud.navGuidance.wrongWay ? "align-btn highlight" : "align-btn"}
                  onClick={handleAlignToRoute}
                >
                  <LocateFixed size={15} />
                  <span>对准箭头</span>
                </button>
                <button
                  type="button"
                  aria-pressed={routeOverview}
                  className={routeOverview ? "overview-btn active" : "overview-btn"}
                  onClick={() => {
                    const active = Boolean(worldRef.current?.toggleRouteOverview?.());
                    setRouteOverview(active);
                    setElevated(false);
                    setCruising(false);
                    notify?.(active ? "已抬高视角查看整条绿色导航路线" : "已回到街景步行视角");
                  }}
                >
                  <Route size={15} />
                  <span>{routeOverview ? "回街景" : "看全路"}</span>
                </button>
                <button
                  type="button"
                  aria-label="语音播报当前路线指引"
                  onClick={() => {
                    enableAudio();
                    speak(buildSeniorVoicePrompt(hud.navGuidance));
                  }}
                >
                  <Volume2 size={15} />
                  <span>播报</span>
                </button>
                <button
                  type="button"
                  aria-pressed={vrVoiceOn}
                  aria-label={vrVoiceOn ? "关闭导航语音" : "开启导航语音"}
                  className={vrVoiceOn ? "voice-toggle-btn active" : "voice-toggle-btn"}
                  onClick={() => {
                    setVrVoiceOn((prev) => {
                      const next = !prev;
                      if (!next) {
                        quiet();
                        notify?.("已静音导航语音提示");
                      } else {
                        enableAudio();
                        speak("已开启导航语音提示");
                      }
                      return next;
                    });
                  }}
                >
                  {vrVoiceOn ? <Volume2 size={15} /> : <VolumeX size={15} />}
                  <span>{vrVoiceOn ? "语音开" : "静音"}</span>
                </button>
                <button
                  type="button"
                  className="stop-route-btn"
                  aria-label="结束实景箭头带路"
                  onClick={() => {
                    worldRef.current?.clearRoute?.();
                    setRouteOverview(false);
                    notify?.("已结束实景箭头带路");
                  }}
                >
                  <X size={15} />
                  <span>结束</span>
                </button>
              </div>
              <div className="vr-nav-progress" aria-hidden="true">
                <span style={{ width: `${hud.navGuidance.progressPct}%` }} />
              </div>
            </section>
          </div>
        )}
      </header>

      {/* Anti-disorientation floating left/right/behind edge arrow during active navigation */}
      {!stereo && !loading && !warpOpen && !toolsOpen && !activePoi && hud?.navGuidance?.offScreenTurn && (
        <button
          type="button"
          className={`vr-edge-turn-cue ${hud.navGuidance.offScreenTurn}`}
          onClick={handleAlignToRoute}
        >
          {hud.navGuidance.offScreenTurn === "left" && (
            <>
              <ArrowLeft size={20} />
              <span>往左转对准箭头</span>
            </>
          )}
          {hud.navGuidance.offScreenTurn === "right" && (
            <>
              <span>往右转对准箭头</span>
              <ArrowRight size={20} />
            </>
          )}
          {hud.navGuidance.offScreenTurn === "behind" && (
            <>
              <RotateCcw size={18} />
              <span>路线在身后 · 点此转身</span>
            </>
          )}
        </button>
      )}

      {/* Side quick toggles */}
      <div className="vr-side-tools">
        <button
          type="button"
          aria-pressed={sceneStyle === "hd"}
          className={sceneStyle === "hd" ? "active" : ""}
          title="切换卫星融合高清街景 / 纯卫星底图"
          onClick={() => {
            const next = sceneStyle === "hd" ? "satellite" : "hd";
            const applied = worldRef.current?.setSceneStyle?.(next) || next;
            setSceneStyle(applied);
            notify?.(
              applied === "hd"
                ? "已切换为卫星融合高清实景（含高清路面、林荫乔木与路灯）"
                : "已切换为纯卫星航拍底图视角",
            );
          }}
        >
          <Satellite size={18} />
          <span>{sceneStyle === "hd" ? "高清实景" : "纯卫星"}</span>
        </button>
        <button
          type="button"
          aria-pressed={showBuildings}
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
          aria-pressed={cruising}
          className={cruising ? "active" : ""}
          title="切换 14 米低空巡街视角（同时看清道路与楼顶卫星实景）"
          onClick={() => {
            const nextMode = worldRef.current?.toggleCruise?.() || "walk";
            setCruising(nextMode === "cruise");
            setElevated(false);
            notify?.(nextMode === "cruise" ? "已切至低空巡街视角" : "已回到第一人称漫步视角");
          }}
        >
          <Plane size={18} />
          <span>{cruising ? "回漫步" : "低空巡街"}</span>
        </button>
        <button
          type="button"
          aria-pressed={elevated}
          className={elevated ? "active" : ""}
          onClick={() => {
            const next = worldRef.current?.toggleElevated() ?? false;
            setElevated(next);
            if (next) setCruising(false);
          }}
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
          aria-pressed={gyroOn}
          className={gyroOn ? "active" : ""}
          onClick={toggleGyro}
        >
          <Compass size={18} />
          <span>{gyroOn ? "体感开" : "体感看"}</span>
        </button>
        <button
          type="button"
          aria-pressed={stereo}
          className={stereo ? "active" : ""}
          onClick={() => setStereo(worldRef.current?.toggleStereo() ?? false)}
        >
          <Glasses size={18} />
          <span>VR分屏</span>
        </button>
      </div>

      {/* Nearby real street/storefront photo reference card so seniors can compare with real-life photos */}
      {/* Interactive Amap-3D building / bus stop detail & custom building-number calibration popover */}
      {!stereo && activePoi && (
        <div className="vr-poi-inspector" role="region" aria-label={`${activePoi.name} 建筑与公交详情`}>
          <div className="vr-poi-inspector-head">
            <span className={`vr-poi-badge ${activePoi.type}`}>
              <PoiTypeIcon type={activePoi.type} size={15} />
              {activePoi.label || "地标"}
            </span>
            <strong>{applyCustomLabel(pack.id, activePoi, customLabels).name}</strong>
            <small>约 {distanceText(activePoi.distance)}</small>
            <button
              type="button"
              className="vr-inspector-close"
              aria-label="关闭标注详情"
              onClick={() => {
                setActivePoi(null);
                setShowEditInput(false);
              }}
            >
              <X size={16} />
            </button>
          </div>
          {activePoi.type === "bus" && Array.isArray(activePoi.routes) && activePoi.routes.length > 0 ? (
            <div className="vr-route-chips">
              {activePoi.routes.map((rt) => (
                <span key={rt}>{rt}</span>
              ))}
            </div>
          ) : (
            activePoi.sub && <p className="vr-poi-inspector-sub">{activePoi.sub}</p>
          )}
          {(() => {
            if (activePoi.type === "bus" || activePoi.type === "metro") return null;
            const bPlan =
              activePoi.plan2d || worldRef.current?.lookupBuildingPlan?.(activePoi) || null;
            if (!bPlan) return null;
            return (
              <div className="vr-blueprint-card" aria-label="2D建筑图信息档案">
                <BuildingFootprintSvg footprint={bPlan.footprint} />
                <div className="vr-blueprint-meta">
                  <strong>
                    {bPlan.compound ? `${bPlan.compound} · ` : ""}
                    地上 {bPlan.floors} 层（约 {bPlan.heightM} 米）· {bPlan.roof}
                  </strong>
                  <span>
                    {bPlan.use}
                    {bPlan.spanL ? ` · 平面约 ${bPlan.spanL}×${bPlan.spanW} 米` : ""}
                    {bPlan.road ? ` · 临${bPlan.road}` : ""}
                  </span>
                  {bPlan.shops?.length > 0 && (
                    <small>沿街底商：{bPlan.shops.join("、")}</small>
                  )}
                </div>
              </div>
            );
          })()}
          {showEditInput ? (
            <form
              className="vr-label-edit-form"
              onSubmit={(e) => {
                e.preventDefault();
                const updated = saveCustomBuildingLabel(pack.id, activePoi.id, editingLabel);
                setCustomLabels(updated);
                const refreshed = applyCustomLabel(pack.id, activePoi, updated);
                setActivePoi(refreshed);
                setShowEditInput(false);
                notify?.(
                  editingLabel.trim()
                    ? `已将该建筑标为「${editingLabel.trim()}」`
                    : "已恢复默认建筑名称",
                );
              }}
            >
              <input
                type="text"
                value={editingLabel}
                onChange={(e) => setEditingLabel(e.target.value)}
                placeholder="输入楼栋号，如：12号楼 / 我家8幢"
                maxLength={28}
                autoFocus
              />
              <button type="submit" className="primary">保存楼号</button>
              <button type="button" onClick={() => setShowEditInput(false)}>取消</button>
            </form>
          ) : (
            <div className="vr-poi-inspector-actions">
              <button
                type="button"
                className="primary"
                onClick={() => startVrNavigationTo(activePoi)}
              >
                <Navigation size={15} /> 箭头带路
              </button>
              <button
                type="button"
                onClick={() => {
                  if (Number.isFinite(activePoi.x) && Number.isFinite(activePoi.z)) {
                    worldRef.current?.teleportLocal?.(activePoi.x, activePoi.z);
                    notify?.(`已移步至「${applyCustomLabel(pack.id, activePoi, customLabels).name}」附近`);
                  } else if (Number.isFinite(activePoi.lat) && Number.isFinite(activePoi.lon)) {
                    worldRef.current?.teleportTo(activePoi);
                    notify?.(`已移步至「${applyCustomLabel(pack.id, activePoi, customLabels).name}」附近`);
                  }
                }}
              >
                <MapPin size={15} /> 移步去看
              </button>
              <button
                type="button"
                onClick={() => {
                  enableAudio();
                  const cur = applyCustomLabel(pack.id, activePoi, customLabels);
                  const bPlan =
                    activePoi.plan2d || worldRef.current?.lookupBuildingPlan?.(activePoi) || null;
                  const planSpeech = bPlan
                    ? `，地上${bPlan.floors}层${bPlan.road ? `，临近${bPlan.road}` : ""}`
                    : "";
                  speak(`${formatAnnotationSpeech(cur, distanceText(cur.distance))}${planSpeech}`);
                }}
              >
                <Volume2 size={15} /> 语音播报
              </button>
              {activePoi.editable && (
                <button
                  type="button"
                  onClick={() => {
                    setEditingLabel(applyCustomLabel(pack.id, activePoi, customLabels).name);
                    setShowEditInput(true);
                  }}
                >
                  <Pencil size={15} /> 校准楼号
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {!stereo && hud?.nearbyPhoto && (
        <button
          type="button"
          className="vr-photo-card"
          onClick={() => setPhotoPreview(hud.nearbyPhoto)}
        >
          <img
            src={
              hud.nearbyPhoto.photo ||
              streetFile(hud.nearbyPhoto)?.replace(".webp", "-small.webp")
            }
            alt={hud.nearbyPhoto.name}
            onError={(e) => {
              e.currentTarget.style.display = "none";
            }}
          />
          <div>
            <small>附近实拍对照 · {distanceText(hud.nearbyPhoto.distance)}</small>
            <strong>{hud.nearbyPhoto.name}</strong>
            <span>点看高清实拍大图</span>
          </div>
        </button>
      )}

      {!stereo && hud && (
        <VrMinimap
          worldRef={worldRef}
          hud={hud}
          onTeleportLocal={(tx, tz) => {
            worldRef.current?.teleportLocal?.(tx, tz);
            setWalkingForward(false);
            notify?.("已瞬移至小地图指定位置");
          }}
        />
      )}

      {!stereo && warpOpen && (
        <div className="vr-warp-panel" role="search" aria-label="找店铺与楼栋实景箭头带路">
          <div className="vr-warp-head">
            <Search size={17} aria-hidden="true" />
            <input
              type="text"
              inputMode="search"
              value={warpQuery}
              onChange={(e) => setWarpQuery(e.target.value)}
              placeholder="搜店铺、楼栋号、药店或公交"
              autoFocus
            />
            {speechSupported && (
              <button
                type="button"
                className={"vr-warp-mic" + (listeningVoice ? " listening" : "")}
                aria-label={listeningVoice ? "正在听您说话，点此停止" : "说话找地方"}
                onClick={startVoiceDestinationSearch}
              >
                {listeningVoice ? <MicOff size={16} /> : <Mic size={16} />}
                <span>{listeningVoice ? "在听…" : "说话找"}</span>
              </button>
            )}
            <button
              type="button"
              aria-label="关闭选点带路"
              onClick={() => setWarpOpen(false)}
            >
              <X size={17} />
            </button>
          </div>
          {!warpQuery.trim() && (
            <>
              <div className="vr-senior-quick-hub" aria-label="长辈一键直达快捷目的地">
                <div className="vr-quick-top-row">
                  {(() => {
                    const ht = resolveHomeTarget();
                    return (
                      <button
                        type="button"
                        className="vr-quick-home-btn"
                        disabled={!ht}
                        onClick={() => ht && startVrNavigationTo(ht)}
                      >
                        <House size={17} />
                        <span>
                          一键带路回家{ht ? `（${ht.name}）` : ""}
                        </span>
                      </button>
                    );
                  })()}
                  <button
                    type="button"
                    aria-pressed={gpsFollow}
                    className={"vr-quick-gps-btn" + (gpsFollow ? " active" : "")}
                    onClick={toggleGpsFollow}
                  >
                    <LocateFixed size={15} />
                    <span>{gpsFollow ? "定位跟随中" : "实走跟定位"}</span>
                  </button>
                </div>
                <div className="vr-quick-tiles">
                  {[
                    { key: "pharmacy", title: "最近药房", Icon: Pill, item: hud?.quickDestinations?.pharmacy },
                    { key: "market", title: "最近超市", Icon: ShoppingBasket, item: hud?.quickDestinations?.market },
                    { key: "bus", title: "最近公交", Icon: Bus, item: hud?.quickDestinations?.bus },
                    { key: "clinic", title: "居委/医疗", Icon: Hospital, item: hud?.quickDestinations?.clinic },
                  ].map(({ key, title, Icon, item }) => (
                    <button
                      key={key}
                      type="button"
                      className="vr-quick-tile"
                      disabled={!item}
                      onClick={() => item && startVrNavigationTo(item)}
                    >
                      <span className="vr-quick-tile-title">
                        <Icon size={14} aria-hidden="true" />
                        {title}
                      </span>
                      <strong>{item ? item.name : "附近加载中"}</strong>
                      {item && <small>约 {distanceText(item.distance)}</small>}
                    </button>
                  ))}
                </div>
              </div>
              <div className="vr-dest-tabs" role="tablist" aria-label="周边场所分类">
              <button
                type="button"
                role="tab"
                aria-selected={warpTab === "shops"}
                className={warpTab === "shops" ? "active" : ""}
                onClick={() => setWarpTab("shops")}
              >
                <Store size={14} /> 附近店铺 ({hud?.nearbyShops?.length || 0})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={warpTab === "buildings"}
                className={warpTab === "buildings" ? "active" : ""}
                onClick={() => setWarpTab("buildings")}
              >
                <Building2 size={14} /> 附近楼栋 ({hud?.nearbyBuildings?.length || 0})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={warpTab === "saved"}
                className={warpTab === "saved" ? "active" : ""}
                onClick={() => setWarpTab("saved")}
              >
                <House size={14} /> 家与常去
              </button>
            </div>
            </>
          )}
          <div className="vr-warp-list">
            {(() => {
              const curGeo = hud?.geo || initialGeo;
              const items = warpQuery.trim()
                ? searchAnnotations(
                    (worldRef.current?.getLoadedPois?.() || []).map((p) =>
                      applyCustomLabel(pack.id, p, customLabels),
                    ),
                    warpQuery,
                    curGeo,
                    10,
                  )
                : warpTab === "shops"
                  ? (hud?.nearbyShops || []).map((p) =>
                      applyCustomLabel(pack.id, p, customLabels),
                    )
                  : warpTab === "buildings"
                    ? (hud?.nearbyBuildings || []).map((p) =>
                        applyCustomLabel(pack.id, p, customLabels),
                      )
                    : [
                        ...(hud?.hasBlender5km
                          ? [
                              {
                                id: "cur:gate-ruihe-e",
                                name: "瑞和苑·东门",
                                type: "gate",
                                label: "5公里实景中心",
                                sub: "周东南路出入口 · 近居委会/42号楼",
                                lat: 31.0879,
                                lon: 121.587729,
                              },
                            ]
                          : []),
                        ...(homePlace
                          ? [{ ...homePlace, type: "home", label: "我的家" }]
                          : []),
                        ...(savedPlaces || []),
                      ]
                        .filter(
                          (p) =>
                            p &&
                            Number.isFinite(p.lat) &&
                            Number.isFinite(p.lon) &&
                            meters(pack, p) <= (hud?.playRadius || 5000),
                        )
                        .map((p) => ({
                          ...p,
                          distance: curGeo ? Math.round(meters(curGeo, p)) : 0,
                        }));

              if (!items.length) {
                return (
                  <p className="vr-warp-empty">
                    {warpQuery.trim()
                      ? `未找到“${warpQuery.trim()}”，可换个店名或楼号试试`
                      : warpTab === "saved"
                        ? "暂未设置本区域的家或常去地点，可切到「附近店铺」或「附近楼栋」"
                        : "正在加载附近街道的建筑与沿街店铺信息…"}
                  </p>
                );
              }

              return items.slice(0, 12).map((item, idx) => {
                const distVal = item._distM ?? item.distance ?? 0;
                return (
                  <div
                    key={item.id || `${item.name}-${idx}`}
                    className="vr-dest-row"
                  >
                    <div className="vr-dest-info">
                      <span className="vr-dest-ico">
                        <PoiTypeIcon type={item.type} size={15} />
                      </span>
                      <div>
                        <strong>{item.name}</strong>
                        <small>
                          {(item.sub || item.label || "地点").replace(" · 点此标楼号", "")}
                          {distVal > 0 ? ` · 约 ${distanceText(distVal)}` : ""}
                        </small>
                      </div>
                    </div>
                    <div className="vr-dest-btns">
                      <button
                        type="button"
                        className="lead-btn"
                        onClick={() => startVrNavigationTo(item)}
                      >
                        <Navigation size={14} />
                        箭头带路
                      </button>
                      <button
                        type="button"
                        className="jump-btn"
                        onClick={() => {
                          if (Number.isFinite(item.x) && Number.isFinite(item.z)) {
                            worldRef.current?.teleportLocal?.(item.x, item.z);
                          } else if (Number.isFinite(item.lat) && Number.isFinite(item.lon)) {
                            worldRef.current?.teleportTo?.(item);
                          }
                          setWarpOpen(false);
                          setWarpQuery("");
                          setWalkingForward(false);
                          notify?.(`已移步到「${item.name}」附近`);
                        }}
                      >
                        移步
                      </button>
                    </div>
                  </div>
                );
              });
            })()}
          </div>
        </div>
      )}

      {/* Collapsible Mobile-First Toolbox Drawer (keeps 3D map >75% open by default on phones!) */}
      {!stereo && toolsOpen && (
        <section className="vr-tools-drawer" aria-label="实景视角与显示工具箱">
          <div className="vr-tools-head">
            <strong>视角与显示工具</strong>
            <button
              type="button"
              aria-label="收起工具箱"
              onClick={() => setToolsOpen(false)}
            >
              <X size={17} />
            </button>
          </div>

          <div className="vr-tools-grid">
            <button
              type="button"
              aria-pressed={sceneStyle === "hd"}
              className={sceneStyle === "hd" ? "active" : ""}
              onClick={() => {
                const next = sceneStyle === "hd" ? "satellite" : "hd";
                const applied = worldRef.current?.setSceneStyle?.(next) || next;
                setSceneStyle(applied);
                notify?.(applied === "hd" ? "已切至高清实景" : "已切至纯卫星底图");
              }}
            >
              <Satellite size={17} />
              <span>{sceneStyle === "hd" ? "高清实景" : "纯卫星"}</span>
            </button>
            <button
              type="button"
              aria-pressed={showBuildings}
              className={showBuildings ? "active" : ""}
              onClick={() => {
                const next = worldRef.current?.toggleBuildings?.() ?? !showBuildings;
                setShowBuildings(next);
                notify?.(next ? "已显示三维楼体" : "已切至纯航拍");
              }}
            >
              <Building2 size={17} />
              <span>{showBuildings ? "楼体开" : "纯航拍"}</span>
            </button>
            <button
              type="button"
              aria-pressed={cruising}
              className={cruising ? "active" : ""}
              onClick={() => {
                const nextMode = worldRef.current?.toggleCruise?.() || "walk";
                setCruising(nextMode === "cruise");
                setElevated(false);
                notify?.(nextMode === "cruise" ? "已切至低空巡街" : "已回漫步视角");
              }}
            >
              <Plane size={17} />
              <span>{cruising ? "回漫步" : "低空巡街"}</span>
            </button>
            <button
              type="button"
              aria-pressed={elevated}
              className={elevated ? "active" : ""}
              onClick={() => {
                const next = worldRef.current?.toggleElevated() ?? false;
                setElevated(next);
                if (next) setCruising(false);
              }}
            >
              <Eye size={17} />
              <span>{elevated ? "回地面" : "高处看"}</span>
            </button>
            <button type="button" onClick={cycleLighting}>
              <Sun size={17} />
              <span>{LIGHTING_ORDER.find(([k]) => k === lighting)?.[1] || "晴日"}</span>
            </button>
            <button
              type="button"
              aria-pressed={gyroOn}
              className={gyroOn ? "active" : ""}
              onClick={toggleGyro}
            >
              <Compass size={17} />
              <span>{gyroOn ? "体感开" : "体感看"}</span>
            </button>
            <button
              type="button"
              aria-pressed={mobileMinimapOn}
              className={mobileMinimapOn ? "active" : ""}
              onClick={() => setMobileMinimapOn((v) => !v)}
            >
              <MapIcon size={17} />
              <span>{mobileMinimapOn ? "小图开" : "2D小地图"}</span>
            </button>
            <button
              type="button"
              aria-pressed={stereo}
              className={stereo ? "active" : ""}
              onClick={() => {
                setToolsOpen(false);
                setStereo(worldRef.current?.toggleStereo() ?? false);
              }}
            >
              <Glasses size={17} />
              <span>VR分屏</span>
            </button>
          </div>

          <div className="vr-tools-section">
            <span className="vr-tools-label">标注筛选</span>
            <div className="vr-tools-chips">
              {LABEL_FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  aria-pressed={labelFilter === f.id}
                  className={labelFilter === f.id ? "active" : ""}
                  onClick={() => {
                    const applied = worldRef.current?.setLabelFilter?.(f.id) || f.id;
                    setLabelFilter(applied);
                  }}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          <div className="vr-tools-quick">
            {hud?.hasBlender5km && (
              <button
                type="button"
                onClick={() => {
                  worldRef.current?.teleportToEastGate?.();
                  setElevated(false);
                  setCruising(false);
                  setWalkingForward(false);
                  setToolsOpen(false);
                  notify?.("已回到瑞和苑东门（周东南路）");
                }}
              >
                <DoorOpen size={15} /> 回东门
              </button>
            )}
            <button
              type="button"
              aria-pressed={gpsFollow}
              className={gpsFollow ? "accent" : ""}
              onClick={toggleGpsFollow}
            >
              <LocateFixed size={15} /> {gpsFollow ? "定位跟随中" : "实走跟定位"}
            </button>
            <button
              type="button"
              onClick={() => {
                const next = speedMult === 1 ? 2 : speedMult === 2 ? 0.6 : 1;
                setSpeedMult(next);
                worldRef.current?.setSpeed(next);
              }}
            >
              <Gauge size={15} /> 步速：{speedMult === 0.6 ? "慢步" : speedMult === 2 ? "快走" : "正常"}
            </button>
            {onOpenAr && (
              <button
                type="button"
                onClick={() => {
                  setToolsOpen(false);
                  const pos = hud?.geo || initialGeo;
                  const activeNavTarget = hud?.navGuidance?.targetGeo
                    ? {
                        id: "vr-active-target",
                        name: hud.navGuidance.targetName || "目的地",
                        type: "point",
                        ...hud.navGuidance.targetGeo,
                      }
                    : null;
                  onOpenAr(pos, activeNavTarget);
                }}
              >
                <Camera size={15} /> 切 AR
              </button>
            )}
            {!offlineReady && onOpenDownloads && (
              <button
                type="button"
                className="accent"
                onClick={() => {
                  setToolsOpen(false);
                  onOpenDownloads();
                }}
              >
                <Download size={15} /> 存离线
              </button>
            )}
          </div>

          {hud?.nearbyPhoto && (
            <button
              type="button"
              className="vr-tools-photo-row"
              onClick={() => {
                setToolsOpen(false);
                setPhotoPreview(hud.nearbyPhoto);
              }}
            >
              <img
                src={
                  hud.nearbyPhoto.photo ||
                  streetFile(hud.nearbyPhoto)?.replace(".webp", "-small.webp")
                }
                alt={hud.nearbyPhoto.name}
                onError={(e) => {
                  e.currentTarget.style.display = "none";
                }}
              />
              <div>
                <small>附近实拍对照 · {distanceText(hud.nearbyPhoto.distance)}</small>
                <strong>{hud.nearbyPhoto.name}</strong>
              </div>
              <span>看大图</span>
            </button>
          )}
        </section>
      )}

      {/* Senior-friendly large walking control dock */}
      <div className="vr-controls-dock">
        <div className="vr-dock-row">
          <button
            type="button"
            className="vr-nav-btn"
            aria-label="向左转看"
            onClick={() => worldRef.current?.turnBy(-35)}
          >
            <RotateCcw size={20} />
            <span className="vr-lbl-full">左转看</span>
            <span className="vr-lbl-short">左转</span>
          </button>
          <button
            type="button"
            aria-pressed={walkingForward}
            className={"vr-nav-btn primary-walk" + (walkingForward ? " active" : "")}
            onPointerDown={() => {
              walkPressAtRef.current = performance.now();
              wasWalkingOnDownRef.current = walkingForward;
              walkDownActiveRef.current = true;
              setWalkingForward(true);
              worldRef.current?.setMove(1);
            }}
            onPointerUp={() => {
              if (!walkDownActiveRef.current) return;
              walkDownActiveRef.current = false;
              const heldMs = performance.now() - walkPressAtRef.current;
              if (heldMs >= 220) {
                setWalkingForward(false);
                worldRef.current?.setMove(0);
              } else {
                const next = !wasWalkingOnDownRef.current;
                setWalkingForward(next);
                worldRef.current?.setMove(next ? 1 : 0);
              }
            }}
            onPointerCancel={() => {
              if (walkDownActiveRef.current) {
                walkDownActiveRef.current = false;
                setWalkingForward(false);
                worldRef.current?.setMove(0);
              }
            }}
            onPointerLeave={() => {
              if (walkDownActiveRef.current) {
                walkDownActiveRef.current = false;
                setWalkingForward(false);
                worldRef.current?.setMove(0);
              }
            }}
            onClick={(e) => {
              // Keyboard-only activation (Enter/Space produces e.detail === 0); pointer interactions are handled cleanly above!
              if (e.detail === 0) toggleWalk();
            }}
          >
            <ArrowUp size={22} />
            <span className="vr-lbl-full">{walkingForward ? "正在走（点停）" : "按住/点往前走"}</span>
            <span className="vr-lbl-short">{walkingForward ? "点此停步" : "按住往前走"}</span>
          </button>
          <button
            type="button"
            className="vr-nav-btn"
            aria-label="向右转看"
            onClick={() => worldRef.current?.turnBy(35)}
          >
            <RotateCw size={20} />
            <span className="vr-lbl-full">右转看</span>
            <span className="vr-lbl-short">右转</span>
          </button>
        </div>

        <div className="vr-dock-sub">
          <button type="button" className="vr-sub-btn" onClick={speakSurroundings}>
            <Volume2 size={17} />
            <span className="vr-lbl-full">播报周围地标</span>
            <span className="vr-lbl-short">播报地标</span>
          </button>
          <button
            type="button"
            aria-pressed={warpOpen}
            className={"vr-sub-btn route-sim" + (warpOpen ? " active" : "")}
            onClick={() => {
              setWarpOpen((v) => {
                const next = !v;
                if (next) {
                  setToolsOpen(false);
                  setActivePoi(null);
                }
                return next;
              });
            }}
          >
            <Navigation size={16} />
            <span>选点带路</span>
          </button>
          {(hud?.hasRoute || (Array.isArray(route?.coords) && route.coords.length >= 2)) ? (
            <button
              type="button"
              aria-pressed={Boolean(hud?.autoWalk)}
              className={"vr-sub-btn route-sim" + (hud?.autoWalk ? " active" : "")}
              onClick={() => {
                const running = worldRef.current?.toggleAutoWalk();
                if (running) {
                  enableAudio();
                  speak("开始沿地面绿色导航箭头模拟走一遍，请留意路口转向牌和店铺门牌。");
                }
              }}
            >
              {hud?.autoWalk ? <Pause size={16} /> : <Play size={16} />}
              <span className="vr-lbl-full">
                {hud?.autoWalk
                  ? `暂停模拟 (${hud.routePercent}%)`
                  : "沿路线模拟走一遍"}
              </span>
              <span className="vr-lbl-short">
                {hud?.autoWalk ? `暂停 ${hud.routePercent}%` : "模拟走"}
              </span>
            </button>
          ) : (
            <button
              type="button"
              aria-pressed={toolsOpen}
              className={"vr-sub-btn vr-mobile-only-btn" + (toolsOpen ? " active" : "")}
              onClick={() => {
                setToolsOpen((v) => {
                  const next = !v;
                  if (next) {
                    setWarpOpen(false);
                    setActivePoi(null);
                  }
                  return next;
                });
              }}
            >
              <SlidersHorizontal size={16} />
              <span>工具箱</span>
            </button>
          )}
          <button
            type="button"
            className="vr-sub-btn vr-desktop-only-btn"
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

      {photoPreview && (
        <div
          className="vr-photo-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={`${photoPreview.name} 实拍大图对照`}
          onClick={() => setPhotoPreview(null)}
        >
          <div className="vr-photo-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="vr-photo-head">
              <strong>{photoPreview.name}</strong>
              <button
                type="button"
                className="vr-pill-btn close"
                onClick={() => setPhotoPreview(null)}
              >
                <X size={18} /> 关闭
              </button>
            </div>
            <img
              src={photoPreview.photo || streetFile(photoPreview)}
              alt={photoPreview.name}
            />
            {photoPreview.clue && <p>{photoPreview.clue}</p>}
            <div className="vr-photo-actions">
              <button
                type="button"
                className="primary"
                onClick={() => {
                  const targetItem = photoPreview;
                  setPhotoPreview(null);
                  startVrNavigationTo(targetItem);
                }}
              >
                <Navigation size={17} /> 箭头带路去这里
              </button>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  worldRef.current?.teleportTo(photoPreview);
                  setPhotoPreview(null);
                  notify?.(`已移步至「${photoPreview.name}」附近`);
                }}
              >
                <MapPin size={17} /> 移步到这里看街景
              </button>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  enableAudio();
                  speak(
                    `${photoPreview.name}。${photoPreview.clue || photoPreview.hint || ""}`,
                  );
                }}
              >
                <Volume2 size={17} /> 语音读特征
              </button>
            </div>
          </div>
        </div>
      )}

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
