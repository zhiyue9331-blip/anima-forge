import React, { useEffect, useState } from "react";
import type { AnimaRating, DriveModelAsset, GalleryItem, LoraMount, ProviderId } from "../types";

interface Props {
  defaultProvider: ProviderId;
  defaultBaseModel: string;
  baseModels: DriveModelAsset[];
  loras: DriveModelAsset[];
  colabConnected: boolean;
  driveMounted: boolean;
  busy: boolean;
  jobProgress?: { percent: number; label: string } | null;
  canSendMessage: boolean;
  latestGalleryItem?: GalleryItem | null;
  presetSeedItem?: GalleryItem | null;
  onMountDrive: () => Promise<void>;
  onGenerate: (payload: Record<string, unknown>) => Promise<GalleryItem | null>;
  onLoadImageDataUrl: (id: string) => Promise<string | null>;
  onLocalFileAction: (
    action: "save_to_downloads" | "reveal",
    id: string
  ) => Promise<{ downloadPath?: string; revealedPath?: string } | null>;
  onAskAgentPrompt: (draftPrompt: string, provider: ProviderId) => void;
  onSendToEdit: (item: GalleryItem) => void;
}

const QUICK_PRESETS = [
  {
    label: "✨ 通用二次元精绘",
    prompt:
      "masterpiece, best quality, score_7, safe, 1girl, solo, silver long hair, glowing blue eyes, white sundress, straw hat, seaside cliff, summer breeze, dramatic clouds, sunlit bokeh, looking at viewer, gentle smile",
    loraHint: ""
  },
  {
    label: "💙 蓝海晴 · 自由换装水手服",
    prompt:
      "masterpiece, best quality, score_7, safe, lanhaiqing, 1girl, solo, long hair, wavy hair, whale hair ornament, school uniform, serafuku, white sailor collar, blue neckerchief, pleated navy skirt, standing by classroom window, afternoon sunlight, cherry blossom petals, looking at viewer, gentle smile",
    loraHint: "lanhaiqing_anima_v1.safetensors"
  },
  {
    label: "🎩 蓝海晴 · 默认魔术师皮肤",
    prompt:
      "masterpiece, best quality, score_7, safe, lanhaiqing, 1girl, solo, long hair, wavy hair, mini top hat, whale hair ornament, magician, strapless dress, black corset, blue bowtie, black capelet, fingerless gloves, brown pantyhose, black thighhighs, floating cards, theatre stage spotlight, confident smile",
    loraHint: "lanhaiqing_anima_v1.safetensors"
  },
  {
    label: "🔮 蓝海晴 · 占星魔女皮肤",
    prompt:
      "masterpiece, best quality, score_7, safe, lanhaiqing, 1girl, solo, long hair, wavy hair, witch hat, whale hair ornament, dark blue halter dress, cleavage cutout, gold brooch, black fur shawl, black elbow gloves, holding glowing tarot cards, starry night sky",
    loraHint: "lanhaiqing_anima_v1.safetensors"
  }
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
    // Webview 沙盒若限制 <a download>，后端直存 Downloads 已兜底落盘
  }
}

