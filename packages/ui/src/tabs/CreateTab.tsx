import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  IconChevron,
  IconClose,
  IconDownload,
  IconEdit,
  IconEyeOff,
  IconFolder,
  IconMaximize,
  IconMinimize,
  IconPlus,
  IconRefresh,
  IconSparkle,
  IconStudio,
  IconZoomIn,
  IconZoomOut
} from "../components/Icons";
import { LoraWeightRing } from "../components/LoraWeightRing";
import { SlideJobState, SlideToCreateBar } from "../components/SlideToCreateBar";
import type {
  AnimaRating,
  DriveModelAsset,
  GalleryItem,
  LoraMount,
  ProviderId,
  WorkbenchCreateDraft,
  WorkbenchDraft
} from "../types";

interface Props {
  defaultProvider: ProviderId;
  defaultBaseModel: string;
  baseModels: DriveModelAsset[];
  loras: DriveModelAsset[];
  gallery: GalleryItem[];
  thumbMap: Record<string, string>;
  previewItem: GalleryItem | null;
  previewDataUrl: string | null;
  fadeTick: number;
  colabConnected: boolean;
  driveMounted: boolean;
  busy: boolean;
  polishing?: boolean;
  slideJob: SlideJobState;
  canSendMessage: boolean;
  canPolishPrompt?: boolean;
  presetSeedItem?: GalleryItem | null;
  draftState?: WorkbenchDraft | null;
  sessionCacheRef?: React.MutableRefObject<WorkbenchCreateDraft | null>;
  canvasImgRef: React.RefObject<HTMLImageElement | null>;
  onSelectPreview: (item: GalleryItem) => void;
  onClearEphemeralPreview: () => void;
  onMountDrive: () => Promise<void>;
  onGenerate: (payload: Record<string, unknown>) => Promise<void>;
  onLocalFileAction: (
    action: "save_to_downloads" | "reveal",
    id: string
  ) => Promise<{ downloadPath?: string; revealedPath?: string } | null>;
  onAskAgentPrompt: (
    draftPrompt: string,
    provider: ProviderId,
    loraNames: string[],
    rating: AnimaRating
  ) => Promise<void> | void;
  onEnterEditFromCurrentPreview: () => void;
}

const QUICK_PRESETS = [
  {
    label: "通用精绘",
    prompt:
      "masterpiece, best quality, score_7, safe, 1girl, solo, silver long hair, glowing blue eyes, white sundress, straw hat, seaside cliff, summer breeze, dramatic clouds, sunlit bokeh, looking at viewer, gentle smile",
    loraHint: ""
  },
  {
    label: "蓝海晴 · 水手服",
    prompt:
      "masterpiece, best quality, score_7, safe, lanhaiqing, 1girl, solo, long hair, wavy hair, whale hair ornament, school uniform, serafuku, white sailor collar, blue neckerchief, pleated navy skirt, standing by classroom window, afternoon sunlight, cherry blossom petals, looking at viewer, gentle smile",
    loraHint: "lanhaiqing_anima_v1.safetensors"
  },
  {
    label: "蓝海晴 · 魔术师",
    prompt:
      "masterpiece, best quality, score_7, safe, lanhaiqing, 1girl, solo, long hair, wavy hair, mini top hat, whale hair ornament, magician, strapless dress, black corset, blue bowtie, black capelet, fingerless gloves, brown pantyhose, black thighhighs, floating cards, theatre stage spotlight, confident smile",
    loraHint: "lanhaiqing_anima_v1.safetensors"
  },
  {
    label: "蓝海晴 · 占星魔女",
    prompt:
      "masterpiece, best quality, score_7, safe, lanhaiqing, 1girl, solo, long hair, wavy hair, witch hat, whale hair ornament, dark blue halter dress, cleavage cutout, gold brooch, black fur shawl, black elbow gloves, holding glowing tarot cards, starry night sky",
    loraHint: "lanhaiqing_anima_v1.safetensors"
  }
];

const RATIO_PRESETS = [
  { id: "832x1216", label: "2:3", desc: "竖幅", width: 832, height: 1216, boxW: 11, boxH: 16 },
  { id: "1024x1024", label: "1:1", desc: "方幅", width: 1024, height: 1024, boxW: 14, boxH: 14 },
  { id: "1216x832", label: "3:2", desc: "横幅", width: 1216, height: 832, boxW: 16, boxH: 11 },
  { id: "768x1344", label: "9:16", desc: "长竖", width: 768, height: 1344, boxW: 10, boxH: 17 }
];

const DEFAULT_NEG =
  "worst quality, low quality, score_1, score_2, score_3, artist name, blurry, jpeg artifacts, chromatic aberration, outline, white outline, sticker, simple background, white background";

