import React, { useEffect, useRef, useState } from "react";
import {
  IconBranch,
  IconCloud,
  IconDownload,
  IconEdit,
  IconFolder,
  IconRefresh,
  IconStar,
  IconTrash,
  IconUpload
} from "../components/Icons";
import type { GalleryItem } from "../types";

interface Props {
  gallery: GalleryItem[];
  thumbMap: Record<string, string>;
  busy: boolean;
  onUploadLocalFiles: (files: FileList | File[]) => Promise<GalleryItem | null>;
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
  thumbMap,
  busy,
  onUploadLocalFiles,
  onFetchDetail,
  onGalleryAction,
  onReuseParams,
  onLocalFileAction,
  onSendToEdit
}) => {
  const [onlyFav, setOnlyFav] = useState(false);
  const [selectedId, setSelectedId] = useState<string>(gallery[0]?.id || "");
  const [localThumbs, setLocalThumbs] = useState<Record<string, string>>(thumbMap);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [detail, setDetail] = useState<{
    item: GalleryItem;
    dataUrl: string;
    lineage: { ancestors: GalleryItem[]; children: GalleryItem[] };
  } | null>(null);

  useEffect(() => {
    setLocalThumbs((prev) => ({ ...prev, ...thumbMap }));
  }, [thumbMap]);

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
        setLocalThumbs((prev) => ({ ...prev, [res.item.id]: res.dataUrl }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  useEffect(() => {
    let cancelled = false;
    const loadMissing = async () => {
      for (const item of visibleList.slice(0, 14)) {
        if (cancelled || localThumbs[item.id]) continue;
        const res = await onFetchDetail(item.id);
        if (!cancelled && res) {
          setLocalThumbs((prev) => ({ ...prev, [item.id]: res.dataUrl }));
        }
      }
    };
    loadMissing();
    return () => {
      cancelled = true;
    };
  }, [visibleList.map((x) => x.id).join(",")]);

  return (
    <div
      className="af-pane-split"
      style={
        isDraggingFile
          ? { outline: "2px dashed var(--af-accent)", outlineOffset: -6 }
          : undefined
      }
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
          e.preventDefault();
          if (!isDraggingFile) setIsDraggingFile(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDraggingFile(false);
      }}
      onDrop={async (e) => {
        if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
          e.preventDefault();
          setIsDraggingFile(false);
          const item = await onUploadLocalFiles(e.dataTransfer.files);
          if (item) setSelectedId(item.id);
        }
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        multiple
        style={{ display: "none" }}
        onChange={async (e) => {
          if (e.target.files && e.target.files.length > 0) {
            const files = e.target.files;
            const item = await onUploadLocalFiles(files);
            if (item) setSelectedId(item.id);
            e.target.value = "";
          }
        }}
      />
      <div className="af-pane-col">
        <div className="af-pane-title">
          <span>作品画廊 ({visibleList.length})</span>
          <div className="af-row">
            <label className="af-row" style={{ fontSize: 11.5, color: "var(--af-text-muted)", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={onlyFav}
                onChange={(e) => setOnlyFav(e.target.checked)}
                style={{ accentColor: "var(--af-accent)" }}
              />
              <span>仅看收藏</span>
            </label>
            <button
              type="button"
              className="af-btn sm"
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
              title="从本机上传 PNG / JPG / WebP 图片归档至画廊（支持多选与直接拖拽文件进入画廊）"
            >
              <IconUpload size={13} />
              <span>上传本地图片</span>
            </button>
            <button
              type="button"
              className="af-btn sm"
              disabled={busy}
              onClick={() => onGalleryAction("sync_drive_samples")}
              title="从本机已挂载的 Google Drive 导入历史 Anima 出图"
            >
              <IconCloud size={13} />
              <span>导入云盘样图</span>
            </button>
          </div>
        </div>

        {visibleList.length === 0 ? (
          <div style={{ padding: 32, textAlign: "center", color: "var(--af-text-subtle)" }}>
            暂无作品。可点击右上角导入云盘样图，或在创作页生成新作品。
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
                  {localThumbs[item.id] ? (
                    <img src={localThumbs[item.id]} alt={item.id} />
                  ) : (
                    <span style={{ fontSize: 11, color: "var(--af-text-subtle)" }}>载入中...</span>
                  )}
                </div>
                <div className="af-thumb-meta">
                  {item.favorite && <IconStar size={11} filled />}
                  {item.parentId && <IconBranch size={11} />}
                  <span className="af-truncate">{item.prompt}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="af-pane-col">
        <div className="af-pane-title">
          <span>作品详情与版本演进</span>
          {detail && (
            <div className="af-row" style={{ gap: 6 }}>
              <button
                type="button"
                className="af-btn sm"
                onClick={() => onGalleryAction("toggle_favorite", detail.item.id)}
              >
                <IconStar size={13} filled={detail.item.favorite} />
                <span>{detail.item.favorite ? "已收藏" : "收藏"}</span>
              </button>
              <button
                type="button"
                className="af-btn sm"
                onClick={() => onLocalFileAction("save_to_downloads", detail.item.id)}
                title="保存至本机 Downloads 下载文件夹"
              >
                <IconDownload size={13} />
                <span>下载</span>
              </button>
              <button
                type="button"
                className="af-btn sm"
                onClick={() => onLocalFileAction("reveal", detail.item.id)}
                title="在文件资源管理器中定位"
              >
                <IconFolder size={13} />
              </button>
              <button type="button" className="af-btn sm" onClick={() => onReuseParams(detail.item)}>
                <IconRefresh size={12} />
                <span>复用参数</span>
              </button>
              <button type="button" className="af-btn sm primary" onClick={() => onSendToEdit(detail.item)}>
                <IconEdit size={13} />
                <span>改图</span>
              </button>
              <button
                type="button"
                className="af-btn sm danger"
                onClick={() => {
                  onGalleryAction("delete", detail.item.id);
                  setSelectedId("");
                }}
                title="删除作品"
              >
                <IconTrash size={13} />
              </button>
            </div>
          )}
        </div>

        {detail ? (
          <>
            {(detail.lineage.ancestors.length > 0 || detail.lineage.children.length > 0) && (
              <div className="af-alert info">
                <div style={{ fontWeight: 600, marginBottom: 6, display: "flex", alignItems: "center", gap: 6 }}>
                  <IconBranch size={13} />
                  <span>版本演进树（点击切换对比）</span>
                </div>
                <div className="af-row">
                  {detail.lineage.ancestors.map((anc) => (
                    <button key={anc.id} type="button" className="af-chip" onClick={() => setSelectedId(anc.id)}>
                      父节点 {anc.id.slice(-6)}
                    </button>
                  ))}
                  <span className="af-adv-badge">
                    当前 {detail.item.id.slice(-6)} ({detail.item.mode})
                  </span>
                  {detail.lineage.children.map((ch) => (
                    <button key={ch.id} type="button" className="af-chip" onClick={() => setSelectedId(ch.id)}>
                      衍生 {ch.id.slice(-6)}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="af-preview-box" style={{ flex: 1 }}>
              <img className="af-preview-img" src={detail.dataUrl} alt={detail.item.id} />
            </div>

            <div style={{ fontSize: 12, display: "flex", flexDirection: "column", gap: 5 }}>
              <div>
                <span style={{ color: "var(--af-text)", fontWeight: 500 }}>提示词：</span>
                <span style={{ color: "var(--af-text-muted)" }}>{detail.item.prompt}</span>
              </div>
              <div style={{ color: "var(--af-text-muted)", fontSize: 11.5 }}>
                后端: {detail.item.provider} · 底模: {detail.item.baseModel} · 尺寸: {detail.item.width} ×{" "}
                {detail.item.height} · 步数: {detail.item.steps} · CFG: {detail.item.cfg} · Seed: {detail.item.seed}
              </div>
              {detail.item.loras?.length > 0 && (
                <div style={{ color: "var(--af-text-muted)", fontSize: 11.5 }}>
                  LoRA: {detail.item.loras.map((l) => `${l.name} (${l.strengthModel})`).join(", ")}
                </div>
              )}
              <div style={{ color: "var(--af-text-subtle)", fontSize: 11 }}>
                路径: <code>{detail.item.filePath}</code>
              </div>
            </div>
          </>
        ) : (
          <div style={{ padding: 32, textAlign: "center", color: "var(--af-text-subtle)" }}>
            选择左侧任意缩略图查看原图、生成参数与版本演进关系
          </div>
        )}
      </div>
    </div>
  );
};