export const CreateTab: React.FC<Props> = ({
  defaultProvider,
  defaultBaseModel,
  baseModels,
  loras,
  colabConnected,
  driveMounted,
  busy,
  jobProgress,
  canSendMessage,
  latestGalleryItem,
  presetSeedItem,
  onMountDrive,
  onGenerate,
  onLoadImageDataUrl,
  onLocalFileAction,
  onAskAgentPrompt,
  onSendToEdit
}) => {
  const [provider, setProvider] = useState<ProviderId>(defaultProvider);
  const [baseModel, setBaseModel] = useState(defaultBaseModel || "anima-aesthetic-v1.1.safetensors");
  const [prompt, setPrompt] = useState(QUICK_PRESETS[1].prompt);
  const [negativePrompt, setNegativePrompt] = useState(DEFAULT_NEG);
  const [nsfwDirectMode, setNsfwDirectMode] = useState(false);
  const [nsfwRating, setNsfwRating] = useState<Exclude<AnimaRating, "safe">>("nsfw");
  const [skipGallery, setSkipGallery] = useState(true);

  const [mountedLoras, setMountedLoras] = useState<LoraMount[]>(() => {
    const hasLhq = loras.some((l) => l.name === "lanhaiqing_anima_v1.safetensors");
    return hasLhq ? [{ name: "lanhaiqing_anima_v1.safetensors", strengthModel: 0.9, strengthClip: 0.9 }] : [];
  });
  const [ratio, setRatio] = useState("832x1216");
  const [steps, setSteps] = useState(32);
  const [cfg, setCfg] = useState(4.5);
  const [sampler, setSampler] = useState("er_sde");
  const [seed, setSeed] = useState(-1);

  const [latestItem, setLatestItem] = useState<GalleryItem | null>(latestGalleryItem || null);
  const [latestDataUrl, setLatestDataUrl] = useState<string | null>(null);

  // 冷启动自动展示画廊最新一张成图
  useEffect(() => {
    if (!latestItem && latestGalleryItem) {
      setLatestItem(latestGalleryItem);
      onLoadImageDataUrl(latestGalleryItem.id).then((url) => {
        if (url) setLatestDataUrl(url);
      });
    }
  }, [latestGalleryItem?.id]);

  useEffect(() => {
    if (presetSeedItem) {
      setPrompt(presetSeedItem.prompt);
      if (presetSeedItem.negativePrompt) setNegativePrompt(presetSeedItem.negativePrompt);
      if (presetSeedItem.baseModel.endsWith(".safetensors")) setBaseModel(presetSeedItem.baseModel);
      if (presetSeedItem.loras?.length) setMountedLoras(presetSeedItem.loras);
      setSteps(presetSeedItem.steps || 32);
      setCfg(presetSeedItem.cfg || 4.5);
      setSampler(presetSeedItem.sampler || "er_sde");
    }
  }, [presetSeedItem]);

  const toggleNsfwDirectMode = (enabled: boolean) => {
    setNsfwDirectMode(enabled);
    if (enabled) {
      if (provider !== "colab_anima") {
        setProvider("colab_anima");
      }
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
    const first = loras[0]?.name || "lanhaiqing_anima_v1.safetensors";
    setMountedLoras([...mountedLoras, { name: first, strengthModel: 0.9, strengthClip: 0.9 }]);
  };

  const handleSubmit = async () => {
    if (provider === "antigravity_native") {
      onAskAgentPrompt(prompt, "antigravity_native");
      return;
    }
    const [w, h] = ratio.split("x").map(Number);
    const created = await onGenerate({
      provider: nsfwDirectMode ? "colab_anima" : provider,
      prompt,
      negativePrompt,
      baseModel,
      loras: mountedLoras,
      width: w,
      height: h,
      steps,
      cfg,
      sampler,
      seed,
      rating: nsfwDirectMode ? nsfwRating : "safe",
      directDownload: nsfwDirectMode,
      skipGallery: nsfwDirectMode ? skipGallery : false
    });
    if (created) {
      setLatestItem(created);
      const url = await onLoadImageDataUrl(created.id);
      setLatestDataUrl(url);
    }
  };

  return (
    <div className="af-grid-2">
      <div className="af-card">
        <div className="af-card-title">
          <span>🎨 云端生图参数配置</span>
          <span style={{ fontSize: 11, color: nsfwDirectMode ? "#f472b6" : "var(--af-text-muted)" }}>
            {nsfwDirectMode ? "🔒 无痕直下 · 零云盘写入" : "零本地权重 · 自动入库画廊"}
          </span>
        </div>

        <div className={`af-nsfw-box ${nsfwDirectMode ? "active" : ""}`}>
          <label className="af-switch-row">
            <span style={{ fontWeight: 700, fontSize: 12.5, display: "flex", alignItems: "center", gap: 6 }}>
              <span>🔞 NSFW 生成 · 不传云盘直接下载</span>
              {nsfwDirectMode && (
                <span
                  style={{
                    fontSize: 10.5,
                    padding: "1px 7px",
                    borderRadius: 999,
                    background: "rgba(236, 72, 153, 0.22)",
                    color: "#f9a8d4"
                  }}
                >
                  已开启
                </span>
              )}
            </span>
            <input
              type="checkbox"
              checked={nsfwDirectMode}
              onChange={(e) => toggleNsfwDirectMode(e.target.checked)}
              style={{ width: 16, height: 16, accentColor: "#db2777", cursor: "pointer" }}
            />
          </label>

          {nsfwDirectMode && (
            <>
              <div className="af-row" style={{ gap: 6 }}>
                <span style={{ fontSize: 11.5, color: "var(--af-text-muted)" }}>分级标签：</span>
                {(
                  [
                    ["sensitive", "🌸 sensitive (微福利/泳装)"],
                    ["nsfw", "🔥 nsfw (擦边/局部裸露)"],
                    ["explicit", "🔞 explicit (R-18 完全成人)"]
                  ] as Array<[Exclude<AnimaRating, "safe">, string]>
                ).map(([tag, label]) => (
                  <button
                    key={tag}
                    type="button"
                    className={`af-rating-pill ${nsfwRating === tag ? "active" : ""}`}
                    onClick={() => handleRatingPick(tag)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div style={{ fontSize: 11.5, color: "var(--af-text-muted)", lineHeight: 1.45 }}>
                🛡️ <strong>隐私链路已锁定</strong>：强制走 Colab 原生无头 ComfyUI 临时内存节点，<strong>不向 Google Drive 写入任何文件</strong>，回传本机 <code>Downloads</code> 下载文件夹后<strong>立即抹除远端缓存与历史记录</strong>。
              </div>

              <label className="af-row" style={{ fontSize: 11.5, cursor: "pointer", userSelect: "none" }}>
                <input
                  type="checkbox"
                  checked={skipGallery}
                  onChange={(e) => setSkipGallery(e.target.checked)}
                  style={{ accentColor: "#db2777" }}
                />
                <span>🕶️ 无痕模式：同时不写入工作台本地画廊历史（仅直接保存到本机下载目录）</span>
              </label>
            </>
          )}
        </div>

        {provider === "colab_anima" && colabConnected && !driveMounted && mountedLoras.length > 0 && (
          <div className="af-alert info">
            <div>☁️ 当前已勾选云盘 LoRA（<code>{mountedLoras[0].name}</code>），但云端 T4 尚未挂载 Google Drive（仅用于只读加载权重，生图绝不回写云盘）。</div>
            <div className="af-row" style={{ marginTop: 6 }}>
              <button type="button" className="af-btn sm primary" disabled={busy} onClick={onMountDrive}>
                🔗 点击授权并秒挂云盘 LoRA（只读加载）
              </button>
              <button type="button" className="af-btn sm" onClick={() => setMountedLoras([])}>
                暂不挂 LoRA（直出 Anima 原生插画）
              </button>
            </div>
          </div>
        )}

        <div className="af-row">
          <div className="af-field" style={{ flex: 1 }}>
            <span className="af-label">绘图后端 (Provider)</span>
            <select
              className="af-select"
              value={provider}
              disabled={nsfwDirectMode}
              onChange={(e) => setProvider(e.target.value as ProviderId)}
              title={nsfwDirectMode ? "NSFW 直下模式固定使用无和谐过滤的 Colab Anima 原生引擎" : undefined}
            >
              <option value="colab_anima">Colab GPU · Anima 2B (无头 ComfyUI)</option>
              {!nsfwDirectMode && canSendMessage && (
                <option value="antigravity_native">Antigravity 内置 Nano Banana (联动对话)</option>
              )}
              {!nsfwDirectMode && <option value="gemini_api">Google Gemini Image API (BYOK)</option>}
              {!nsfwDirectMode && <option value="openai_image">OpenAI GPT Image (BYOK)</option>}
            </select>
          </div>

          {provider === "colab_anima" && (
            <div className="af-field" style={{ flex: 1 }}>
              <span className="af-label">Anima 主扩散底模</span>
              <select
                className="af-select"
                value={baseModel}
                onChange={(e) => handleBaseModelChange(e.target.value)}
              >
                {ditOptions.map((m) => (
                  <option key={m} value={m}>
                    {m.replace(".safetensors", "")} {cachedSet.has(m) ? "☁️(云盘已缓存)" : "⬇️(按需拉取)"}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        <div className="af-field">
          <div className="af-label">
            <span>正向提示词 (Anima 推荐无下划线英文标签 + 自然语言描述)</span>
            {canSendMessage && !nsfwDirectMode && (
              <button
                className="af-chip"
                onClick={() => onAskAgentPrompt(prompt, provider)}
                title="让当前对话中的 Antigravity Agent 按 Anima 规范扩写润色提示词"
              >
                🪄 让 Agent 润色提示词
              </button>
            )}
          </div>
          <textarea
            className="af-textarea"
            rows={4}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="输入英文 Danbooru 标签（空格代下划线）或自然语言描述..."
          />
          <div className="af-row">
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
        </div>

        {provider === "colab_anima" && (
          <>
            <div className="af-field">
              <span className="af-label">负面提示词 (含去立绘贴纸白边标签)</span>
              <textarea
                className="af-textarea"
                style={{ minHeight: 54 }}
                rows={2}
                value={negativePrompt}
                onChange={(e) => setNegativePrompt(e.target.value)}
              />
            </div>

            <div className="af-field">
              <div className="af-label">
                <span>挂载云盘 LoRA 权重 ({mountedLoras.length})</span>
                <button type="button" className="af-chip" onClick={addLoraSlot}>
                  + 添加 LoRA
                </button>
              </div>
              {mountedLoras.length === 0 ? (
                <div style={{ fontSize: 11.5, color: "var(--af-text-muted)" }}>
                  当前未挂载 LoRA（直出 Anima 原生画风）。云盘共发现 {loras.length} 个可用 LoRA。
                </div>
              ) : (
                mountedLoras.map((slot, idx) => (
                  <div key={idx} className="af-row" style={{ marginTop: 4 }}>
                    <select
                      className="af-select"
                      style={{ flex: 1 }}
                      value={slot.name}
                      onChange={(e) => {
                        const next = [...mountedLoras];
                        next[idx] = { ...slot, name: e.target.value };
                        setMountedLoras(next);
                      }}
                    >
                      {Array.from(new Set([slot.name, ...loras.map((l) => l.name)])).map((ln) => (
                        <option key={ln} value={ln}>
                          {ln}
                        </option>
                      ))}
                    </select>
                    <input
                      type="number"
                      className="af-input"
                      style={{ width: 76 }}
                      step={0.05}
                      min={0}
                      max={1.5}
                      value={slot.strengthModel}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        const next = [...mountedLoras];
                        next[idx] = { ...slot, strengthModel: v, strengthClip: v };
                        setMountedLoras(next);
                      }}
                    />
                    <button
                      type="button"
                      className="af-btn sm danger"
                      onClick={() => setMountedLoras(mountedLoras.filter((_, i) => i !== idx))}
                    >
                      移除
                    </button>
                  </div>
                ))
              )}
            </div>

            <div className="af-row">
              <div className="af-field" style={{ flex: 1, minWidth: 130 }}>
                <span className="af-label">画幅分辨率</span>
                <select className="af-select" value={ratio} onChange={(e) => setRatio(e.target.value)}>
                  <option value="832x1216">832 × 1216 (竖版立绘)</option>
                  <option value="1024x1024">1024 × 1024 (正方插画)</option>
                  <option value="1216x832">1216 × 832 (横版 CG)</option>
                </select>
              </div>
              <div className="af-field" style={{ width: 82 }}>
                <span className="af-label">步数</span>
                <input
                  type="number"
                  className="af-input"
                  min={6}
                  max={60}
                  value={steps}
                  onChange={(e) => setSteps(Number(e.target.value))}
                />
              </div>
              <div className="af-field" style={{ width: 82 }}>
                <span className="af-label">CFG</span>
                <input
                  type="number"
                  className="af-input"
                  step={0.5}
                  min={1}
                  max={10}
                  value={cfg}
                  onChange={(e) => setCfg(Number(e.target.value))}
                />
              </div>
              <div className="af-field" style={{ width: 112 }}>
                <span className="af-label">采样器</span>
                <select className="af-select" value={sampler} onChange={(e) => setSampler(e.target.value)}>
                  <option value="er_sde">er_sde (官方推荐)</option>
                  <option value="euler_a">euler_a (柔和2.5D)</option>
                  <option value="euler">euler (适合Turbo)</option>
                  <option value="dpmpp_2m_sde_gpu">dpmpp_2m_sde</option>
                </select>
              </div>
              <div className="af-field" style={{ width: 105 }}>
                <span className="af-label">种子 (-1随机)</span>
                <input
                  type="number"
                  className="af-input"
                  value={seed}
                  onChange={(e) => setSeed(Number(e.target.value))}
                />
              </div>
            </div>
          </>
        )}

        {jobProgress && (
          <div className="af-alert info">
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 5, fontSize: 12 }}>
              <span>⚡ {jobProgress.label}</span>
              <strong>{jobProgress.percent}%</strong>
            </div>
            <div style={{ height: 6, borderRadius: 999, background: "rgba(99,102,241,0.2)", overflow: "hidden" }}>
              <div
                style={{
                  width: `${Math.max(5, Math.min(100, jobProgress.percent))}%`,
                  height: "100%",
                  background: "linear-gradient(90deg, #6366f1, #ec4899)",
                  transition: "width 0.4s ease"
                }}
              />
            </div>
          </div>
        )}

        <button
          className={`af-btn ${nsfwDirectMode ? "nsfw-submit" : "primary"}`}
          style={{ padding: "10px 16px" }}
          disabled={busy || !prompt.trim()}
          onClick={handleSubmit}
        >
          {busy
            ? jobProgress?.label || "⏳ 正在云端推理出图中..."
            : nsfwDirectMode
              ? `🔞 无痕生图并直下到本机 (${nsfwRating} · 不传云盘)`
              : provider === "antigravity_native"
                ? "🍌 发送至对话调用内置 Nano Banana 出图并入库"
                : "✨ 立即云端生图"}
        </button>
      </div>

      <div className="af-card">
        <div className="af-card-title">
          <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span>🖼️ 最新出图预览</span>
            {latestItem?.ephemeral && (
              <span
                style={{
                  fontSize: 10.5,
                  padding: "1px 7px",
                  borderRadius: 999,
                  background: "rgba(236, 72, 153, 0.2)",
                  color: "#f9a8d4",
                  fontWeight: 600
                }}
              >
                🕶️ 无痕未入画廊
              </span>
            )}
          </span>
          {latestItem && (
            <div className="af-row" style={{ gap: 6 }}>
              {latestItem.downloadPath ? (
                <button
                  className="af-btn sm"
                  onClick={() => onLocalFileAction("reveal", latestItem.id)}
                  title="在系统资源管理器中高亮打开刚直下的图片文件"
                >
                  📂 打开所在文件夹
                </button>
              ) : (
                <button
                  className="af-btn sm"
                  onClick={async () => {
                    const res = await onLocalFileAction("save_to_downloads", latestItem.id);
                    if (res?.downloadPath) {
                      setLatestItem({ ...latestItem, downloadPath: res.downloadPath });
                    }
                  }}
                  title="直接保存到本机系统 Downloads 下载文件夹"
                >
                  💾 直下到本机
                </button>
              )}
              {latestDataUrl && (
                <button
                  className="af-btn sm"
                  onClick={() => triggerBrowserSave(latestDataUrl, latestItem.fileName)}
                  title="通过浏览器另存副本"
                >
                  📥 另存
                </button>
              )}
              {latestDataUrl && latestItem.ephemeral && (
                <button
                  className="af-btn sm"
                  onClick={() => {
                    setLatestDataUrl(null);
                    setLatestItem(null);
                  }}
                  title="仅清空当前面板预览画面（防窥屏），已下载到本机 Downloads 的文件不受影响"
                >
                  🧹 清空画面
                </button>
              )}
              {!latestItem.ephemeral && (
                <button className="af-btn sm" onClick={() => onSendToEdit(latestItem)}>
                  ✏️ 送去一键改图
                </button>
              )}
            </div>
          )}
        </div>

        {latestItem?.downloadPath && (
          <div
            className="af-alert"
            style={{
              borderColor: "rgba(236, 72, 153, 0.45)",
              background: "rgba(236, 72, 153, 0.08)",
              fontSize: 11.5
            }}
          >
            <div>
              🔒 <strong>已跳过云盘直下至本机</strong>（远端临时缓存已抹除）：
            </div>
            <div style={{ marginTop: 3, wordBreak: "break-all" }}>
              <code>{latestItem.downloadPath}</code>
            </div>
          </div>
        )}

        <div className="af-preview-box" style={{ flex: 1 }}>
          {latestDataUrl ? (
            <img className="af-preview-img" src={latestDataUrl} alt={latestItem?.prompt || "preview"} />
          ) : (
            <div style={{ textAlign: "center", color: "var(--af-text-muted)" }}>
              <div style={{ fontSize: 28, marginBottom: 6 }}>{nsfwDirectMode ? "🔞" : "🎨"}</div>
              <div>
                {nsfwDirectMode
                  ? "已开启 NSFW 无痕直下模式：点击左侧生图将跳过云盘直存本机 Downloads"
                  : "连接 Colab GPU 或配置云端 API 后点击左侧「立即云端生图」"}
              </div>
              <div style={{ fontSize: 11.5, marginTop: 4 }}>
                {nsfwDirectMode
                  ? "远端 ComfyUI 仅走临时缓冲区并在回传后自动抹除，不留任何云端痕迹"
                  : "所有成品图会自动保存至本地画廊并保留完整可复现参数"}
              </div>
            </div>
          )}
        </div>

        {latestItem && (
          <div style={{ fontSize: 11.5, color: "var(--af-text-muted)" }}>
            ID: <code>{latestItem.id}</code> · {latestItem.width}×{latestItem.height} · 底模: {latestItem.baseModel} · Seed:{" "}
            {latestItem.seed}
            {latestItem.rating && latestItem.rating !== "safe" ? ` · 分级: ${latestItem.rating}` : ""}
          </div>
        )}
      </div>
    </div>
  );
};
