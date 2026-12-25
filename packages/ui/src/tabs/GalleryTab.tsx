import React, { useEffect, useState } from "react";
import type { GalleryItem } from "../types";

interface Props {
  gallery: GalleryItem[];
  busy: boolean;
  onFetchDetail: (
    id: string
  ) => Promise<{ item: GalleryItem; dataUrl: string; lineage: { ancestors: GalleryItem[]; children: GalleryItem[] } } | null>;
  onGalleryAction: (action: "toggle_favorite" | "delete" | "sync_drive_samples", id?: string) => Promise<void>;
  onReuseParams: (item: GalleryItem) => void;
  onLocalFileAction: (
    action: "save_to_downloads" | "reveal",
    id: string
  ) => Promise<{ downloadPath?: string; revealedPath?: string } | null>;
  onSendToEdit: (item: GalleryItem) => void;
}

export const GalleryTab: React.FC<Props> = ({
  gallery,
  busy,
  onFetchDetail,
  onGalleryAction,
  onReuseParams,
  onLocalFileAction,
  onSendToEdit
}) => {
  const [onlyFav, setOnlyFav] = useState(false);
  const [selectedId, setSelectedId] = useState<string>(gallery[0]?.id || "");
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const [detail, setDetail] = useState<{
    item: GalleryItem;
    dataUrl: string;
    lineage: { ancestors: GalleryItem[]; children: GalleryItem[] };
  } | null>(null);

  const visibleList = onlyFav ? gallery.filter((g) => g.favorite) : gallery;

  useEffect(() => {
    if (!selectedId && gallery[0]) {
      setSelectedId(gallery[0].id);
    }
  }, [gallery]);

  useEffect(() => {
    let cancelled = false;
    if (!selectedId) {
      setDetail(null);
      return;
    }
    onFetchDetail(selectedId).then((res) => {
      if (!cancelled && res) {
        setDetail(res);
        setThumbs((prev) => ({ ...prev, [res.item.id]: res.dataUrl }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  // 渐进加载前 12 张缩略图
  useEffect(() => {
    let cancelled = false;
    const loadMissing = async () => {
      for (const item of visibleList.slice(0, 12)) {
        if (cancelled || thumbs[item.id]) continue;
        const res = await onFetchDetail(item.id);
        if (!cancelled && res) {
          setThumbs((prev) => ({ ...prev, [item.id]: res.dataUrl }));
        }
      }
    };
    loadMissing();
    return () => {
      cancelled = true;
    };
  }, [visibleList.map((x) => x.id).join(",")]);

  return (
    <div className="af-grid-2">
      <div className="af-card">
        <div className="af-card-title">
          <span>🗂️ 本地画廊 ({visibleList.length})</span>
          <div className="af-row">
            <label className="af-row" style={{ fontSize: 11.5, cursor: "pointer" }}>
              <input type="checkbox" checked={onlyFav} onChange={(e) => setOnlyFav(e.target.checked)} />
              仅看收藏
            </label>
            <button
              className="af-btn sm"
              disabled={busy}
              onClick={() => onGalleryAction("sync_drive_samples")}
              title="从本机已挂载的 Google Drive 导入历史 Anima 出图"
            >
              ☁️ 导入云盘历史样图
            </button>
          </div>
        </div>

        {visibleList.length === 0 ? (
          <div style={{ padding: 24, textAlign: "center", color: "var(--af-text-muted)" }}>
            暂无作品。可点击右上角「导入云盘历史样图」或在生图台创建新作品。
          </div>
        ) : (
          <div className="af-gallery-grid">
            {visibleList.map((item) => (
              <div
                key={item.id}
                className={`af-thumb-card ${selectedId === item.id ? "selected" : ""}`}
                onClick={() => setSelectedId(item.id)}
              >
                <div className="af-thumb-img-wrap">
                  {thumbs[item.id] ? (
                    <img src={thumbs[item.id]} alt={item.id} />
                  ) : (
                    <span style={{ fontSize: 11, color: "var(--af-text-muted)" }}>加载中...</span>
                  )}
                </div>
                <div className="af-thumb-meta">
                  {item.favorite ? "⭐ " : ""}
                  {item.parentId ? "🌿 " : ""}
                  {item.prompt}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="af-card">
        <div className="af-card-title">
          <span>🌳 作品详情与父子改图版本树</span>
          {detail && (
            <div className="af-row">
              <button className="af-btn sm" onClick={() => onGalleryAction("toggle_favorite", detail.item.id)}>
                {detail.item.favorite ? "⭐ 已收藏" : "☆ 收藏"}
              </button>
              <button
                className="af-btn sm"
                onClick={() => onLocalFileAction("save_to_downloads", detail.item.id)}
                title="直接复制保存到本机系统 Downloads 下载文件夹"
              >
                💾 直下到本机
              </button>
              <button
                className="af-btn sm"
                onClick={() => onLocalFileAction("reveal", detail.item.id)}
                title="在系统文件资源管理器中定位该图片"
              >
                📂 打开位置
              </button>
              <button className="af-btn sm" onClick={() => onReuseParams(detail.item)}>
                ♻️ 复现参数
              </button>
              <button className="af-btn sm primary" onClick={() => onSendToEdit(detail.item)}>
                ✏️ 二次改图
              </button>
              <button
                className="af-btn sm danger"
                onClick={() => {
                  onGalleryAction("delete", detail.item.id);
                  setSelectedId("");
                }}
              >
                删除
              </button>
            </div>
          )}
        </div>

        {detail ? (
          <>
            {(detail.lineage.ancestors.length > 0 || detail.lineage.children.length > 0) && (
              <div className="af-alert info">
                <div style={{ fontWeight: 600, marginBottom: 4 }}>🌿 版本演进树（点击节点秒切对比）：</div>
                <div className="af-row">
                  {detail.lineage.ancestors.map((anc) => (
                    <button key={anc.id} className="af-chip" onClick={() => setSelectedId(anc.id)}>
                      ⬆️ 父图 {anc.id.slice(-6)}
                    </button>
                  ))}
                  <span className="af-pill" style={{ borderColor: "var(--af-accent)" }}>
                    当前 {detail.item.id.slice(-6)} ({detail.item.mode})
                  </span>
                  {detail.lineage.children.map((ch) => (
                    <button key={ch.id} className="af-chip" onClick={() => setSelectedId(ch.id)}>
                      ⬇️ 衍生 {ch.id.slice(-6)}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="af-preview-box">
              <img className="af-preview-img" src={detail.dataUrl} alt={detail.item.id} />
            </div>

            <div style={{ fontSize: 12 }}>
              <div>
                <strong>提示词：</strong>
                <span style={{ color: "var(--af-text-muted)" }}>{detail.item.prompt}</span>
              </div>
              <div style={{ marginTop: 4, color: "var(--af-text-muted)", fontSize: 11.5 }}>
                引擎: {detail.item.provider} · 底模: {detail.item.baseModel} · 尺寸: {detail.item.width}×
                {detail.item.height} · 步数: {detail.item.steps} · CFG: {detail.item.cfg} · Seed: {detail.item.seed}
              </div>
              {detail.item.loras?.length > 0 && (
                <div style={{ marginTop: 3, color: "var(--af-text-muted)", fontSize: 11.5 }}>
                  挂载 LoRA: {detail.item.loras.map((l) => `${l.name}(${l.strengthModel})`).join(", ")}
                </div>
              )}
              <div style={{ marginTop: 3, color: "var(--af-text-muted)", fontSize: 11 }}>
                本地文件: <code>{detail.item.filePath}</code>
              </div>
            </div>
          </>
        ) : (
          <div style={{ padding: 24, textAlign: "center", color: "var(--af-text-muted)" }}>
            点击左侧任意缩略图查看高清大图、完整生成参数及父子版本树
          </div>
        )}
      </div>
    </div>
  );
};
