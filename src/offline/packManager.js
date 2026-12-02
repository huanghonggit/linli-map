// Offline 10 km realistic 3D space pack downloader, Cache API storage & offline-first resource loader.
import { meters } from "../geo.js";
import { getServerUrl } from "../api/client.js";

const CACHE_NAME = "linli-immersive-packs-v2";
const STORE_KEY = "linli-offline-packs:v2";
const CATALOG_CACHE_KEY = "linli-offline-catalog:v2";

function resolveAssetUrl(path) {
  if (!path) return "";
  if (/^https?:\/\//i.test(path)) return path;
  const base = getServerUrl();
  return base ? `${base}${path}` : path;
}

async function openPackCache() {
  try {
    if (typeof caches !== "undefined") return await caches.open(CACHE_NAME);
  } catch {
    /* private window or restricted env */
  }
  return null;
}

export function getDownloadedPacks() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function saveDownloadedPacks(map) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(map));
  } catch {
    /* ignore quota errors */
  }
}

export function isPackDownloaded(packId) {
  return Boolean(getDownloadedPacks()[packId]);
}

export function getTotalOfflineBytes() {
  return Object.values(getDownloadedPacks()).reduce(
    (sum, item) => sum + (Number(item?.totalBytes) || 0),
    0,
  );
}

export function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b <= 0) return "0 MB";
  if (b < 1024 * 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

export async function fetchOfflineCatalog(signal) {
  const urls = [
    resolveAssetUrl("/models/immersive/catalog.json"),
    resolveAssetUrl("/api/offline-packs"),
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal, cache: "no-cache" });
      if (!res.ok) continue;
      const data = await res.json();
      if (Array.isArray(data?.packs)) {
        try {
          localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify(data));
        } catch {
          /* ignore */
        }
        return data;
      }
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }
  // Offline fallback: return last cached catalog
  try {
    const cached = JSON.parse(localStorage.getItem(CATALOG_CACHE_KEY) || "null");
    if (cached && Array.isArray(cached.packs)) return cached;
  } catch {
    /* ignore */
  }
  return { version: "2.2.0", packs: [] };
}

export function findPackForCenter(packs, point) {
  if (!Array.isArray(packs) || !point) return null;
  let best = null;
  let bestDist = Infinity;
  for (const p of packs) {
    const d = meters(p, point);
    if (d <= (p.radiusKm || 10) * 1000 && d < bestDist) {
      bestDist = d;
      best = p;
    }
  }
  return best;
}

export async function fetchPackResource(path, signal) {
  const url = resolveAssetUrl(path);
  const cache = await openPackCache();
  const isMutableAnnotation =
    path.endsWith("/annotations.json.gz") ||
    path.endsWith("/pack.json") ||
    path.includes("/streets/");

  let hit = null;
  if (cache) {
    try {
      hit = await cache.match(url);
    } catch {
      /* ignore cache read error */
    }
  }

  // Lightweight annotation/street metadata: prefer fresh server data when online so updated building numbers
  // reach users even with an older downloaded pack, refreshing their existing cache in-place (never auto-caching).
  if (isMutableAnnotation && (typeof navigator === "undefined" || navigator.onLine !== false)) {
    try {
      const res = await fetch(url, { signal, cache: "no-cache" });
      if (res.ok) {
        if (cache && hit) {
          cache.put(url, res.clone()).catch(() => {});
        }
        return res;
      }
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }

  if (hit) return hit;
  const res = await fetch(url, { signal, cache: "no-cache" });
  if (!res.ok) throw Error(`离线空间资源加载失败 (${res.status})`);
  return res;
}

export async function loadPackManifest(packId, signal) {
  const res = await fetchPackResource(
    `/models/immersive/${packId}/pack.json`,
    signal,
  );
  return res.json();
}

export async function downloadOfflinePack(packSummary, { onProgress, signal } = {}) {
  const cache = await openPackCache();
  if (!cache) {
    throw Error("当前浏览器环境不支持离线缓存，请退出无痕模式后重试。");
  }
  const packId = packSummary.id;
  const basePath = `/models/immersive/${packId}/`;
  const manifestUrl = resolveAssetUrl(`${basePath}pack.json`);

  const manifestRes = await fetch(manifestUrl, { signal, cache: "no-cache" });
  if (!manifestRes.ok) throw Error(`无法读取空间包清单 (${manifestRes.status})`);
  const manifestText = await manifestRes.text();
  const manifest = JSON.parse(manifestText);
  await cache.put(
    manifestUrl,
    new Response(manifestText, {
      headers: { "Content-Type": "application/json; charset=utf-8" },
    }),
  );

  const files = Array.isArray(manifest.files) ? manifest.files : [];
  const totalBytes = files.reduce((s, f) => s + (f.bytes || 0), 0) || 1;
  const totalFiles = files.length;
  let doneFiles = 0;
  let doneBytes = 0;
  const cachedUrls = [manifestUrl];
  const queue = [...files];

  function emit(currentFile = "") {
    onProgress?.({
      doneFiles,
      totalFiles,
      doneBytes,
      totalBytes,
      percent: Math.min(100, Math.round((doneBytes / totalBytes) * 100)),
      currentFile,
    });
  }
  emit("pack.json");

  async function worker() {
    while (queue.length) {
      if (signal?.aborted) throw new DOMException("已取消下载", "AbortError");
      const file = queue.shift();
      const fileUrl = resolveAssetUrl(`${basePath}${file.path}`);
      cachedUrls.push(fileUrl);
      // Resume support: skip already cached files
      const existing = await cache.match(fileUrl);
      if (existing) {
        doneFiles++;
        doneBytes += file.bytes || 0;
        emit(file.path);
        continue;
      }
      const res = await fetch(fileUrl, { signal });
      if (!res.ok) throw Error(`下载文件失败: ${file.path} (${res.status})`);
      const blob = await res.blob();
      await cache.put(
        fileUrl,
        new Response(blob, {
          headers: {
            "Content-Type":
              res.headers.get("Content-Type") || "application/octet-stream",
          },
        }),
      );
      doneFiles++;
      doneBytes += file.bytes || blob.size;
      emit(file.path);
    }
  }

  // 6 concurrent streams maximize download throughput without starving UI
  await Promise.all([
    worker(),
    worker(),
    worker(),
    worker(),
    worker(),
    worker(),
  ]);

  const saved = getDownloadedPacks();
  saved[packId] = {
    id: packId,
    name: manifest.name,
    version: manifest.version,
    totalBytes: manifest.totalBytes || totalBytes,
    fileCount: cachedUrls.length,
    downloadedAt: new Date().toISOString(),
    urls: cachedUrls,
  };
  saveDownloadedPacks(saved);
  return saved[packId];
}

export async function deleteOfflinePack(packId) {
  const saved = getDownloadedPacks();
  const entry = saved[packId];
  const cache = await openPackCache();
  if (cache) {
    if (Array.isArray(entry?.urls)) {
      await Promise.all(entry.urls.map((u) => cache.delete(u).catch(() => {})));
    } else {
      const keys = await cache.keys();
      const marker = `/models/immersive/${packId}/`;
      await Promise.all(
        keys
          .filter((req) => req.url.includes(marker))
          .map((req) => cache.delete(req).catch(() => {})),
      );
    }
  }
  delete saved[packId];
  saveDownloadedPacks(saved);
  return saved;
}