const RATING_RE = /\b(safe|sensitive|nsfw|explicit)\b/i;

function swapRatingInPrompt(raw: string, target: AnimaRating): string {
  if (RATING_RE.test(raw)) {
    return raw.replace(RATING_RE, target);
  }
  if (/score_\d+\s*,/i.test(raw)) {
    return raw.replace(/(score_\d+\s*,)/i, `$1 ${target},`);
  }
  return `${target}, ${raw}`;
}

function triggerBrowserSave(dataUrl: string, fileName: string): void {
  try {
    const a = document.createElement("a");
    a.href = dataUrl;
    a.download = fileName || `AnimaForge_${Date.now()}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } catch {
    // Webview 沙盒限制时由后端直存 Downloads 兜底
  }
}

export const CreateTab: React.FC<Props> = ({
  defaultProvider,
  defaultBaseModel,
  baseModels,
  loras,
  gallery,
  thumbMap,
  previewItem,
  previewDataUrl,
  fadeTick,
  colabConnected,
  driveMounted,
  busy,
  polishing = false,
  slideJob,
  canSendMessage,
  canPolishPrompt,
  presetSeedItem,
  draftState,
  sessionCacheRef,
  canvasImgRef,
  onSelectPreview,
  onClearEphemeralPreview,
  onMountDrive,
  onGenerate,
  onLocalFileAction,
  onAskAgentPrompt,
  onEnterEditFromCurrentPreview
}) => {
  const defaultLoras = (): LoraMount[] => {
    const hasLhq = loras.some((l) => l.name === "lanhaiqing_anima_v1.safetensors");
    return hasLhq ? [{ name: "lanhaiqing_anima_v1.safetensors", strengthModel: 0.9, strengthClip: 0.9 }] : [];
  };

  const seedDraft = sessionCacheRef?.current || draftState?.create;
  const safeInitialProvider = (cand: ProviderId): ProviderId =>
    !canSendMessage && cand === "antigravity_native" ? "colab_anima" : cand;

  const [provider, setProvider] = useState<ProviderId>(() =>
    safeInitialProvider(seedDraft?.provider || defaultProvider)
  );
  const [baseModel, setBaseModel] = useState(
    () => seedDraft?.baseModel || defaultBaseModel || "anima-aesthetic-v1.1.safetensors"
  );
  const [prompt, setPrompt] = useState(() =>
    seedDraft?.prompt !== undefined ? seedDraft.prompt : QUICK_PRESETS[1].prompt
  );
  const [negativePrompt, setNegativePrompt] = useState(() =>
    seedDraft?.negativePrompt !== undefined ? seedDraft.negativePrompt : DEFAULT_NEG
  );

  const [nsfwDirectMode, setNsfwDirectMode] = useState<boolean>(() => {
    if (seedDraft?.directDownload !== undefined) return seedDraft.directDownload;
    if (seedDraft?.rating && seedDraft.rating !== "safe") return true;
    return false;
  });
  const [nsfwRating, setNsfwRating] = useState<Exclude<AnimaRating, "safe">>(() =>
    seedDraft?.rating && seedDraft.rating !== "safe" ? seedDraft.rating : "nsfw"
  );
  const [skipGallery, setSkipGallery] = useState<boolean>(() =>
    seedDraft?.skipGallery !== undefined ? seedDraft.skipGallery : true
  );

  const [mountedLoras, setMountedLoras] = useState<LoraMount[]>(() =>
    seedDraft?.loras !== undefined ? seedDraft.loras : defaultLoras()
  );

  // 画面比例与精确分辨率双向联动
  const [width, setWidth] = useState(() => seedDraft?.width || 832);
  const [height, setHeight] = useState(() => seedDraft?.height || 1216);

  const [steps, setSteps] = useState(() => seedDraft?.steps || 32);
  const [cfg, setCfg] = useState(() => seedDraft?.cfg || 4.5);
  const [sampler, setSampler] = useState(() => seedDraft?.sampler || "er_sde");
  const [seed, setSeed] = useState(() => (seedDraft?.seed !== undefined ? seedDraft.seed : -1));

  const [advancedOpen, setAdvancedOpen] = useState(() => Boolean(seedDraft?.expandAdvanced));
  const [zoom, setZoom] = useState(1);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const filmstripRef = useRef<HTMLDivElement | null>(null);
  const appliedRevisionRef = useRef<number>(draftState?.revision || 0);

  // 实时同步当前表单至父级跨 Tab 缓存，切换画廊/炼丹再切回时不丢失用户输入或模型已填草稿
  useEffect(() => {
    if (!sessionCacheRef) return;
    sessionCacheRef.current = {
      provider,
      baseModel,
      prompt,
      negativePrompt,
      loras: mountedLoras,
      width,
      height,
      steps,
      cfg,
      sampler,
      seed,
      rating: nsfwDirectMode ? nsfwRating : "safe",
      directDownload: nsfwDirectMode,
      skipGallery,
      expandAdvanced: advancedOpen
    };
  }, [
    sessionCacheRef,
    provider,
    baseModel,
    prompt,
    negativePrompt,
    mountedLoras,
    width,
    height,
    steps,
    cfg,
    sampler,
    seed,
    nsfwDirectMode,
    nsfwRating,
    skipGallery,
    advancedOpen
  ]);

  // 监听模型通过 anima_set_workbench / open_anima_forge 写入的新版本草稿并即时回填表单
  useEffect(() => {
    if (!draftState || draftState.revision <= appliedRevisionRef.current) return;
    appliedRevisionRef.current = draftState.revision;

    const c = draftState.create;
    if (!draftState.merge) {
      const defBm = defaultBaseModel || "anima-aesthetic-v1.1.safetensors";
      const isTurbo = defBm.toLowerCase().includes("turbo");
      setProvider(defaultProvider);
      setBaseModel(defBm);
      setPrompt(QUICK_PRESETS[1].prompt);
      setNegativePrompt(DEFAULT_NEG);
      setMountedLoras(defaultLoras());
      setWidth(832);
      setHeight(1216);
      setSteps(isTurbo ? 10 : 32);
      setCfg(isTurbo ? 1.0 : 4.5);
      setSampler(isTurbo ? "euler" : "er_sde");
      setSeed(-1);
      setNsfwDirectMode(false);
      setNsfwRating("nsfw");
      setSkipGallery(true);
    }

    if (!c) return;
    if (c.provider !== undefined) setProvider(safeInitialProvider(c.provider));
    if (c.baseModel !== undefined) setBaseModel(c.baseModel);
    if (c.prompt !== undefined) setPrompt(c.prompt);
    if (c.negativePrompt !== undefined) setNegativePrompt(c.negativePrompt);
    if (c.loras !== undefined) setMountedLoras(c.loras);
    if (c.width !== undefined) setWidth(c.width);
    if (c.height !== undefined) setHeight(c.height);
    if (c.steps !== undefined) setSteps(c.steps);
    if (c.cfg !== undefined) setCfg(c.cfg);
    if (c.sampler !== undefined) setSampler(c.sampler);
    if (c.seed !== undefined) setSeed(c.seed);

    if (c.rating !== undefined && c.rating !== "safe") {
      setNsfwRating(c.rating);
      if (c.directDownload !== false) {
        setNsfwDirectMode(true);
      }
    } else if (c.rating === "safe" && c.directDownload !== true) {
      setNsfwDirectMode(false);
    }
    if (c.directDownload !== undefined) {
      setNsfwDirectMode(c.directDownload);
    }
    if (c.skipGallery !== undefined) {
      setSkipGallery(c.skipGallery);
    }
    if (c.expandAdvanced !== undefined) {
      setAdvancedOpen(c.expandAdvanced);
    }
  }, [draftState?.revision]);

  useEffect(() => {
    if (presetSeedItem) {
      setPrompt(presetSeedItem.prompt);
      if (presetSeedItem.negativePrompt) setNegativePrompt(presetSeedItem.negativePrompt);
      if (presetSeedItem.baseModel.endsWith(".safetensors")) setBaseModel(presetSeedItem.baseModel);
      if (presetSeedItem.loras) setMountedLoras(presetSeedItem.loras);
      if (presetSeedItem.width) setWidth(presetSeedItem.width);
      if (presetSeedItem.height) setHeight(presetSeedItem.height);
      setSteps(presetSeedItem.steps || 32);
      setCfg(presetSeedItem.cfg || 4.5);
      setSampler(presetSeedItem.sampler || "er_sde");
    }
  }, [presetSeedItem]);

  useEffect(() => {
    if (!fullscreenOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFullscreenOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreenOpen]);

  const toggleNsfwDirectMode = (enabled: boolean) => {
    setNsfwDirectMode(enabled);
    if (enabled) {
      if (provider !== "colab_anima") setProvider("colab_anima");
      setPrompt((prev) => swapRatingInPrompt(prev, nsfwRating));
    } else {
      setPrompt((prev) => swapRatingInPrompt(prev, "safe"));
    }
  };

  const handleRatingPick = (nextRating: Exclude<AnimaRating, "safe">) => {
    setNsfwRating(nextRating);
    if (nsfwDirectMode) {
      setPrompt((prev) => swapRatingInPrompt(prev, nextRating));
    }
  };

  const handleBaseModelChange = (val: string) => {
    setBaseModel(val);
    if (val.includes("turbo")) {
      setSteps(10);
      setCfg(1.0);
      setSampler("euler");
    } else {
      setSteps(32);
      setCfg(4.5);
      setSampler("er_sde");
    }
  };

  const matchedRatioPreset = useMemo(
    () => RATIO_PRESETS.find((r) => r.width === width && r.height === height) || null,
    [width, height]
  );

  // 判断高级选项是否存在非默认值，收起时在标题旁展示“已调整”提醒
  const isTurboModel = baseModel.includes("turbo");
  const expectedSteps = isTurboModel ? 10 : 32;
  const expectedCfg = isTurboModel ? 1.0 : 4.5;
  const expectedSampler = isTurboModel ? "euler" : "er_sde";

  const isAdvancedModified =
    negativePrompt.trim() !== DEFAULT_NEG.trim() ||
    provider !== defaultProvider ||
    nsfwDirectMode ||
    !matchedRatioPreset ||
    steps !== expectedSteps ||
    Math.abs(cfg - expectedCfg) > 0.01 ||
    sampler !== expectedSampler ||
    seed !== -1;

  const ditOptions = Array.from(
    new Set([
      "anima-aesthetic-v1.1.safetensors",
      "anima-turbo-v1.2b.safetensors",
      "anima-base-v1.0.safetensors",
      ...baseModels.filter((b) => b.category === "diffusion_models").map((b) => b.name)
    ])
  );

  const cachedSet = new Set(baseModels.map((b) => b.name));

  const addLoraSlot = () => {
    const used = new Set(mountedLoras.map((l) => l.name));
    const candidate =
      loras.find((l) => !used.has(l.name))?.name ||
      loras[0]?.name ||
      "lanhaiqing_anima_v1.safetensors";
    setMountedLoras([...mountedLoras, { name: candidate, strengthModel: 0.85, strengthClip: 0.85 }]);
  };

  const handleSlideTrigger = async () => {
    if (!prompt.trim()) return;
    if (provider === "antigravity_native" && !nsfwDirectMode) {
      await onAskAgentPrompt(
        prompt,
        "antigravity_native",
        mountedLoras.map((l) => l.name),
        "safe"
      );
      return;
    }
    const safeW = Math.max(512, Math.min(2048, Math.round(width / 64) * 64));
    const safeH = Math.max(512, Math.min(2048, Math.round(height / 64) * 64));
    await onGenerate({
      provider: nsfwDirectMode ? "colab_anima" : provider,
      prompt,
      negativePrompt,
      baseModel,
      loras: mountedLoras,
      width: safeW,
      height: safeH,
      steps,
      cfg,
      sampler,
      seed,
      rating: nsfwDirectMode ? nsfwRating : "safe",
      directDownload: nsfwDirectMode,
      skipGallery: nsfwDirectMode ? skipGallery : false
    });
  };

  const idleTrackText = nsfwDirectMode
    ? `滑动开始无痕创作 (${nsfwRating})`
    : provider === "antigravity_native"
      ? "滑动发送至对话生图"
      : "滑动开始创作";

  return (
    <div className="af-studio-split">
      {/* 左侧参数侧栏：上部独立滚动，底部固定滑动创作条 */}
      <aside className="af-param-column">
        <div className="af-param-scroll">
          {/* 1. 提示词 */}
          <section className="af-section">
            <div className="af-section-head">
              <span className="af-section-title">提示词</span>
              {(canPolishPrompt ?? canSendMessage) && (!nsfwDirectMode || !canSendMessage) && (
                <button
                  type="button"
                  className="af-chip"
                  disabled={polishing || busy || !prompt.trim()}
                  onClick={() =>
                    onAskAgentPrompt(
                      prompt,
                      provider,
                      mountedLoras.map((l) => l.name),
                      nsfwDirectMode ? nsfwRating : "safe"
                    )
                  }
                  title={
                    canSendMessage
                      ? "交由当前对话 Agent 按 Anima 规范扩写并写回工作台"
                      : "使用已配置的云端 LLM 密钥按 Anima 2B 规范润色提示词并自动填入"
                  }
                >
                  <IconSparkle size={12} />
                  <span>{polishing ? "润色中..." : "润色提示词"}</span>
                </button>
              )}
            </div>

            <textarea
              className="af-textarea"
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="输入英文标签（空格代下划线）或自然语言画面描述..."
            />

            <div className="af-row" style={{ gap: 6 }}>
              {QUICK_PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  className="af-chip"
                  onClick={() => {
                    const targetPrompt = nsfwDirectMode ? swapRatingInPrompt(p.prompt, nsfwRating) : p.prompt;
                    setPrompt(targetPrompt);
                    if (p.loraHint && loras.some((l) => l.name === p.loraHint)) {
                      setMountedLoras([{ name: p.loraHint, strengthModel: 0.9, strengthClip: 0.9 }]);
                    }
                  }}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </section>

          {/* 2. 底模 */}
          <section className="af-section">
            <div className="af-section-head">
              <span className="af-section-title">底模</span>
              <span style={{ fontSize: 11, color: "var(--af-text-subtle)" }}>
                {provider === "colab_anima" || nsfwDirectMode ? "Anima 2B" : provider}
              </span>
            </div>

            <select
              className="af-select"
              value={baseModel}
              disabled={provider !== "colab_anima" && !nsfwDirectMode}
              onChange={(e) => handleBaseModelChange(e.target.value)}
            >
              {ditOptions.map((m) => (
                <option key={m} value={m}>
                  {m.replace(".safetensors", "")} {cachedSet.has(m) ? "· 云盘已缓存" : "· 按需拉取"}
                </option>
              ))}
            </select>
          </section>

          {/* 3. LoRA 权重圆环可视化与滑杆 */}
          <section className="af-section">
            <div className="af-section-head">
              <span className="af-section-title">LoRA ({mountedLoras.length})</span>
              <button
                type="button"
                className="af-chip"
                onClick={addLoraSlot}
                disabled={provider !== "colab_anima" && !nsfwDirectMode}
              >
                <IconPlus size={12} />
                <span>添加 LoRA</span>
              </button>
            </div>

            <LoraWeightRing
              baseModel={baseModel}
              loras={mountedLoras}
              baseThumbUrl={previewDataUrl || (gallery[0] ? thumbMap[gallery[0].id] : null)}
            />

            {provider === "colab_anima" &&
              colabConnected &&
              !driveMounted &&
              mountedLoras.some((m) => loras.find((l) => l.name === m.name)?.source !== "remote_nvme") && (
              <div className="af-alert info">
                <div style={{ fontSize: 11.5 }}>
                  {mountedLoras.every((m) => {
                    const hit = loras.find((l) => l.name === m.name);
                    return hit?.source === "remote_nvme" || hit?.source === "local_drive";
                  })
                    ? "当前实例尚未挂载云端 Google Drive：直接滑动生图将从本机自动直推 LoRA，或点击「授权挂载云盘」走云端内网秒载。"
                    : "已选云盘 LoRA，当前 GPU 实例需挂载只读 Google Drive 才能读取权重。"}
                </div>
                <div className="af-row" style={{ marginTop: 6 }}>
                  <button type="button" className="af-btn sm primary" disabled={busy} onClick={onMountDrive}>
                    授权挂载云盘
                  </button>
                  <button type="button" className="af-btn sm" onClick={() => setMountedLoras([])}>
                    暂不使用 LoRA
                  </button>
                </div>
              </div>
            )}

            {mountedLoras.map((slot, idx) => (
              <div key={`${slot.name}-${idx}`} className="af-lora-slot-row">
                <div className="af-row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}>
                  <select
                    className="af-select"
                    style={{ flex: 1, padding: "5px 8px", fontSize: 12 }}
                    value={slot.name}
                    onChange={(e) => {
                      const next = [...mountedLoras];
                      next[idx] = { ...slot, name: e.target.value };
                      setMountedLoras(next);
                    }}
                  >
                    {Array.from(new Set([slot.name, ...loras.map((l) => l.name)])).map((ln) => (
                      <option key={ln} value={ln}>
                        {ln.replace(/\.safetensors$/i, "")}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="af-icon-btn"
                    title="移除该 LoRA"
                    onClick={() => setMountedLoras(mountedLoras.filter((_, i) => i !== idx))}
                  >
                    <IconClose size={13} />
                  </button>
                </div>

                <div className="af-row" style={{ flexWrap: "nowrap", gap: 10 }}>
                  <input
                    type="range"
                    className="af-range"
                    min={0}
                    max={1.5}
                    step={0.05}
                    value={slot.strengthModel}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      const next = [...mountedLoras];
                      next[idx] = { ...slot, strengthModel: v, strengthClip: v };
                      setMountedLoras(next);
                    }}
                  />
                  <input
                    type="number"
                    className="af-input"
                    style={{ width: 64, padding: "4px 6px", textAlign: "right", fontSize: 12 }}
                    min={0}
                    max={1.5}
                    step={0.05}
                    value={slot.strengthModel}
                    onChange={(e) => {
                      const v = Math.max(0, Math.min(1.5, Number(e.target.value) || 0));
                      const next = [...mountedLoras];
                      next[idx] = { ...slot, strengthModel: v, strengthClip: v };
                      setMountedLoras(next);
                    }}
                  />
                </div>
              </div>
            ))}
          </section>

          {/* 4. 画面比例（与高级选项精确分辨率实时联动） */}
          <section className="af-section">
            <div className="af-section-head">
              <span className="af-section-title">画面比例</span>
              <span style={{ fontSize: 11, color: "var(--af-text-muted)", fontVariantNumeric: "tabular-nums" }}>
                {width} × {height} {!matchedRatioPreset ? "(自定义)" : ""}
              </span>
            </div>

            <div className="af-ratio-grid">
              {RATIO_PRESETS.map((r) => {
                const isSelected = matchedRatioPreset?.id === r.id;
                return (
                  <button
                    key={r.id}
                    type="button"
                    className={`af-ratio-btn ${isSelected ? "active" : ""}`}
                    onClick={() => {
                      setWidth(r.width);
                      setHeight(r.height);
                    }}
                  >
                    <span
                      className="af-ratio-shape"
                      style={{ width: r.boxW, height: r.boxH }}
                    />
                    <span>
                      {r.label} {r.desc}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* 5. 高级选项（默认收起，收起不丢参数，有改动显示“已调整”） */}
          <div className="af-adv-box">
            <button
              type="button"
              className="af-adv-toggle"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen(!advancedOpen)}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                <IconChevron direction={advancedOpen ? "down" : "right"} size={14} />
                <span>高级选项</span>
                {isAdvancedModified && <span className="af-adv-badge">已调整</span>}
              </span>
              <span style={{ fontSize: 11, fontWeight: 400, color: "var(--af-text-subtle)" }}>
                {advancedOpen ? "收起" : "展开"}
              </span>
            </button>

            {advancedOpen && (
              <div className="af-adv-body">
                <div className="af-field">
                  <span className="af-label">负面提示词</span>
                  <textarea
                    className="af-textarea"
                    style={{ minHeight: 58 }}
                    rows={2}
                    value={negativePrompt}
                    onChange={(e) => setNegativePrompt(e.target.value)}
                  />
                </div>

                <div className="af-field">
                  <span className="af-label">绘图后端</span>
                  <select
                    className="af-select"
                    value={nsfwDirectMode ? "colab_anima" : provider}
                    disabled={nsfwDirectMode}
                    onChange={(e) => setProvider(e.target.value as ProviderId)}
                  >
                    <option value="colab_anima">Colab GPU · Anima 2B (无头 ComfyUI)</option>
                    {!nsfwDirectMode && canSendMessage && (
                      <option value="antigravity_native">Antigravity 内置 Nano Banana (联动对话)</option>
                    )}
                    {!nsfwDirectMode && <option value="gemini_api">Google Gemini Image API (BYOK)</option>}
                    {!nsfwDirectMode && <option value="openai_image">OpenAI GPT Image (BYOK)</option>}
                  </select>
                </div>

                <div className="af-row">
                  <div className="af-field" style={{ flex: 1 }}>
                    <span className="af-label">精确宽度 (px)</span>
                    <input
                      type="number"
                      className="af-input"
                      step={64}
                      min={512}
                      max={2048}
                      value={width}
                      onChange={(e) => setWidth(Number(e.target.value) || 832)}
                    />
                  </div>
                  <div className="af-field" style={{ flex: 1 }}>
                    <span className="af-label">精确高度 (px)</span>
                    <input
                      type="number"
                      className="af-input"
                      step={64}
                      min={512}
                      max={2048}
                      value={height}
                      onChange={(e) => setHeight(Number(e.target.value) || 1216)}
                    />
                  </div>
                </div>

                <div className="af-row">
                  <div className="af-field" style={{ flex: 1 }}>
                    <span className="af-label">步数 (Steps)</span>
                    <input
                      type="number"
                      className="af-input"
                      min={6}
                      max={60}
                      value={steps}
                      onChange={(e) => setSteps(Number(e.target.value))}
                    />
                  </div>
                  <div className="af-field" style={{ flex: 1 }}>
                    <span className="af-label">引导强度 (CFG)</span>
                    <input
                      type="number"
                      className="af-input"
                      step={0.5}
                      min={1}
                      max={12}
                      value={cfg}
                      onChange={(e) => setCfg(Number(e.target.value))}
                    />
                  </div>
                </div>

                <div className="af-row">
                  <div className="af-field" style={{ flex: 1.15 }}>
                    <span className="af-label">采样器</span>
                    <select className="af-select" value={sampler} onChange={(e) => setSampler(e.target.value)}>
                      <option value="er_sde">er_sde (线条锐利)</option>
                      <option value="euler_a">euler_a (柔和 2.5D)</option>
                      <option value="euler">euler (适配 Turbo)</option>
                      <option value="dpmpp_2m_sde_gpu">dpmpp_2m_sde</option>
                    </select>
                  </div>
                  <div className="af-field" style={{ flex: 1 }}>
                    <div className="af-label">
                      <span>随机种子</span>
                      {seed !== -1 && (
                        <button
                          type="button"
                          className="af-chip"
                          style={{ padding: "1px 5px" }}
                          onClick={() => setSeed(-1)}
                          title="恢复随机 (-1)"
                        >
                          <IconRefresh size={10} />
                          <span>随机</span>
                        </button>
                      )}
                    </div>
                    <input
                      type="number"
                      className="af-input"
                      value={seed}
                      onChange={(e) => setSeed(Number(e.target.value))}
                    />
                  </div>
                </div>

                {/* 收敛后的直通模式与内容分级（深灰细线 + 浅雾蓝点缀） */}
                <div className={`af-direct-box ${nsfwDirectMode ? "active" : ""}`}>
                  <label
                    className="af-row"
                    style={{ justifyContent: "space-between", cursor: "pointer", userSelect: "none" }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 500 }}>
                      <IconEyeOff size={13} />
                      <span>直通模式（跳过云盘直存本机）</span>
                    </span>
                    <input
                      type="checkbox"
                      checked={nsfwDirectMode}
                      onChange={(e) => toggleNsfwDirectMode(e.target.checked)}
                      style={{ accentColor: "var(--af-accent)", cursor: "pointer" }}
                    />
                  </label>

                  {nsfwDirectMode && (
                    <>
                      <div className="af-row" style={{ gap: 6 }}>
                        {(
                          [
                            ["sensitive", "sensitive"],
                            ["nsfw", "nsfw"],
                            ["explicit", "explicit"]
                          ] as Array<[Exclude<AnimaRating, "safe">, string]>
                        ).map(([tag, label]) => (
                          <button
                            key={tag}
                            type="button"
                            className={`af-chip ${nsfwRating === tag ? "active" : ""}`}
                            onClick={() => handleRatingPick(tag)}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <label
                        className="af-row"
                        style={{ fontSize: 11.5, color: "var(--af-text-muted)", cursor: "pointer" }}
                      >
                        <input
                          type="checkbox"
                          checked={skipGallery}
                          onChange={(e) => setSkipGallery(e.target.checked)}
                          style={{ accentColor: "var(--af-accent)" }}
                        />
                        <span>同时不写入本地画廊历史（无痕直存 Downloads）</span>
                      </label>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* 底部固定滑动创作条：不随参数滚动，不被高级选项遮挡 */}
        <div className="af-param-footer">
          <SlideToCreateBar
            disabled={!prompt.trim() || (busy && !slideJob.active)}
            idleText={idleTrackText}
            jobState={slideJob}
            onTrigger={handleSlideTrigger}
          />
        </div>
      </aside>

      {/* 右侧大画布 + 底部横向历史胶片 */}
      <section className="af-canvas-column">
        <div className="af-canvas-toolbar">
          <div className="af-canvas-meta">
            {previewItem ? (
              <>
                <span style={{ color: "var(--af-text)", fontWeight: 500 }}>
                  {previewItem.width} × {previewItem.height}
                </span>
                <span>·</span>
                <span className="af-truncate">{previewItem.baseModel.replace(/\.safetensors$/i, "")}</span>
                <span>·</span>
                <span>Seed {previewItem.seed}</span>
                {previewItem.ephemeral && (
                  <span className="af-adv-badge" title="无痕直存作品，未入库画廊">
                    无痕直存
                  </span>
                )}
              </>
            ) : (
              <span>画布待命</span>
            )}
          </div>

          <div className="af-canvas-actions">
            <button
              type="button"
              className="af-icon-btn"
              disabled={!previewDataUrl}
              onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
              title="缩小"
            >
              <IconZoomOut size={15} />
            </button>
            <button
              type="button"
              className="af-icon-btn"
              disabled={!previewDataUrl}
              onClick={() => setZoom(1)}
              title="重置缩放至适应画布"
              style={{ fontVariantNumeric: "tabular-nums", minWidth: 46 }}
            >
              {zoom === 1 ? "适应" : `${Math.round(zoom * 100)}%`}
            </button>
            <button
              type="button"
              className="af-icon-btn"
              disabled={!previewDataUrl}
              onClick={() => setZoom((z) => Math.min(2.5, Number((z + 0.25).toFixed(2))))}
              title="放大"
            >
              <IconZoomIn size={15} />
            </button>

            <span className="af-divider-v" />

            <button
              type="button"
              className="af-icon-btn"
              disabled={!previewDataUrl}
              onClick={() => setFullscreenOpen(true)}
              title="全屏预览"
            >
              <IconMaximize size={15} />
            </button>

            {previewItem && (
              <>
                {previewItem.downloadPath ? (
                  <button
                    type="button"
                    className="af-icon-btn"
                    onClick={() => onLocalFileAction("reveal", previewItem.id)}
                    title="在文件资源管理器中定位已保存文件"
                  >
                    <IconFolder size={15} />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="af-icon-btn"
                    onClick={async () => {
                      const res = await onLocalFileAction("save_to_downloads", previewItem.id);
                      if (!res?.downloadPath && previewDataUrl) {
                        triggerBrowserSave(previewDataUrl, previewItem.fileName);
                      }
                    }}
                    title="下载至本机 Downloads 目录"
                  >
                    <IconDownload size={15} />
                  </button>
                )}

                {previewItem.ephemeral ? (
                  <button
                    type="button"
                    className="af-icon-btn"
                    onClick={onClearEphemeralPreview}
                    title="清空当前无痕预览画面"
                  >
                    <IconClose size={15} />
                  </button>
                ) : (
                  <>
                    <span className="af-divider-v" />
                    <button
                      type="button"
                      className="af-icon-btn active"
                      onClick={onEnterEditFromCurrentPreview}
                      title="以当前预览作品进入改图"
                    >
                      <IconEdit size={14} />
                      <span>改图</span>
                    </button>
                  </>
                )}
              </>
            )}
          </div>
        </div>

        <div className="af-canvas-viewport">
          {previewDataUrl ? (
            <img
              key={`art-${previewItem?.id || "live"}-${fadeTick}`}
              ref={canvasImgRef}
              src={previewDataUrl}
              alt={previewItem?.prompt || "作品预览"}
              className={`af-artwork-img ${fadeTick > 0 ? "fade-in" : ""}`}
              style={zoom !== 1 ? { transform: `scale(${zoom})`, transformOrigin: "center center" } : undefined}
            />
          ) : (
            <div className="af-canvas-empty">
              <IconStudio size={34} />
              <div style={{ color: "var(--af-text-muted)", fontSize: 13 }}>作品主视野</div>
              <div style={{ fontSize: 11.5 }}>
                在左侧设定提示词与模型，向右拖动底部创作滑块即可开始渲染。
              </div>
            </div>
          )}
        </div>

        {/* 底部横向历史胶片条：选中任意缩略图即可切换上方主画布预览 */}
        <div className="af-filmstrip" ref={filmstripRef} aria-label="最近生成作品胶片">
          {gallery.length === 0 ? (
            <span style={{ fontSize: 11.5, color: "var(--af-text-subtle)" }}>
              最近生成的作品将在此以胶片序列展示
            </span>
          ) : (
            gallery.slice(0, 24).map((item) => {
              const isSelected = previewItem?.id === item.id;
              const thumbSrc =
                isSelected && previewDataUrl ? previewDataUrl : thumbMap[item.id] || "";
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`af-film-thumb ${isSelected ? "selected" : ""}`}
                  onClick={() => {
                    setZoom(1);
                    onSelectPreview(item);
                  }}
                  title={`${item.id} · ${item.width}×${item.height}`}
                >
                  {thumbSrc ? (
                    <img src={thumbSrc} alt={item.id} />
                  ) : (
                    <span style={{ fontSize: 10, color: "var(--af-text-subtle)" }}>...</span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </section>

      {/* 沉浸式全屏查看器 */}
      {fullscreenOpen && previewDataUrl && (
        <div className="af-lightbox" onClick={() => setFullscreenOpen(false)}>
          <div className="af-lightbox-bar" onClick={(e) => e.stopPropagation()}>
            <span style={{ fontSize: 12, color: "var(--af-text-muted)" }}>
              {previewItem ? `${previewItem.width} × ${previewItem.height} · ${previewItem.baseModel}` : "全屏预览"}
            </span>
            <div className="af-row">
              {previewItem && (
                <button
                  type="button"
                  className="af-icon-btn"
                  onClick={() => triggerBrowserSave(previewDataUrl, previewItem.fileName)}
                >
                  <IconDownload size={15} />
                  <span>另存</span>
                </button>
              )}
              <button type="button" className="af-icon-btn" onClick={() => setFullscreenOpen(false)}>
                <IconMinimize size={15} />
                <span>退出全屏</span>
              </button>
            </div>
          </div>
          <div className="af-lightbox-body">
            <img src={previewDataUrl} alt="fullscreen" onClick={(e) => e.stopPropagation()} />
          </div>
        </div>
      )}
    </div>
  );
};
