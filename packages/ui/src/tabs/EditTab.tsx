import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  IconBranch,
  IconChevron,
  IconClose,
  IconEdit,
  IconEraser,
  IconGallery,
  IconPlus,
  IconSparkle,
  IconUpload,
  IconZoomIn,
  IconZoomOut
} from "../components/Icons";
import type {
  DetailerTarget,
  DriveModelAsset,
  EditMode,
  GalleryItem,
  LoraMount,
  ProviderId,
  WorkbenchDraft,
  WorkbenchEditDraft
} from "../types";

export interface EditTransitionSeed {
  itemId: string;
  dataUrl: string;
  fromRect: { top: number; left: number; width: number; height: number };
}

interface DetailerUiPreset {
  target: DetailerTarget;
  label: string;
  hint: string;
  denoise: number;
  cropFactor: number;
  maskDilation: number;
  blendFeather: number;
  mergeRegions: boolean;
  brushSize: number;
  defaultNegative: string;
}

const UI_DETAILER_PRESETS: Record<DetailerTarget, DetailerUiPreset> = {
  eyes: {
    target: "eyes",
    label: "修眼 (瞳孔/眼神)",
    hint: "自动合并双眼裁出脸部上下文并放大至 832 重绘，仅贴回眼部蒙版，避开刘海发饰且零 VAE 脸部色差。",
    denoise: 0.38,
    cropFactor: 2.2,
    maskDilation: 0,
    blendFeather: 4,
    mergeRegions: true,
    brushSize: 14,
    defaultNegative:
      "bad anatomy, extra eyes, crossed eyes, asymmetric eyes, closed eyes, blurry, deformed pupils, flat eyes, real photo, text, outline, white outline, sticker"
  },
  hands: {
    target: "hands",
    label: "修手 (五指/手势)",
    hint: "建议包住整只手掌至手腕涂抹。自动带入小臂走向并外扩指尖余量；左右分立双手默认逐只独立放大精修。",
    denoise: 0.62,
    cropFactor: 2.6,
    maskDilation: 8,
    blendFeather: 10,
    mergeRegions: false,
    brushSize: 32,
    defaultNegative:
      "bad hands, mutated hands, poorly drawn hands, extra fingers, missing fingers, fused fingers, too many fingers, six fingers, twisted wrist, bad anatomy, deformed, blurry, jpeg artifacts, outline, white outline, sticker"
  },
  custom: {
    target: "custom",
    label: "通用细节 (关节/配饰)",
    hint: "适合局部关节折角、脚掌、发饰或服装纹理的小范围超分重绘与像素级零损回贴。",
    denoise: 0.52,
    cropFactor: 2.4,
    maskDilation: 4,
    blendFeather: 8,
    mergeRegions: true,
    brushSize: 24,
    defaultNegative:
      "worst quality, low quality, score_1, score_2, score_3, bad anatomy, deformed, disfigured, blurry, jpeg artifacts, outline, white outline, sticker"
  }
};

const HEAD_TAG_RE =
  /\b(eye|eyes|iris|irises|pupil|pupils|eyelash|eyelashes|eyebrow|eyebrows|hair|bangs|twintails|ponytail|braid|smile|mouth|lips|teeth|blush|face|facial|looking at viewer|head tilt|tilted head|hair ornament|hat|headwear|earrings)\b/i;

/**
 * 基于当前原图元数据一键提炼局部精修提示词（修手时自动剥离五官与发型词，杜绝高 denoise 在手部生成头发/眼睛）
 */
