import React, { useEffect, useRef, useState } from "react";
import type { GalleryItem, ProviderId } from "../types";

interface Props {
  gallery: GalleryItem[];
  selectedSource: GalleryItem | null;
  busy: boolean;
  canSendMessage: boolean;
  onSelectSource: (item: GalleryItem) => void;
  onLoadImageDataUrl: (id: string) => Promise<string | null>;
  onSubmitEdit: (payload: Record<string, unknown>) => Promise<GalleryItem | null>;
  onAskAgentNativeEdit: (source: GalleryItem, instruction: string) => void;
}

export const EditTab: React.FC<Props> = ({
  gallery,
  selectedSource,
  busy,
  canSendMessage,
  onSelectSource,
  onLoadImageDataUrl,
  onSubmitEdit,
  onAskAgentNativeEdit
}) => {
  const activeSource = selectedSource || gallery[0] || null;
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [editMode, setEditMode] = useState<"inpaint" | "semantic">("inpaint");
  const [provider, setProvider] = useState<ProviderId>("colab_anima");
  const [prompt, setPrompt] = useState("");
  const [denoise, setDenoise] = useState(0.65);
  const [brushSize, setBrushSize] = useState(36);
  const [isEraser, setIsEraser] = useState(false);
  const [hasMaskStrokes, setHasMaskStrokes] = useState(false);
  const [resultUrl, setResultUrl] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    if (!activeSource) {
      setSourceUrl(null);
      return;
    }
    setPrompt(activeSource.prompt);
    onLoadImageDataUrl(activeSource.id).then((url) => {
      if (!cancelled) {
        setSourceUrl(url);
        setResultUrl(null);
        clearMask();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeSource?.id]);

  const clearMask = () => {
    const c = canvasRef.current;
    if (!c) return;
    const ctx = c.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, c.width, c.height);
    }
    setHasMaskStrokes(false);
  };

  const getCanvasCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = canvasRef.current!;
    const rect = c.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * c.width,
      y: ((e.clientY - rect.top) / rect.height) * c.height
    };
  };

  const drawDot = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current || !canvasRef.current) return;
    const c = canvasRef.current;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const { x, y } = getCanvasCoords(e);
    ctx.save();
    ctx.globalCompositeOperation = isEraser ? "destination-out" : "source-over";
    ctx.fillStyle = "#ec4899";
    ctx.beginPath();
    ctx.arc(x, y, brushSize, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    setHasMaskStrokes(true);
  };

  /**
   * 将洋红色可视遮罩画布导出为纯净黑底白斑 PNG（白色 R=255 代表重绘区，黑色 R=0 代表保留区）
   */
  const exportBlackWhiteMaskDataUrl = (): string | undefined => {
    const c = canvasRef.current;
    if (!c || !hasMaskStrokes) return undefined;
    const srcCtx = c.getContext("2d");
    if (!srcCtx) return undefined;
    const srcData = srcCtx.getImageData(0, 0, c.width, c.height);

    const off = document.createElement("canvas");
    off.width = c.width;
    off.height = c.height;
    const octx = off.getContext("2d")!;
    const outImg = octx.createImageData(c.width, c.height);

    let anyWhite = false;
    for (let i = 0; i < srcData.data.length; i += 4) {
      const alpha = srcData.data[i + 3];
      const val = alpha > 16 ? 255 : 0;
      if (val === 255) anyWhite = true;
      outImg.data[i] = val;
      outImg.data[i + 1] = val;
      outImg.data[i + 2] = val;
      outImg.data[i + 3] = 255;
    }
    if (!anyWhite) return undefined;
    octx.putImageData(outImg, 0, 0);
    return off.toDataURL("image/png");
  };

  const handleRunEdit = async () => {
    if (!activeSource) return;
    if (editMode === "semantic" && provider === "antigravity_native") {
      onAskAgentNativeEdit(activeSource, prompt);
      return;
    }
    const targetProvider: ProviderId = editMode === "inpaint" ? "colab_anima" : provider;
    const maskDataUrl = editMode === "inpaint" ? exportBlackWhiteMaskDataUrl() : undefined;

    const created = await onSubmitEdit({
      provider: targetProvider,
      sourceGalleryId: activeSource.id,
      prompt,
      maskDataUrl,
      denoise
    });
    if (created) {
      const url = await onLoadImageDataUrl(created.id);
      setResultUrl(url);
    }
  };

  if (!activeSource) {
    return (
      <div className="af-card">
        <div>画廊中暂无作品，请先在「生图台」生成或在「画廊」导入云盘历史作品后再进行改图。</div>
      </div>
    );
  }

  return (
    <div className="af-grid-2">
      <div className="af-card">
        <div className="af-card-title">
          <span>🖌️ 原图与局部遮罩画板</span>
          <select
            className="af-select"
            style={{ width: 200 }}
            value={activeSource.id}
            onChange={(e) => {
              const hit = gallery.find((g) => g.id === e.target.value);
              if (hit) onSelectSource(hit);
            }}
          >
            {gallery.map((g) => (
              <option key={g.id} value={g.id}>
                {g.id} ({g.width}×{g.height})
              </option>
            ))}
          </select>
        </div>

        <div className="af-row">
          <button
            className={`af-btn sm ${editMode === "inpaint" ? "primary" : ""}`}
            onClick={() => {
              setEditMode("inpaint");
              setProvider("colab_anima");
            }}
          >
            🎯 局部涂抹改图 (Colab ComfyUI Inpaint)
          </button>
          <button
            className={`af-btn sm ${editMode === "semantic" ? "primary" : ""}`}
            onClick={() => {
              setEditMode("semantic");
              setProvider(canSendMessage ? "antigravity_native" : "gemini_api");
            }}
          >
            💬 语义级一键改图 (免涂抹自然语言)
          </button>
        </div>

        {editMode === "inpaint" && (
          <div className="af-row">
            <button className={`af-btn sm ${!isEraser ? "primary" : ""}`} onClick={() => setIsEraser(false)}>
              画笔涂抹
            </button>
            <button className={`af-btn sm ${isEraser ? "primary" : ""}`} onClick={() => setIsEraser(true)}>
              橡皮擦
            </button>
            <label className="af-row" style={{ fontSize: 11.5 }}>
              笔刷:
              <input
                type="range"
                min={10}
                max={90}
                value={brushSize}
                onChange={(e) => setBrushSize(Number(e.target.value))}
              />
            </label>
            <button className="af-btn sm" onClick={clearMask}>
              清空遮罩
            </button>
          </div>
        )}

        <div className="af-preview-box">
          {sourceUrl ? (
            <div className="af-canvas-stage">
              <img src={sourceUrl} alt="source" />
              {editMode === "inpaint" && (
                <canvas
                  ref={canvasRef}
                  width={activeSource.width || 832}
                  height={activeSource.height || 1216}
                  className="af-mask-canvas"
                  onPointerDown={(e) => {
                    drawingRef.current = true;
                    (e.target as HTMLElement).setPointerCapture(e.pointerId);
                    drawDot(e);
                  }}
                  onPointerMove={drawDot}
                  onPointerUp={() => {
                    drawingRef.current = false;
                  }}
                />
              )}
            </div>
          ) : (
            <div>正在加载原图...</div>
          )}
        </div>
      </div>

      <div className="af-card">
        <div className="af-card-title">
          <span>⚡ 改图指令与衍生版本结果</span>
          <span style={{ fontSize: 11, color: "var(--af-text-muted)" }}>父节点: {activeSource.id} (原图保留)</span>
        </div>

        {editMode === "semantic" && (
          <div className="af-field">
            <span className="af-label">多模态改图引擎</span>
            <select
              className="af-select"
              value={provider}
              onChange={(e) => setProvider(e.target.value as ProviderId)}
            >
              {canSendMessage && <option value="antigravity_native">Antigravity 内置 Nano Banana (联动对话)</option>}
              <option value="gemini_api">Google Gemini Image API (BYOK)</option>
              <option value="openai_image">OpenAI GPT Image /v1/images/edits (BYOK)</option>
            </select>
          </div>
        )}

        <div className="af-field">
          <span className="af-label">
            {editMode === "inpaint" ? "局部重绘目标提示词 (描述修改后的完整画面或局部特征)" : "自然语言修改指令 (如：把服装换成白色连衣裙，背景改为海边日落)"}
          </span>
          <textarea className="af-textarea" rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </div>

        {editMode === "inpaint" && (
          <div className="af-field">
            <span className="af-label">
              <span>重绘幅度 (Denoise): {denoise.toFixed(2)}</span>
              <span>{hasMaskStrokes ? "已涂抹局部遮罩" : "未涂抹遮罩（将执行整图 Img2Img）"}</span>
            </span>
            <input
              type="range"
              min={0.2}
              max={0.95}
              step={0.05}
              value={denoise}
              onChange={(e) => setDenoise(Number(e.target.value))}
            />
          </div>
        )}

        <button className="af-btn primary" disabled={busy || !prompt.trim()} onClick={handleRunEdit}>
          {busy ? "⏳ 正在生成改图新版本..." : "🚀 执行改图并挂入版本树"}
        </button>

        <div className="af-preview-box" style={{ flex: 1 }}>
          {resultUrl ? (
            <img className="af-preview-img" src={resultUrl} alt="edited" />
          ) : (
            <div style={{ color: "var(--af-text-muted)", textAlign: "center" }}>
              改图完成后在此显示衍生新版本，原图与改图会自动在「画廊」组成父子版本树
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
