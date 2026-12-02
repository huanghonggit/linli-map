// Shared Amap-3D-style annotation taxonomy, filtering, speech formatting,
// local building/number finder, and persistent family/senior custom building-number store.
import { meters } from "../geo.js";

const STORAGE_KEY = "linli:custom-building-labels-v1";

export const LABEL_FILTERS = [
  { id: "all", label: "全部标注" },
  { id: "building", label: "楼栋小区" },
  { id: "shop", label: "沿街店铺" },
  { id: "transit", label: "公交地铁" },
  { id: "life", label: "医院便民" },
];

export function isShopPoi(type) {
  return (
    type === "shop" ||
    type === "market" ||
    type === "food" ||
    type === "pharmacy" ||
    type === "bank"
  );
}

export function isBuildingPoi(type) {
  return (
    type === "building" ||
    type === "compound" ||
    type === "gate" ||
    type === "civic" ||
    type === "school"
  );
}

export function matchesLabelFilter(type, filterId) {
  if (!filterId || filterId === "all") return true;
  if (filterId === "building") {
    return isBuildingPoi(type) || type === "road";
  }
  if (filterId === "shop") {
    return isShopPoi(type);
  }
  if (filterId === "transit") {
    return type === "bus" || type === "metro" || type === "transit";
  }
  if (filterId === "life") {
    return (
      type === "shop" ||
      type === "hospital" ||
      type === "pharmacy" ||
      type === "market" ||
      type === "school" ||
      type === "civic" ||
      type === "bank" ||
      type === "park" ||
      type === "food" ||
      type === "toilet" ||
      type === "landmark"
    );
  }
  return true;
}

export function isCompactBuildingNumber(p) {
  if (!p || p.type !== "building") return false;
  return (
    (p.prio === 1 || Boolean(p.customLabeled)) &&
    typeof p.name === "string" &&
    p.name.length <= 14 &&
    /[号幢栋座舍楼]/.test(p.name)
  );
}

export function isCompactNamedBuilding(p) {
  if (!p || p.type !== "building") return false;
  if (isCompactBuildingNumber(p)) return false;
  return (
    (p.prio || 2) <= 2 &&
    typeof p.name === "string" &&
    p.name.length >= 2 &&
    p.name.length <= 14 &&
    !p.name.includes("侧楼")
  );
}

function normalizeQuery(text) {
  return String(text || "")
    .trim()
    .toLowerCase()
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\s+/g, "");
}

export function searchAnnotations(annotations, query, center, limit = 8) {
  const q = normalizeQuery(query);
  if (!q || !Array.isArray(annotations) || !annotations.length) return [];
  const scored = [];
  for (const a of annotations) {
    if (!a || !a.name || a.type === "road") continue;
    const nameN = normalizeQuery(a.name);
    const subN = normalizeQuery(a.sub || "");
    const labelN = normalizeQuery(a.label || "");
    const combinedN = `${subN}${nameN}`;

    let matchBonus = 0;
    if (nameN === q) matchBonus = -12000;
    else if (nameN.startsWith(q)) matchBonus = -7500;
    else if (nameN.includes(q)) matchBonus = -4500;
    else if (combinedN.includes(q)) matchBonus = -2400;
    else if (subN.includes(q) || labelN.includes(q)) matchBonus = -1200;
    else continue;

    const d =
      center && Number.isFinite(a.lat) && Number.isFinite(a.lon)
        ? meters(center, a)
        : 0;
    const typeBonus =
      isCompactBuildingNumber(a)
        ? -600
        : a.type === "compound" || a.type === "civic" || a.type === "school" || a.type === "gate"
          ? -450
          : a.type === "building"
            ? -300
            : 0;
    scored.push({ a, d, score: matchBonus + typeBonus + Math.min(d, 12000) });
  }
  scored.sort((x, y) => x.score - y.score);
  const out = [];
  for (const item of scored) {
    const dup = out.some(
      (prev) =>
        prev.name === item.a.name &&
        prev.type === item.a.type &&
        (prev.sub || "") === (item.a.sub || "") &&
        meters(prev, item.a) < 40,
    );
    if (dup) continue;
    out.push({ ...item.a, _distM: Math.round(item.d) });
    if (out.length >= limit) break;
  }
  return out;
}

export function loadCustomBuildingLabels() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function saveCustomBuildingLabel(packId, annotationId, customName) {
  if (!packId || !annotationId) return {};
  const map = loadCustomBuildingLabels();
  const key = `${packId}:${annotationId}`;
  const trimmed = String(customName || "").trim();
  if (trimmed) map[key] = trimmed.slice(0, 28);
  else delete map[key];
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* ignore quota errors */
  }
  return map;
}

export function applyCustomLabel(packId, item, customMap) {
  if (!item || !packId || !customMap) return item;
  const key = `${packId}:${item.id}`;
  const override = customMap[key];
  if (!override) return item;
  return {
    ...item,
    name: override,
    customLabeled: true,
    sub: item.sub?.replace(" · 点此标楼号", "") || "已自定义楼号",
  };
}

export function formatAnnotationSpeech(poi, distStr) {
  if (!poi) return "";
  const parts = [`${poi.name}`];
  if (poi.label && !poi.name.includes(poi.label)) parts.push(poi.label);
  if (distStr) parts.push(`距离您约 ${distStr}`);
  if (poi.type === "bus" && poi.sub) {
    parts.push(`停靠公交：${poi.sub.replace(/\s*\/\s*/g, "、")}`);
  } else if (poi.type === "metro" && poi.sub) {
    parts.push(`地铁线路：${poi.sub.replace(/\s*\/\s*/g, "、")}`);
  } else if (poi.sub && !poi.sub.includes("点此标楼号")) {
    parts.push(poi.sub.replace(/\s*·\s*/g, "，"));
  }
  return parts.join("，") + "。";
}
