import React, { useEffect, useRef, useState } from "react";
import {
  Download,
  Trash2,
  CheckCircle2,
  Compass,
  HardDrive,
  X,
  WifiOff,
  Layers,
  LoaderCircle,
} from "lucide-react";
import {
  deleteOfflinePack,
  downloadOfflinePack,
  formatBytes,
  getDownloadedPacks,
  getTotalOfflineBytes,
} from "./packManager.js";

export default function OfflinePacksModal({
  packs,
  activePackId,
  onEnterVr,
  onSwitchToPack,
  onChanged,
  notify,
}) {
  const [downloaded, setDownloaded] = useState(() => getDownloadedPacks());
  const [busyId, setBusyId] = useState("");
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState("");
  const abortRef = useRef(null);

  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  const totalUsed = Object.values(downloaded).reduce(
    (s, x) => s + (Number(x?.totalBytes) || 0),
    0,
  );
  const installedCount = Object.keys(downloaded).length;

  async function startDownload(pack) {
    abortRef.current?.abort();
    const ctl = new AbortController();
    abortRef.current = ctl;
    setBusyId(pack.id);
    setError("");
    setProgress({ percent: 0, doneBytes: 0, totalBytes: pack.totalBytes });
    try {
      await downloadOfflinePack(pack, {
        signal: ctl.signal,
        onProgress: (p) => setProgress(p),
      });
      const fresh = getDownloadedPacks();
      setDownloaded(fresh);
      onChanged?.(fresh);
      notify?.(`「${pack.name}」已下载完成，断网也可 VR/AR 认路`);
    } catch (err) {
      if (err?.name !== "AbortError") {
        setError(err.message || "下载中断，请检查网络后重试（支持断点续传）。");
      } else {
        notify?.("已暂停下载，下次可断点续传");
      }
    } finally {
      if (abortRef.current === ctl) {
        abortRef.current = null;
        setBusyId("");
        setProgress(null);
      }
    }
  }

  async function removePack(pack) {
    if (
      !window.confirm(
        `确定删除本机已下载的「${pack.name}」（约 ${pack.totalMB} MB）？删除后仍可随时重新下载。`,
      )
    ) {
      return;
    }
    const fresh = await deleteOfflinePack(pack.id);
    setDownloaded(fresh);
    onChanged?.(fresh);
    notify?.(`已删除「${pack.name}」，释放存储空间`);
  }

  return (
    <div className="offline-packs-panel">
      <div className="offline-summary">
        <div>
          <HardDrive size={20} />
          <span>
            已下载 <strong>{installedCount}</strong> 个 10 公里实景空间包 · 占用{" "}
            <strong>{formatBytes(totalUsed || getTotalOfflineBytes())}</strong>
          </span>
        </div>
        <small>
          完全由您自主决定是否下载。下载后，断网也能在真实 10 公里街区里用 VR 提前走一遍、用 AR 实景认路。
        </small>
      </div>

      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}

      {!packs.length ? (
        <div className="saved-empty">
          <Layers />
          <strong>暂未发现已构建的 10 公里离线空间包</strong>
          <p>请等待离线高精数据构建完成后刷新，或在服务器端运行构建脚本。</p>
        </div>
      ) : (
        <div className="pack-list">
          {packs.map((pack) => {
            const installed = downloaded[pack.id];
            const isDownloading = busyId === pack.id;
            const isCurrent = activePackId === pack.id;
            const st = pack.stats || {};
            return (
              <article
                key={pack.id}
                className={"pack-card" + (isCurrent ? " current" : "")}
              >
                <div className="pack-top">
                  <img
                    className="pack-thumb"
                    src={pack.previewUrl}
                    alt={pack.name}
                    loading="lazy"
                  />
                  <div className="pack-info">
                    <div className="pack-title-row">
                      <div className="pack-title-group">
                        <strong>{pack.name}</strong>
                        {isCurrent && (
                          <span className="pack-current-tag">当前区域</span>
                        )}
                      </div>
                      <span className="pack-size-badge">
                        {pack.totalMB} MB · 半径 {pack.radiusKm} 公里
                      </span>
                    </div>
                    <p className="pack-stats">
                      楼宇 {(st.buildings || 0).toLocaleString()} 栋 · 道路{" "}
                      {(st.roads || 0).toLocaleString()} 条 · 红绿灯{" "}
                      {(st.signals || 0).toLocaleString()} 处 · 斑马线{" "}
                      {(st.crossings || 0).toLocaleString()} 处 · 路口路牌{" "}
                      {(st.signs || 0).toLocaleString()} 块 · 地标/车站{" "}
                      {(st.pois || 0).toLocaleString()} 处
                    </p>
                    <p className="pack-sources">
                      数据来源：
                      {(pack.sources || [])
                        .slice(0, 3)
                        .map((src) => src.split(" (")[0])
                        .join(" · ")}
                    </p>
                  </div>
                </div>

                {isDownloading && progress && (
                  <div className="pack-progress">
                    <div className="pack-progress-bar">
                      <i
                        style={{
                          transform: `scaleX(${Math.max(0, Math.min(1, progress.percent / 100))})`,
                        }}
                      />
                    </div>
                    <div className="pack-progress-meta">
                      <span>
                        <LoaderCircle size={15} className="spin" /> 正在下载离线实景{" "}
                        {progress.percent}%（{formatBytes(progress.doneBytes)} /{" "}
                        {formatBytes(progress.totalBytes)}）
                      </span>
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => abortRef.current?.abort()}
                      >
                        <X size={15} /> 暂停
                      </button>
                    </div>
                  </div>
                )}

                <div className="pack-actions">
                  {installed ? (
                    <>
                      <span className="pack-ready-tag">
                        <CheckCircle2 size={16} />
                        <WifiOff size={14} /> 已离线就绪
                      </span>
                      <button
                        type="button"
                        className="primary"
                        onClick={() => onEnterVr(pack)}
                      >
                        <Compass size={17} />
                        进入 VR 实景认路
                      </button>
                      <button
                        type="button"
                        className="danger-btn"
                        disabled={Boolean(busyId)}
                        onClick={() => removePack(pack)}
                      >
                        <Trash2 size={16} />
                        删除释放空间
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="primary"
                        disabled={Boolean(busyId)}
                        onClick={() => startDownload(pack)}
                      >
                        <Download size={17} />
                        下载离线包 ({pack.totalMB} MB)
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={isDownloading}
                        onClick={() => onEnterVr(pack)}
                      >
                        <Compass size={17} />
                        不下载，先在线 VR 体验
                      </button>
                      {!isCurrent && onSwitchToPack && (
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => onSwitchToPack(pack)}
                        >
                          设为地图中心
                        </button>
                      )}
                    </>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