function buildLocalTargetPrompt(source: GalleryItem, target: DetailerTarget): string {
  const rawTokens = (source.prompt || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  const ratingMatch = (source.prompt || "").match(/\b(safe|sensitive|nsfw|explicit)\b/i);
  const ratingToken = source.rating || (ratingMatch ? ratingMatch[1].toLowerCase() : "safe");

  const inferredTriggers = (source.loras || [])
    .map((l) => l.name.replace(/\.safetensors$/i, "").split(/[_-]/)[0]?.toLowerCase())
    .filter((t): t is string => Boolean(t && t.length >= 3 && t !== "anima"));

  const subjectToken =
    rawTokens.find((t) => /^(1girl|1boy|2girls|multiple girls)$/i.test(t)) || "1girl";
  const presentTriggers = rawTokens.filter((t) =>
    inferredTriggers.some((trig) => t.toLowerCase() === trig)
  );
  const activeTriggers = presentTriggers.length > 0 ? presentTriggers : inferredTriggers.slice(0, 1);

  if (target === "eyes") {
    const viewToken =
      rawTokens.find((t) => /\b(front view|profile|side view|head tilt|tilted head)\b/i.test(t)) ||
      "front view";
    const keptHead = rawTokens
      .filter(
        (t) =>
          !/^(masterpiece|best quality|score_\d+|safe|sensitive|nsfw|explicit|1girl|1boy|solo)$/i.test(
            t
          ) &&
          !activeTriggers.includes(t) &&
          /\b(hair|eyes|iris|pupil|eyelash|smile|looking at viewer|ornament)\b/i.test(t)
      )
      .slice(0, 5);

    return Array.from(
      new Set(
        [
          "masterpiece",
          "best quality",
          "score_7",
          "safe",
          ...activeTriggers,
          subjectToken,
          "solo",
          ...keptHead,
          "detailed eyes",
          "detailed irises",
          "clear pupils",
          "delicate eyelashes",
          "anime illustration",
          viewToken
        ].filter(Boolean)
      )
    ).join(", ");
  }

  if (target === "hands") {
    const garmentTokens = rawTokens
      .filter(
        (t) =>
          !/^(masterpiece|best quality|score_\d+|safe|sensitive|nsfw|explicit|1girl|1boy|solo|anime illustration)$/i.test(
            t
          ) &&
          !activeTriggers.includes(t) &&
          !HEAD_TAG_RE.test(t) &&
          /\b(sleeve|sleeves|dress|shirt|gloves|jacket|skirt|holding|hand|hands|arm|arms|wrist)\b/i.test(
            t
          )
      )
      .slice(0, 4);

    return Array.from(
      new Set(
        [
          "masterpiece",
          "best quality",
          "score_7",
          ratingToken,
          ...activeTriggers,
          subjectToken,
          "close-up of hand",
          "five fingers",
          "slender fingers",
          "natural hand pose",
          "delicate fingernails",
          ...garmentTokens,
          "clean lineart",
          "anime illustration"
        ].filter(Boolean)
      )
    ).join(", ");
  }

  return source.prompt || `masterpiece, best quality, score_7, ${ratingToken}, ${subjectToken}`;
}

interface Props {
  gallery: GalleryItem[];
  availableLoras?: DriveModelAsset[];
  thumbMap: Record<string, string>;
  selectedSource: GalleryItem | null;
  initialSourceUrl?: string | null;
  transitionSeed: EditTransitionSeed | null;
  draftState?: WorkbenchDraft | null;
  sessionCacheRef?: React.MutableRefObject<WorkbenchEditDraft | null>;
  busy: boolean;
  jobProgress?: {
    active: boolean;
    determinate: boolean;
    percent: number | null;
    label: string;
  };
  canSendMessage: boolean;
  onTransitionComplete: () => void;
  onSelectSource: (item: GalleryItem) => void;
  onUploadLocalFiles: (files: FileList | File[]) => Promise<GalleryItem | null>;
  onSyncDriveSamples: () => Promise<void>;
  onLoadImageDataUrl: (id: string) => Promise<string | null>;
  onSubmitEdit: (payload: Record<string, unknown>) => Promise<GalleryItem | null>;
  onAskAgentNativeEdit: (source: GalleryItem, instruction: string) => void;
}

export const EditTab: React.FC<Props> = ({
  gallery,
  availableLoras = [],
  thumbMap,
  selectedSource,
  initialSourceUrl,
  transitionSeed,
  draftState,
  sessionCacheRef,
  busy,
  jobProgress,
  canSendMessage,
  onTransitionComplete,
  onSelectSource,
  onUploadLocalFiles,
  onSyncDriveSamples,
  onLoadImageDataUrl,
  onSubmitEdit,
  onAskAgentNativeEdit
}) => {
  const activeSource = selectedSource;
  const seedEdit = sessionCacheRef?.current || draftState?.edit;
  const initTarget: DetailerTarget = seedEdit?.detailerTarget || "eyes";
  const initPreset = UI_DETAILER_PRESETS[initTarget];

  const [sourceUrl, setSourceUrl] = useState<string | null>(
    transitionSeed?.dataUrl || initialSourceUrl || (activeSource ? thumbMap[activeSource.id] || null : null)
  );
  const [editMode, setEditMode] = useState<EditMode>(() => seedEdit?.editMode || "detailer");
  const [detailerTarget, setDetailerTarget] = useState<DetailerTarget>(initTarget);
  const [provider, setProvider] = useState<ProviderId>(
    () =>
      seedEdit?.provider ||
      (seedEdit?.editMode === "semantic"
        ? canSendMessage
          ? "antigravity_native"
          : "gemini_api"
        : "colab_anima")
  );
  const [prompt, setPrompt] = useState(() => {
    if (
      seedEdit?.prompt !== undefined &&
      (!seedEdit.sourceGalleryId || !activeSource || seedEdit.sourceGalleryId === activeSource.id)
    ) {
      return seedEdit.prompt;
    }
    if (activeSource && (seedEdit?.editMode || "detailer") === "detailer") {
      return buildLocalTargetPrompt(activeSource, initTarget);
    }
    return activeSource?.prompt || "";
  });
  const [negativePrompt, setNegativePrompt] = useState<string>(
    () => seedEdit?.negativePrompt ?? initPreset.defaultNegative
  );
  const [denoise, setDenoise] = useState(() =>
    seedEdit?.denoise ?? ((seedEdit?.editMode || "detailer") === "detailer" ? initPreset.denoise : 0.65)
  );
  const [cropFactor, setCropFactor] = useState(() => seedEdit?.cropFactor ?? initPreset.cropFactor);
  const [maskDilation, setMaskDilation] = useState(
    () => seedEdit?.maskDilation ?? initPreset.maskDilation
  );
  const [blendFeather, setBlendFeather] = useState(
    () => seedEdit?.blendFeather ?? initPreset.blendFeather
  );
  const [mergeRegions, setMergeRegions] = useState(
    () => seedEdit?.mergeRegions ?? initPreset.mergeRegions
  );
  const [showAdv, setShowAdv] = useState(false);

  const [brushSize, setBrushSize] = useState(() =>
    (seedEdit?.editMode || "detailer") === "detailer" ? initPreset.brushSize : 36
  );
  const [isEraser, setIsEraser] = useState(false);
  const [canvasZoom2x, setCanvasZoom2x] = useState(false);
  const [hasMaskStrokes, setHasMaskStrokes] = useState(false);
  const [resultItem, setResultItem] = useState<GalleryItem | null>(null);
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [showPicker, setShowPicker] = useState(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [editLoras, setEditLoras] = useState<LoraMount[]>(() => activeSource?.loras || []);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const appliedRevisionRef = useRef<number>(draftState?.revision || 0);
  const prevSourceIdRef = useRef<string | null>(activeSource?.id || null);

  useEffect(() => {
    const onPaste = (ev: ClipboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT")) return;
      const items = ev.clipboardData?.items;
      if (!items) return;
      const imgFiles: File[] = [];
      for (const it of Array.from(items)) {
        if (it.type.startsWith("image/")) {
          const f = it.getAsFile();
          if (f) imgFiles.push(f);
        }
      }
      if (imgFiles.length > 0) {
        ev.preventDefault();
        onUploadLocalFiles(imgFiles);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [onUploadLocalFiles]);

  useEffect(() => {
    if (!sessionCacheRef) return;
    sessionCacheRef.current = {
      sourceGalleryId: activeSource?.id,
      editMode,
      detailerTarget,
      provider,
      prompt,
      negativePrompt,
      denoise,
      cropFactor,
      maskDilation,
      blendFeather,
      mergeRegions
    };
  }, [
    sessionCacheRef,
    activeSource?.id,
    editMode,
    detailerTarget,
    provider,
    prompt,
    negativePrompt,
    denoise,
    cropFactor,
    maskDilation,
    blendFeather,
    mergeRegions
  ]);

  useEffect(() => {
    if (!draftState || draftState.revision <= appliedRevisionRef.current) return;
    appliedRevisionRef.current = draftState.revision;

    if (!draftState.merge) {
      const defPreset = UI_DETAILER_PRESETS.eyes;
      setEditMode("detailer");
      setDetailerTarget("eyes");
      setProvider("colab_anima");
      setDenoise(defPreset.denoise);
      setCropFactor(defPreset.cropFactor);
      setMaskDilation(defPreset.maskDilation);
      setBlendFeather(defPreset.blendFeather);
      setMergeRegions(defPreset.mergeRegions);
      setNegativePrompt(defPreset.defaultNegative);
      if (activeSource) setPrompt(buildLocalTargetPrompt(activeSource, "eyes"));
    }

    const e = draftState.edit;
    if (!e) return;
    if (e.detailerTarget !== undefined) {
      const tp = UI_DETAILER_PRESETS[e.detailerTarget];
      setDetailerTarget(e.detailerTarget);
      setBrushSize(tp.brushSize);
    }
    if (e.editMode !== undefined) {
      setEditMode(e.editMode);
      if (!e.provider) {
        setProvider(
          e.editMode === "semantic"
            ? canSendMessage
              ? "antigravity_native"
              : "gemini_api"
            : "colab_anima"
        );
      }
    }
    if (e.provider !== undefined) setProvider(e.provider);
    if (e.denoise !== undefined) setDenoise(e.denoise);
    if (e.prompt !== undefined) setPrompt(e.prompt);
    if (e.negativePrompt !== undefined) setNegativePrompt(e.negativePrompt);
    if (e.cropFactor !== undefined) setCropFactor(e.cropFactor);
    if (e.maskDilation !== undefined) setMaskDilation(e.maskDilation);
    if (e.blendFeather !== undefined) setBlendFeather(e.blendFeather);
    if (e.mergeRegions !== undefined) setMergeRegions(e.mergeRegions);
  }, [draftState?.revision, canSendMessage]);

  // 原图跨页平滑缩放位移转场状态
  const stageBoxRef = useRef<HTMLDivElement | null>(null);
  const targetImgRef = useRef<HTMLImageElement | null>(null);
  const [flyRect, setFlyRect] = useState<{
    top: number;
    left: number;
    width: number;
    height: number;
  } | null>(transitionSeed ? transitionSeed.fromRect : null);
  const [isTransitioning, setIsTransitioning] = useState<boolean>(Boolean(transitionSeed));

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const lastPtRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!activeSource) {
      prevSourceIdRef.current = null;
      setSourceUrl(null);
      return;
    }
    const sourceChanged = prevSourceIdRef.current !== activeSource.id;
    prevSourceIdRef.current = activeSource.id;

    if (sourceChanged) {
      setEditLoras(activeSource.loras || []);
      const pendingDraftPrompt =
        draftState?.edit?.prompt !== undefined &&
        (!draftState.edit.sourceGalleryId || draftState.edit.sourceGalleryId === activeSource.id)
          ? draftState.edit.prompt
          : sessionCacheRef?.current?.sourceGalleryId === activeSource.id &&
              sessionCacheRef.current.prompt !== undefined
            ? sessionCacheRef.current.prompt
            : undefined;
      if (pendingDraftPrompt !== undefined) {
        setPrompt(pendingDraftPrompt);
      } else if (editMode === "detailer") {
        setPrompt(buildLocalTargetPrompt(activeSource, detailerTarget));
      } else {
        setPrompt(activeSource.prompt);
      }
    }
    setResultItem(null);
    setResultUrl(null);
    clearMask();

    const cached =
      (transitionSeed?.itemId === activeSource.id ? transitionSeed.dataUrl : null) ||
      (initialSourceUrl && selectedSource?.id === activeSource.id ? initialSourceUrl : null) ||
      thumbMap[activeSource.id] ||
      null;

    if (cached) {
      setSourceUrl(cached);
    }

    onLoadImageDataUrl(activeSource.id).then((url) => {
      if (!cancelled && url) {
        setSourceUrl(url);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeSource?.id]);

  // 驱动共享原图从创作画布当前位置平滑缩小并移动到改图页上方原图区域
  useLayoutEffect(() => {
    if (!transitionSeed) {
      setIsTransitioning(false);
      setFlyRect(null);
      return;
    }

    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (reducedMotion) {
      setIsTransitioning(false);
      setFlyRect(null);
      onTransitionComplete();
      return;
    }

    setIsTransitioning(true);
    setFlyRect(transitionSeed.fromRect);

    const moveTimer = setTimeout(() => {
      const el = targetImgRef.current || stageBoxRef.current;
      if (el) {
        const rect = el.getBoundingClientRect();
        const fallbackRect = stageBoxRef.current?.getBoundingClientRect();
        const validRect = rect.width > 10 && rect.height > 10 ? rect : fallbackRect;
        if (validRect && validRect.width > 10 && validRect.height > 10) {
          setFlyRect({
            top: validRect.top,
            left: validRect.left,
            width: validRect.width,
            height: validRect.height
          });
        }
      }
    }, 20);

    const doneTimer = setTimeout(() => {
      setIsTransitioning(false);
      setFlyRect(null);
      onTransitionComplete();
    }, 370);

    return () => {
      clearTimeout(moveTimer);
      clearTimeout(doneTimer);
    };
  }, [transitionSeed]);

  const clearMask = () => {
    const c = canvasRef.current;
    if (!c) return;
    const ctx = c.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, c.width, c.height);
    }
    lastPtRef.current = null;
    setHasMaskStrokes(false);
  };

  const applyDetailerPreset = (target: DetailerTarget, alsoRewritePrompt = true) => {
    const p = UI_DETAILER_PRESETS[target];
    setDetailerTarget(target);
    setDenoise(p.denoise);
    setCropFactor(p.cropFactor);
    setMaskDilation(p.maskDilation);
    setBlendFeather(p.blendFeather);
    setMergeRegions(p.mergeRegions);
    setBrushSize(p.brushSize);
    setNegativePrompt(p.defaultNegative);
    if (alsoRewritePrompt && activeSource) {
      setPrompt(buildLocalTargetPrompt(activeSource, target));
    }
  };

  const getCanvasCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = canvasRef.current!;
    const rect = c.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * c.width,
      y: ((e.clientY - rect.top) / rect.height) * c.height
    };
  };

  /**
   * 连续圆头平滑笔画绘制（避免快速滑动指针时产生断续圆点）
   */
  const paintStroke = (e: React.PointerEvent<HTMLCanvasElement>, isStart = false) => {
    if (!drawingRef.current || !canvasRef.current) return;
    const c = canvasRef.current;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const pt = getCanvasCoords(e);
    const prev = isStart ? null : lastPtRef.current;

    ctx.save();
    ctx.globalCompositeOperation = isEraser ? "destination-out" : "source-over";
    ctx.fillStyle = "#7dadcf";
    ctx.strokeStyle = "#7dadcf";
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = brushSize * 2;

    if (prev) {
      ctx.beginPath();
      ctx.moveTo(prev.x, prev.y);
      ctx.lineTo(pt.x, pt.y);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, brushSize, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    lastPtRef.current = pt;
    if (!isEraser) {
      setHasMaskStrokes(true);
    }
  };

  /**
   * 将浅雾蓝可视遮罩画布导出为标准黑底白斑 PNG（白色 R=255 代表重绘区，黑色 R=0 代表保留区）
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

  const isCanvasMaskMode = editMode === "detailer" || editMode === "inpaint";

  const handleRunEdit = async () => {
    if (!activeSource) return;
    if (editMode === "semantic" && provider === "antigravity_native") {
      onAskAgentNativeEdit(activeSource, prompt);
      return;
    }

    const maskDataUrl = isCanvasMaskMode ? exportBlackWhiteMaskDataUrl() : undefined;
    if (editMode === "detailer" && !maskDataUrl) {
      return;
    }

    const targetProvider: ProviderId = isCanvasMaskMode ? "colab_anima" : provider;
    const payload: Record<string, unknown> = {
      provider: targetProvider,
      sourceGalleryId: activeSource.id,
      editMode,
      prompt,
      maskDataUrl,
      denoise,
      ...(isCanvasMaskMode ? { loras: editLoras } : {})
    };

    if (editMode === "detailer") {
      payload.detailerTarget = detailerTarget;
      payload.negativePrompt = negativePrompt;
      payload.cropFactor = cropFactor;
      payload.maskDilation = maskDilation;
      payload.blendFeather = blendFeather;
      payload.mergeRegions = mergeRegions;
    } else if (editMode === "inpaint" && negativePrompt.trim()) {
      payload.negativePrompt = negativePrompt;
    }

    const created = await onSubmitEdit(payload);
    if (created) {
      setResultItem(created);
      const url = await onLoadImageDataUrl(created.id);
      setResultUrl(url);
    }
  };

  const hiddenFileInput = (
    <input
      ref={fileInputRef}
      type="file"
      accept="image/png,image/jpeg,image/webp"
      style={{ display: "none" }}
      onChange={(e) => {
        if (e.target.files && e.target.files.length > 0) {
          onUploadLocalFiles(e.target.files);
          e.target.value = "";
        }
      }}
    />
  );

  const handleDropEvents = {
    onDragOver: (e: React.DragEvent<HTMLDivElement>) => {
      if (e.dataTransfer?.types?.includes("Files")) {
        e.preventDefault();
        if (!isDraggingFile) setIsDraggingFile(true);
      }
    },
    onDragLeave: (e: React.DragEvent<HTMLDivElement>) => {
      if (e.currentTarget === e.target) {
        setIsDraggingFile(false);
      }
    },
    onDrop: (e: React.DragEvent<HTMLDivElement>) => {
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        e.preventDefault();
        setIsDraggingFile(false);
        onUploadLocalFiles(e.dataTransfer.files);
      }
    }
  };

  // 没有预览作品时：提供清晰安静的选图与本地上传入口
  if (!activeSource) {
    return (
      <div
        className="af-edit-layout"
        style={{
          alignItems: "center",
          justifyContent: "center",
          padding: 28,
          outline: isDraggingFile ? "2px dashed var(--af-accent)" : undefined,
          outlineOffset: -10
        }}
        {...handleDropEvents}
      >
        {hiddenFileInput}
        <div style={{ maxWidth: 640, width: "100%", display: "flex", flexDirection: "column", gap: 16 }}>
          <div style={{ textAlign: "center", display: "flex", flexDirection: "column", gap: 10, alignItems: "center" }}>
            <IconGallery size={30} />
            <div style={{ fontSize: 14, fontWeight: 600 }}>上传本地图片或选择画廊作品开始改图</div>
            <div style={{ fontSize: 12, color: "var(--af-text-muted)" }}>
              支持上传本机 PNG / JPG / WebP（也支持直接拖拽文件到此处，或按 Ctrl/⌘+V 粘贴剪贴板图片；ComfyUI 生成的 PNG 将自动还原提示词与 LoRA 参数）。
            </div>
            <div className="af-row" style={{ gap: 8, justifyContent: "center" }}>
              <button
                type="button"
                className="af-btn primary"
                disabled={busy}
                onClick={() => fileInputRef.current?.click()}
              >
                <IconUpload size={14} />
                <span>上传本地图片改图</span>
              </button>
              {gallery.length === 0 && (
                <button type="button" className="af-btn" disabled={busy} onClick={onSyncDriveSamples}>
                  同步云盘历史作品
                </button>
              )}
            </div>
          </div>

          {gallery.length > 0 && (
            <div className="af-gallery-grid">
              {gallery.slice(0, 12).map((item) => (
                <div
                  key={item.id}
                  className="af-thumb-card"
                  onClick={() => onSelectSource(item)}
                >
                  <div className="af-thumb-img-wrap">
                    {thumbMap[item.id] ? (
                      <img src={thumbMap[item.id]} alt={item.id} />
                    ) : (
                      <span style={{ fontSize: 11, color: "var(--af-text-subtle)" }}>{item.id}</span>
                    )}
                  </div>
                  <div className="af-thumb-meta">
                    <span>{item.width}×{item.height}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  const activePreset = UI_DETAILER_PRESETS[detailerTarget];
  const isAdvModified =
    editMode === "detailer" &&
    (Math.abs(cropFactor - activePreset.cropFactor) > 0.01 ||
      maskDilation !== activePreset.maskDilation ||
      blendFeather !== activePreset.blendFeather ||
      mergeRegions !== activePreset.mergeRegions ||
      negativePrompt.trim() !== activePreset.defaultNegative);

  const stageElement = (
    <div
      ref={stageBoxRef}
      className={`af-canvas-stage ${canvasZoom2x && isCanvasMaskMode ? "is-zoomed" : ""}`}
      style={
        canvasZoom2x && isCanvasMaskMode
          ? undefined
          : {
              aspectRatio: `${activeSource.width || 832} / ${activeSource.height || 1216}`
            }
      }
    >
      {sourceUrl ? (
        <>
          <img
            ref={targetImgRef}
            src={sourceUrl}
            alt="source"
            style={{ opacity: isTransitioning ? 0 : 1 }}
          />
          {isCanvasMaskMode && !isTransitioning && (
            <canvas
              ref={canvasRef}
              width={activeSource.width || 832}
              height={activeSource.height || 1216}
              className="af-mask-canvas"
              onPointerDown={(e) => {
                drawingRef.current = true;
                lastPtRef.current = null;
                (e.target as HTMLElement).setPointerCapture(e.pointerId);
                paintStroke(e, true);
              }}
              onPointerMove={(e) => paintStroke(e, false)}
              onPointerUp={() => {
                drawingRef.current = false;
                lastPtRef.current = null;
              }}
              onPointerCancel={() => {
                drawingRef.current = false;
                lastPtRef.current = null;
              }}
            />
          )}
        </>
      ) : (
        <div style={{ padding: "80px 40px", color: "var(--af-text-subtle)" }}>加载原图中...</div>
      )}
    </div>
  );

  return (
    <div
      className="af-edit-layout"
      style={
        isDraggingFile
          ? { outline: "2px dashed var(--af-accent)", outlineOffset: -6 }
          : undefined
      }
      {...handleDropEvents}
    >
      {hiddenFileInput}
      {isTransitioning && transitionSeed && flyRect && (
        <img
          src={transitionSeed.dataUrl}
          alt="transitioning artwork"
          className="af-shared-fly-img"
          style={{
            top: flyRect.top,
            left: flyRect.left,
            width: flyRect.width,
            height: flyRect.height
          }}
        />
      )}

      {/* 上方原图（及衍生结果）区域 */}
      <div className="af-edit-top-stage">
        <div className="af-edit-stage-header">
          <div className="af-row" style={{ gap: 10 }}>
            <span style={{ fontWeight: 600, fontSize: 13 }}>原图画板</span>
            <span style={{ fontSize: 11.5, color: "var(--af-text-muted)" }}>
              <IconBranch size={12} /> 源节点 {activeSource.id} ({activeSource.width} × {activeSource.height})
            </span>
          </div>

          <div className="af-row" style={{ gap: 6 }}>
            {isCanvasMaskMode && (
              <button
                type="button"
                className={`af-btn sm ${canvasZoom2x ? "primary" : ""}`}
                onClick={() => setCanvasZoom2x((z) => !z)}
                title="放大画板以便精准涂抹眼睛或指尖细节"
              >
                {canvasZoom2x ? <IconZoomOut size={13} /> : <IconZoomIn size={13} />}
                <span>{canvasZoom2x ? "1× 适屏" : "2× 精细涂抹"}</span>
              </button>
            )}
            <button
              type="button"
              className="af-btn sm"
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
              title="从本机选择任意 PNG/JPG/WebP 图片上传到画板改图（支持拖拽到画板或 Ctrl/⌘+V 粘贴）"
            >
              <IconUpload size={13} />
              <span>上传本地图片</span>
            </button>
            <button
              type="button"
              className="af-btn sm"
              onClick={() => setShowPicker(!showPicker)}
            >
              <IconGallery size={13} />
              <span>{showPicker ? "收起选图" : "更换原图"}</span>
            </button>
          </div>
        </div>

        {showPicker && gallery.length > 0 && (
          <div className="af-filmstrip" style={{ width: "100%", maxWidth: 920, borderRadius: 6, border: "1px solid var(--af-border)" }}>
            {gallery.slice(0, 24).map((g) => (
              <button
                key={g.id}
                type="button"
                className={`af-film-thumb ${g.id === activeSource.id ? "selected" : ""}`}
                onClick={() => {
                  onSelectSource(g);
                  setShowPicker(false);
                }}
              >
                {thumbMap[g.id] ? <img src={thumbMap[g.id]} alt={g.id} /> : <span>...</span>}
              </button>
            ))}
          </div>
        )}

        <div className="af-edit-comparison">
          {canvasZoom2x && isCanvasMaskMode ? (
            <div className="af-canvas-zoom-viewport">{stageElement}</div>
          ) : (
            stageElement
          )}

          {resultUrl && (
            <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
              <div className="af-canvas-stage">
                <img src={resultUrl} alt="edited result" className="af-artwork-img fade-in" />
              </div>
              {resultItem && (
                <button
                  type="button"
                  className="af-btn sm"
                  disabled={busy}
                  onClick={() => onSelectSource(resultItem)}
                  title="将本次精修后的新图载入左侧画板，继续串联精修其他部位（如修完眼睛再修手）"
                >
                  <IconBranch size={12} />
                  <span>以新图为基准继续精修 ({resultItem.id})</span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 原图落位后平滑显示的编辑控件面板 */}
      <div className={`af-edit-controls-panel ${isTransitioning ? "is-entering" : ""}`}>
        <div className="af-row" style={{ justifyContent: "space-between", gap: 10 }}>
          <div className="af-row" style={{ gap: 6 }}>
            <button
              type="button"
              className={`af-btn sm ${editMode === "detailer" ? "primary" : ""}`}
              onClick={() => {
                setEditMode("detailer");
                setProvider("colab_anima");
                const p = UI_DETAILER_PRESETS[detailerTarget];
                setDenoise(p.denoise);
                setBrushSize(p.brushSize);
              }}
            >
              <IconZoomIn size={13} />
              <span>局部放大精修 (修眼/修手)</span>
            </button>
            <button
              type="button"
              className={`af-btn sm ${editMode === "inpaint" ? "primary" : ""}`}
              onClick={() => {
                setEditMode("inpaint");
                setProvider("colab_anima");
              }}
            >
              <IconEdit size={13} />
              <span>常规涂抹重绘 (Inpaint)</span>
            </button>
            <button
              type="button"
              className={`af-btn sm ${editMode === "semantic" ? "primary" : ""}`}
              onClick={() => {
                setEditMode("semantic");
                setProvider(canSendMessage ? "antigravity_native" : "gemini_api");
              }}
            >
              <span>自然语言语义改图</span>
            </button>
          </div>

          {isCanvasMaskMode && (
            <div className="af-row" style={{ gap: 6 }}>
              <button
                type="button"
                className={`af-chip ${!isEraser ? "active" : ""}`}
                onClick={() => setIsEraser(false)}
              >
                <IconEdit size={12} />
                <span>涂抹遮罩</span>
              </button>
              <button
                type="button"
                className={`af-chip ${isEraser ? "active" : ""}`}
                onClick={() => setIsEraser(true)}
              >
                <IconEraser size={12} />
                <span>橡皮擦</span>
              </button>
              <label className="af-row" style={{ fontSize: 11.5, color: "var(--af-text-muted)", flexWrap: "nowrap" }}>
                <span>笔刷 {brushSize}</span>
                <input
                  type="range"
                  className="af-range"
                  style={{ width: 88 }}
                  min={4}
                  max={90}
                  value={brushSize}
                  onChange={(e) => setBrushSize(Number(e.target.value))}
                />
              </label>
              {hasMaskStrokes && (
                <button type="button" className="af-chip" onClick={clearMask}>
                  <IconClose size={11} />
                  <span>清空遮罩</span>
                </button>
              )}
            </div>
          )}
        </div>

        {editMode === "detailer" && (
          <div className="af-detailer-bar">
            <div className="af-row" style={{ gap: 6 }}>
              <span style={{ fontSize: 11.5, color: "var(--af-text-muted)", marginRight: 2 }}>
                精修部位
              </span>
              {(["eyes", "hands", "custom"] as DetailerTarget[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`af-chip ${detailerTarget === t ? "active" : ""}`}
                  onClick={() => applyDetailerPreset(t, true)}
                >
                  <span>{UI_DETAILER_PRESETS[t].label}</span>
                </button>
              ))}
            </div>

            <button
              type="button"
              className="af-btn sm"
              onClick={() => {
                setPrompt(buildLocalTargetPrompt(activeSource, detailerTarget));
                setNegativePrompt(activePreset.defaultNegative);
              }}
              title="基于原图 LoRA 触发词自动生成该部位精修提示词（修手时自动剥离五官与发型标签）"
            >
              <IconSparkle size={12} />
              <span>套用部位提示词</span>
            </button>

            <div style={{ width: "100%", fontSize: 11.5, color: "var(--af-text-subtle)" }}>
              {activePreset.hint}
            </div>
          </div>
        )}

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
              <option value="openai_image">OpenAI GPT Image (BYOK)</option>
            </select>
          </div>
        )}

        {isCanvasMaskMode && availableLoras.length > 0 && (
          <div className="af-row" style={{ gap: 8, flexWrap: "wrap", fontSize: 12 }}>
            <span style={{ color: "var(--af-text-muted)", fontSize: 11.5 }}>挂载角色 LoRA：</span>
            {editLoras.map((slot, idx) => (
              <div
                key={`${slot.name}-${idx}`}
                className="af-row"
                style={{
                  gap: 6,
                  padding: "3px 8px",
                  borderRadius: 6,
                  background: "var(--af-bg-elevated)",
                  border: "1px solid var(--af-border)"
                }}
              >
                <select
                  className="af-select"
                  style={{ height: 24, fontSize: 11.5, padding: "0 6px" }}
                  value={slot.name}
                  onChange={(e) => {
                    const next = [...editLoras];
                    next[idx] = { ...slot, name: e.target.value };
                    setEditLoras(next);
                  }}
                >
                  {availableLoras.map((l) => (
                    <option key={l.name} value={l.name}>
                      {l.name.replace(/\.safetensors$/i, "")}
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  min={0}
                  max={1.5}
                  step={0.05}
                  value={slot.strengthModel}
                  onChange={(e) => {
                    const w = Math.max(0, Math.min(1.5, Number(e.target.value) || 0));
                    const next = [...editLoras];
                    next[idx] = { ...slot, strengthModel: w, strengthClip: w };
                    setEditLoras(next);
                  }}
                  style={{
                    width: 52,
                    height: 24,
                    fontSize: 11.5,
                    background: "var(--af-bg-input)",
                    color: "var(--af-text)",
                    border: "1px solid var(--af-border)",
                    borderRadius: 4,
                    padding: "0 4px"
                  }}
                  title="LoRA 权重"
                />
                <button
                  type="button"
                  className="af-chip"
                  style={{ padding: "2px 5px" }}
                  onClick={() => setEditLoras(editLoras.filter((_, i) => i !== idx))}
                  title="移除该 LoRA"
                >
                  <IconClose size={11} />
                </button>
              </div>
            ))}
            {editLoras.length < 3 && (
              <button
                type="button"
                className="af-chip"
                onClick={() => {
                  const used = new Set(editLoras.map((l) => l.name));
                  const cand = availableLoras.find((l) => !used.has(l.name))?.name || availableLoras[0]?.name;
                  if (cand) {
                    setEditLoras([...editLoras, { name: cand, strengthModel: 0.9, strengthClip: 0.9 }]);
                  }
                }}
              >
                <IconPlus size={11} />
                <span>{editLoras.length === 0 ? "添加 LoRA" : "叠加 LoRA"}</span>
              </button>
            )}
          </div>
        )}

        <div className="af-field">
          <span className="af-label">
            {editMode === "detailer"
              ? `局部精修提示词（${detailerTarget === "hands" ? "聚焦手部解剖与相邻衣袖，避免填入五官/发型词" : "描述目标局部特征与画风"}）`
              : editMode === "inpaint"
                ? "重绘目标提示词（描述修改后的画面或涂抹区域特征）"
                : "修改指令（例如：擦除多余手臂并补齐背景，或将服装改为深灰风衣）"}
          </span>
          <textarea
            className="af-textarea"
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </div>

        {editMode === "detailer" && (
          <div className="af-edit-adv-panel">
            <button
              type="button"
              className="af-edit-adv-toggle"
              onClick={() => setShowAdv((s) => !s)}
            >
              <span className="af-row" style={{ gap: 8 }}>
                <span>精修高级参数（扩边上下文 / 外扩余量 / 零损羽化 / 负面词）</span>
                {isAdvModified && (
                  <span style={{ fontSize: 11, color: "var(--af-accent)" }}>已调整</span>
                )}
              </span>
              <IconChevron size={13} direction={showAdv ? "up" : "down"} />
            </button>

            {showAdv && (
              <div className="af-edit-adv-body">
                <div className="af-edit-adv-grid">
                  <label className="af-field">
                    <span className="af-label">
                      上下文扩边倍率 {cropFactor.toFixed(2)}×（侧脸单眼可拉至 3.5~4.0）
                    </span>
                    <input
                      type="range"
                      className="af-range"
                      min={1.5}
                      max={4.5}
                      step={0.05}
                      value={cropFactor}
                      onChange={(e) => setCropFactor(Number(e.target.value))}
                    />
                  </label>

                  <label className="af-field">
                    <span className="af-label">
                      遮罩外扩余量 {maskDilation} px（修手建议 6~12 px 留出指尖空间）
                    </span>
                    <input
                      type="range"
                      className="af-range"
                      min={0}
                      max={24}
                      step={1}
                      value={maskDilation}
                      onChange={(e) => setMaskDilation(Number(e.target.value))}
                    />
                  </label>

                  <label className="af-field">
                    <span className="af-label">
                      零损回贴羽化 {blendFeather} px（蒙版外像素 RGBA 误差恒为 0）
                    </span>
                    <input
                      type="range"
                      className="af-range"
                      min={0}
                      max={24}
                      step={1}
                      value={blendFeather}
                      onChange={(e) => setBlendFeather(Number(e.target.value))}
                    />
                  </label>
                </div>

                <label className="af-row" style={{ fontSize: 12, color: "var(--af-text)", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={mergeRegions}
                    onChange={(e) => setMergeRegions(e.target.checked)}
                  />
                  <span>
                    合并多处涂抹至同一裁片（同时修双眼或双手十指相扣时勾选；左右手分处画面两侧时取消勾选以逐手放大至 832 独立精修）
                  </span>
                </label>

                <div className="af-field">
                  <span className="af-label">局部负面提示词</span>
                  <textarea
                    className="af-textarea"
                    rows={2}
                    value={negativePrompt}
                    onChange={(e) => setNegativePrompt(e.target.value)}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {busy && jobProgress?.active && (
          <div className="af-edit-progress-wrap">
            <div className="af-row" style={{ justifyContent: "space-between", fontSize: 11.5 }}>
              <span style={{ color: "var(--af-text)" }}>{jobProgress.label || "正在执行局部重绘..."}</span>
              {typeof jobProgress.percent === "number" && (
                <span style={{ color: "var(--af-accent-strong)", fontVariantNumeric: "tabular-nums" }}>
                  {jobProgress.percent}%
                </span>
              )}
            </div>
            <div className="af-edit-progress-track">
              <div
                className="af-edit-progress-fill"
                style={{
                  width: `${typeof jobProgress.percent === "number" ? Math.max(4, jobProgress.percent) : 25}%`
                }}
              />
            </div>
          </div>
        )}

        <div className="af-row" style={{ justifyContent: "space-between" }}>
          {isCanvasMaskMode ? (
            <div className="af-row" style={{ flex: 1, maxWidth: 420, flexWrap: "nowrap" }}>
              <span style={{ fontSize: 11.5, color: "var(--af-text-muted)", whiteSpace: "nowrap" }}>
                重绘幅度 {denoise.toFixed(2)}
              </span>
              <input
                type="range"
                className="af-range"
                min={0.2}
                max={0.92}
                step={0.02}
                value={denoise}
                onChange={(e) => setDenoise(Number(e.target.value))}
              />
              <span style={{ fontSize: 11, color: "var(--af-text-subtle)", whiteSpace: "nowrap" }}>
                {editMode === "detailer"
                  ? hasMaskStrokes
                    ? "超分零损回贴就绪"
                    : "请先涂抹目标部位"
                  : hasMaskStrokes
                    ? "局部遮罩生效"
                    : "整图重绘"}
              </span>
            </div>
          ) : (
            <span style={{ fontSize: 11.5, color: "var(--af-text-subtle)" }}>
              衍生结果将自动挂载到源作品版本树下，原图完整保留
            </span>
          )}

          <button
            type="button"
            className="af-btn primary"
            disabled={busy || !prompt.trim() || (editMode === "detailer" && !hasMaskStrokes)}
            onClick={handleRunEdit}
          >
            {busy
              ? "正在生成衍生版本..."
              : editMode === "detailer"
                ? "执行局部放大精修并入库"
                : "执行改图并挂入版本树"}
          </button>
        </div>
      </div>
    </div>
  );
};
