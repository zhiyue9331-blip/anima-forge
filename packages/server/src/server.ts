#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema
} from "@modelcontextprotocol/sdk/types.js";
import { ColabManager } from "./colab/colabManager.js";
import { ConfigManager } from "./config.js";
import { GalleryStore, inspectImageDimensions } from "./gallery/galleryStore.js";
import { ProviderRegistry } from "./providers/index.js";
import { DatasetManager } from "./trainer/datasetManager.js";
import type {
  AnimaRating,
  DetailerTarget,
  EditMode,
  LoraMount,
  ProviderId,
  WorkbenchCreateDraft,
  WorkbenchDraft,
  WorkbenchEditDraft,
  WorkbenchTrainDraft,
  WorkspaceTab
} from "./types.js";
import {
  openUrlInSystemBrowser,
  startOrReuseWebUiServer,
  type ToolCallResponse,
  type WebUiServerHandle
} from "./webuiServer.js";
import { applyAnimaRatingToPrompt } from "./workflows/animaWorkflow.js";
import { DETAILER_PRESETS } from "./workflows/detailerEngine.js";

/**
 * 在宿主操作系统文件资源管理器中高亮定位本地文件（参数数组直调，绝不经由 shell 字符串拼接）
 */
function revealTrustedFileOnHost(trustedFilePath: string): void {
  const resolved = path.resolve(trustedFilePath);
  if (process.platform === "win32") {
    spawn("explorer.exe", [`/select,${resolved}`], { detached: true, stdio: "ignore" }).unref();
  } else if (process.platform === "darwin") {
    spawn("open", ["-R", resolved], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("xdg-open", [path.dirname(resolved)], { detached: true, stdio: "ignore" }).unref();
  }
}

const APP_RESOURCE_URI = "ui://anima-forge/app.html";

const config = new ConfigManager();
const gallery = new GalleryStore(config);
const colab = new ColabManager(config);
const datasets = new DatasetManager(config);
const providers = new ProviderRegistry(config, colab, gallery);
let webUiRef: WebUiServerHandle | null = null;

/**
 * 独立浏览器 WebUI 模式下的内置 BYOK LLM 提示词润色（复用已配置的 Gemini 或 OpenAI 兼容 API Key）
 */
async function polishAnimaPromptViaByok(opts: {
  draftPrompt: string;
  loraNames: string[];
  rating: AnimaRating;
}): Promise<string> {
  const secrets = config.getSecrets();
  const settings = config.getSettings();
  const geminiKey = (secrets.geminiApiKey || process.env.GEMINI_API_KEY || "").trim();
  const openaiKey = (secrets.openaiApiKey || process.env.OPENAI_API_KEY || "").trim();

  if (!geminiKey && !openaiKey) {
    throw new Error(
      "独立 WebUI 内置润色需先在右上角「设置」页填入 Gemini API Key 或 OpenAI 兼容 API Key；您也可以通过外部 Agent 调用 anima_set_workbench 或 POST /api/workbench 直接写入提示词。"
    );
  }

  const triggerHints = opts.loraNames
    .map((n) => n.replace(/\.safetensors$/i, "").replace(/_anima.*$/i, ""))
    .filter(Boolean);

  const systemInstruction = [
    "You are an expert prompt engineer for CircleStone Labs Anima 2B (Cosmos DiT + Qwen3 0.6B).",
    "Convert and enrich the user's draft idea into a single-line positive English prompt strictly following Anima 2B rules:",
    `1. Start strictly with: masterpiece, best quality, score_7, ${opts.rating},`,
    triggerHints.length > 0
      ? `2. Immediately place character trigger word(s) next: ${triggerHints.join(", ")},`
      : "2. If a known character trigger word is present in the draft, keep it right after the rating tag.",
    "3. Use lowercase English tags separated by commas, using SPACES instead of underscores (only score_7 keeps its underscore). Mix clean tags with concise natural-language visual phrases (lighting, composition, atmosphere, expression).",
    "4. Output ONLY the final positive prompt string on one line, with no markdown fences, quotes, or explanations."
  ].join("\n");

  let rawText = "";

  if (geminiKey) {
    const llmModel = process.env.ANIMA_FORGE_LLM_MODEL || "gemini-2.5-flash";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(llmModel)}:generateContent?key=${encodeURIComponent(geminiKey)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: "user", parts: [{ text: opts.draftPrompt }] }],
        generationConfig: { temperature: 0.65 }
      }),
      signal: AbortSignal.timeout(45_000)
    });
    if (!res.ok) {
      throw new Error(`Gemini 文本润色请求失败 (HTTP ${res.status}): ${await res.text()}`);
    }
    const pkt = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    rawText =
      pkt.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || "")
        .join(" ")
        .trim() || "";
  } else {
    const baseUrl = (settings.openaiBaseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
    const configuredModel = (settings.openaiModel || "").trim();
    const chatModel =
      process.env.ANIMA_FORGE_LLM_MODEL ||
      (!configuredModel || /^(gpt-image|dall-e)/i.test(configuredModel) ? "gpt-4o-mini" : configuredModel);
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${openaiKey}`
      },
      body: JSON.stringify({
        model: chatModel,
        temperature: 0.65,
        messages: [
          { role: "system", content: systemInstruction },
          { role: "user", content: opts.draftPrompt }
        ]
      }),
      signal: AbortSignal.timeout(45_000)
    });
    if (!res.ok) {
      throw new Error(`OpenAI 兼容接口润色请求失败 (HTTP ${res.status}): ${await res.text()}`);
    }
    const pkt = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    rawText = pkt.choices?.[0]?.message?.content?.trim() || "";
  }

  const cleaned = rawText
    .replace(/^```[a-z]*\s*/i, "")
    .replace(/\s*```$/i, "")
    .replace(/^["']|["']$/g, "")
    .replace(/\s*\r?\n\s*/g, " ")
    .trim();

  if (!cleaned) {
    throw new Error("云端润色接口返回了空内容");
  }
  return applyAnimaRatingToPrompt(cleaned, opts.rating);
}

interface AsyncImageJob {
  id: string;
  kind: "generate" | "edit";
  provider: ProviderId;
  status: "running" | "completed" | "failed";
  startedAt: number;
  expectedSteps: number;
  promptId: string;
  baselineLogTail: string;
  seenSampling: boolean;
  samplingFinished: boolean;
  /** 服务端单向不回退进度锁（0 ~ 99），保证一次生图全流程只单调递增走一趟 */
  maxPercent: number;
  determinate: boolean;
  lastPhase: string;
  lastLabel: string;
  item?: any;
  error?: string;
}

const activeJobs = new Map<string, AsyncImageJob>();

/**
 * 更新任务的单调递增进度水位线（严禁回退）
 */
function advanceJobProgress(
  job: AsyncImageJob,
  update: { phase: string; percent?: number | null; determinate?: boolean; label: string; promptId?: string }
): void {
  if (update.promptId) {
    job.promptId = update.promptId;
  }
  job.lastPhase = update.phase;
  job.lastLabel = update.label;
  if (typeof update.percent === "number" && Number.isFinite(update.percent)) {
    const clamped = Math.max(0, Math.min(99, Math.round(update.percent)));
    job.maxPercent = Math.max(job.maxPercent, clamped);
    job.determinate = true;
  } else if (update.determinate === false && job.maxPercent === 0) {
    job.determinate = false;
  }
}

/**
 * 将 ComfyUI 节点级事件映射为全流程单趟加权总进度 (0% -> 99%)：
 * - 环境唤醒 / 校验队列：0% ~ 8%
 * - 底模 / 编码器 / VAE 装载 (节点 44/45/15)：8% ~ 15%
 * - LoRA 注入 (节点 100+)：15% ~ 18%
 * - 提示词编码与潜空间构建 (节点 11/12/28/50..53)：18% ~ 22%
 * - KSampler 核心扩散采样 (节点 19)：22% ~ 88%
 * - VAEDecode 图像解码 (节点 8)：88% ~ 94%
 * - 输出保存与原图回传 (节点 1 / fetching)：95% ~ 97%
 */
function mapComfyNodeToWeightedProgress(
  node: string | null,
  step: number,
  maxSteps: number,
  expectedSteps: number
): { percent: number; phase: string; label: string } | null {
  if (!node || node === "error") return null;
  const ratio = maxSteps > 0 ? Math.max(0, Math.min(1, step / maxSteps)) : 0;

  if (node === "start") {
    return { percent: 9, phase: "initializing", label: "开始执行工作流 · 准备模型..." };
  }
  if (node === "44" || node === "45" || node === "15") {
    const subLabel =
      node === "44" ? "Anima 扩散底模" : node === "45" ? "Qwen3 文本编码器" : "Qwen-Image VAE";
    return {
      percent: 9 + Math.round(6 * ratio),
      phase: "loading_models",
      label: `正在装载 ${subLabel}...`
    };
  }
  if (/^1\d\d$/.test(node)) {
    return {
      percent: 16 + Math.round(2 * ratio),
      phase: "loading_loras",
      label: "正在注入角色 LoRA 权重..."
    };
  }
  if (node === "11" || node === "12" || node === "28" || /^5\d$/.test(node)) {
    return {
      percent: 19 + Math.round(3 * ratio),
      phase: "encoding",
      label: "正在编码提示词与潜空间特征..."
    };
  }
  if (node === "19") {
    const tot = maxSteps > 0 ? maxSteps : expectedSteps;
    const cur = Math.min(tot, Math.max(0, step));
    const sampleRatio = tot > 0 ? cur / tot : 0;
    return {
      percent: 22 + Math.round(66 * sampleRatio),
      phase: "sampling",
      label: cur > 0 ? `采样生成中 · ${cur} / ${tot} 步` : `准备采样器 · 0 / ${tot} 步`
    };
  }
  if (node === "8") {
    return {
      percent: maxSteps > 0 ? 88 + Math.round(6 * ratio) : 91,
      phase: "decoding",
      label: "VAE 解码高清图像中..."
    };
  }
  if (node === "1") {
    return {
      percent: 95,
      phase: "saving",
      label: "正在封装成品图像..."
    };
  }
  return null;
}

/**
 * 核实并提取远端真实全流程加权进度（带单向不回退锁）：
 * - 优先使用远端守护进程通过本地 ComfyUI /ws 捕获的节点级遥测 (inferJob)；
 * - 若远端尚未升级守护进程，降级为按顺序区分“前置模型加载 -> KSampler 采样 -> VAE 解码”的日志分段映射；
 * - 全程通过 job.maxPercent 锁定单调非递减，杜绝多个子步骤反复从 100% 掉回 0% 导致滑块来回弹跳。
 */
async function extractLiveJobProgress(
  job: AsyncImageJob
): Promise<{ percent: number | null; determinate: boolean; phase: string; label: string }> {
  const elapsed = Math.max(1, Math.round((Date.now() - job.startedAt) / 1000));

  if (job.provider !== "colab_anima") {
    return {
      percent: null,
      determinate: false,
      phase: "waiting",
      label: `云端多模态引擎推理等待中 (${elapsed}s)`
    };
  }

  try {
    const st = await colab.getStatus(false);

    // 1. 优先消费远端 ComfyUI WebSocket 节点级精确遥测
    const ij = st.inferJob;
    if (
      ij &&
      ((job.promptId && ij.promptId === job.promptId) ||
        (!job.promptId && ij.active && ij.updatedAt * 1000 >= job.startedAt - 2000))
    ) {
      const mapped = mapComfyNodeToWeightedProgress(ij.node, ij.step, ij.maxSteps, job.expectedSteps);
      if (mapped) {
        if (ij.node === "19") {
          job.seenSampling = true;
          if (ij.maxSteps > 0 && ij.step >= ij.maxSteps) {
            job.samplingFinished = true;
          }
        }
        advanceJobProgress(job, {
          phase: mapped.phase,
          percent: mapped.percent,
          determinate: true,
          label: mapped.label
        });
        return {
          percent: job.maxPercent,
          determinate: true,
          phase: job.lastPhase,
          label: job.lastLabel
        };
      }
    }

    // 2. 兼容降级：正向顺序扫描当前任务启动后的新增日志，将不同子阶段 tqdm 映射至各自权重区间
    const logs = st.recentLogs || [];
    let startIdx = Math.max(0, logs.length - 20);
    if (job.baselineLogTail) {
      const basePos = logs.lastIndexOf(job.baselineLogTail);
      if (basePos >= 0) {
        startIdx = basePos + 1;
      }
    }

    for (let i = startIdx; i < logs.length; i++) {
      const line = logs[i];
      if (line.includes("got prompt") && job.maxPercent < 9) {
        advanceJobProgress(job, {
          phase: "initializing",
          percent: 9,
          determinate: true,
          label: "已进入推理队列 · 正在准备模型与采样器..."
        });
        continue;
      }

      const m = line.match(/(\d+)%\|.*?\|\s*(\d+)\/(\d+)\s*\[([^\]]+)\]/);
      if (!m) continue;

      const rawPct = Math.max(0, Math.min(100, Number(m[1])));
      const cur = Number(m[2]);
      const tot = Number(m[3]);
      const subRatio = tot > 0 ? Math.max(0, Math.min(1, cur / tot)) : rawPct / 100;

      if (!job.samplingFinished && tot === job.expectedSteps) {
        job.seenSampling = true;
        if (cur >= tot) {
          job.samplingFinished = true;
        }
        advanceJobProgress(job, {
          phase: "sampling",
          percent: 22 + Math.round(66 * subRatio),
          determinate: true,
          label: `采样生成中 · ${cur} / ${tot} 步`
        });
      } else if (!job.seenSampling) {
        // 采样开始前的模型/分片加载进度：限制在 9% ~ 19% 区间，跑满也不触底
        advanceJobProgress(job, {
          phase: "loading_models",
          percent: 9 + Math.round(10 * subRatio),
          determinate: true,
          label: "正在装载底模与 LoRA 权重..."
        });
      } else {
        // 采样完成后的 VAE 分块解码进度：限制在 88% ~ 94% 区间
        advanceJobProgress(job, {
          phase: "decoding",
          percent: 88 + Math.round(6 * subRatio),
          determinate: true,
          label: "VAE 解码高清图像中..."
        });
      }
    }
  } catch {
    // 忽略状态读取瞬时抖动，保持当前已锁定进度不回退
  }

  if (job.determinate && job.maxPercent > 0) {
    return {
      percent: job.maxPercent,
      determinate: true,
      phase: job.lastPhase,
      label:
        job.samplingFinished && job.maxPercent < 95
          ? "VAE 解码与图像回传中..."
          : job.lastLabel
    };
  }

  return {
    percent: null,
    determinate: false,
    phase: "initializing",
    label: elapsed < 20 ? "正在装载底模与 LoRA 权重..." : `云端推理等待中 (${elapsed}s)...`
  };
}

/**
 * 从 ComfyUI 生成的 PNG tEXt ("prompt") 块中无损提取原始正向/负面提示词、底模、LoRA 权重与采样参数
 */
function extractComfyPngMetadata(buf: Buffer): {
  prompt?: string;
  negativePrompt?: string;
  baseModel?: string;
  loras?: LoraMount[];
  steps?: number;
  cfg?: number;
  sampler?: string;
  seed?: number;
  rating?: AnimaRating;
} {
  if (buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    return {};
  }
  try {
    let offset = 8;
    let promptJsonStr = "";
    while (offset + 8 <= buf.length) {
      const len = buf.readUInt32BE(offset);
      const type = buf.toString("ascii", offset + 4, offset + 8);
      const start = offset + 8;
      const end = start + len;
      if (end + 4 > buf.length) break;
      if (type === "tEXt") {
        const chunk = buf.subarray(start, end);
        const nul = chunk.indexOf(0);
        if (nul > 0) {
          const key = chunk.toString("latin1", 0, nul);
          if (key === "prompt") {
            promptJsonStr = chunk.toString("utf-8", nul + 1);
            break;
          }
        }
      } else if (type === "IEND") {
        break;
      }
      offset = end + 4;
    }
    if (!promptJsonStr) return {};
    const graph = JSON.parse(promptJsonStr) as Record<
      string,
      { class_type?: string; inputs?: Record<string, any> }
    >;
    if (!graph || typeof graph !== "object") return {};

    let baseModel: string | undefined;
    const loras: LoraMount[] = [];
    let prompt: string | undefined;
    let negativePrompt: string | undefined;
    let steps: number | undefined;
    let cfg: number | undefined;
    let sampler: string | undefined;
    let seed: number | undefined;

    for (const node of Object.values(graph)) {
      if (!node || typeof node !== "object") continue;
      const ct = String(node.class_type || "");
      const inp = node.inputs || {};
      if (ct === "UNETLoader" && typeof inp.unet_name === "string") {
        baseModel = inp.unet_name;
      } else if (ct === "LoraLoader" && typeof inp.lora_name === "string") {
        loras.push({
          name: inp.lora_name,
          strengthModel: Number(inp.strength_model ?? 0.9),
          strengthClip: Number(inp.strength_clip ?? inp.strength_model ?? 0.9)
        });
      } else if (ct === "KSampler") {
        if (typeof inp.steps === "number") steps = inp.steps;
        if (typeof inp.cfg === "number") cfg = inp.cfg;
        if (typeof inp.sampler_name === "string") sampler = inp.sampler_name;
        if (typeof inp.seed === "number") seed = inp.seed;
        const posId = Array.isArray(inp.positive) ? String(inp.positive[0]) : "";
        const negId = Array.isArray(inp.negative) ? String(inp.negative[0]) : "";
        if (posId && typeof graph[posId]?.inputs?.text === "string") {
          prompt = graph[posId].inputs!.text;
        }
        if (negId && typeof graph[negId]?.inputs?.text === "string") {
          negativePrompt = graph[negId].inputs!.text;
        }
      }
    }

    const ratingMatch = (prompt || "").match(/\b(safe|sensitive|nsfw|explicit)\b/i);
    const rating = ratingMatch ? (ratingMatch[1].toLowerCase() as AnimaRating) : undefined;
    return {
      prompt,
      negativePrompt,
      baseModel,
      loras: loras.length > 0 ? loras : undefined,
      steps,
      cfg,
      sampler,
      seed,
      rating
    };
  } catch {
    return {};
  }
}

// 启动时若画廊为空且本机挂载了云端硬盘，自动导入云盘现有的蓝海晴/Anima 历史样图方便立即预览与改图
try {
  if (gallery.listAll().length === 0) {
    gallery.syncExistingDriveSamples();
  }
} catch {
  // 忽略冷启动导入异常
}

let draftWriteChain: Promise<unknown> = Promise.resolve();

function enqueueDraftWrite<T>(fn: () => Promise<T>): Promise<T> {
  const next = draftWriteChain.then(fn, fn);
  draftWriteChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * 组装轻量级工作台快照（严格控制在 < 200KB，远低于 MCP App 1 MiB trajectory 上限）
 */
async function buildWorkspaceSnapshot(initialTab: WorkspaceTab = "create", probeCli = false) {
  await draftWriteChain;
  const colabStatus = await colab.getStatus(probeCli);
  const assets = await colab.getMergedAssets();

  return {
    initialTab,
    settings: config.getPublicSettings(),
    colab: colabStatus,
    assets,
    gallery: gallery.listAll().slice(0, 60),
    datasetProjects: datasets.listProjects(),
    workbenchDraft: config.getWorkbenchDraft()
  };
}

const RATIO_DIMENSIONS: Record<string, { width: number; height: number }> = {
  "2:3": { width: 832, height: 1216 },
  "1:1": { width: 1024, height: 1024 },
  "3:2": { width: 1216, height: 832 },
  "9:16": { width: 768, height: 1344 }
};

const DRAFT_TRIGGER_KEYS = [
  "prompt",
  "negativePrompt",
  "provider",
  "baseModel",
  "loras",
  "aspectRatio",
  "width",
  "height",
  "steps",
  "cfg",
  "sampler",
  "seed",
  "rating",
  "directDownload",
  "skipGallery",
  "expandAdvanced",
  "sourceGalleryId",
  "editMode",
  "denoise",
  "edit",
  "train",
  "note"
] as const;

function hasAnyDraftPayload(args: Record<string, any>): boolean {
  return DRAFT_TRIGGER_KEYS.some((k) => args[k] !== undefined);
}

/**
 * 规范化并持久化模型写入工作台的提示词与各页参数草稿（带并发串行锁，支持同轮并行调用零竞态）
 */
function normalizeAndPersistWorkbenchDraft(rawArgs: Record<string, any>): Promise<WorkbenchDraft> {
  return enqueueDraftWrite(() => normalizeAndPersistWorkbenchDraftLocked(rawArgs));
}

async function normalizeAndPersistWorkbenchDraftLocked(rawArgs: Record<string, any>): Promise<WorkbenchDraft> {
  const assets = await colab.getMergedAssets();
  const prevDraft = config.getWorkbenchDraft();
  const shouldMerge = rawArgs.merge !== false;

  const explicitTab =
    typeof rawArgs.tab === "string" &&
    ["create", "train", "edit", "gallery", "settings"].includes(rawArgs.tab)
      ? (rawArgs.tab as WorkspaceTab)
      : undefined;

  const isEditFocused =
    explicitTab === "edit" ||
    ((rawArgs.sourceGalleryId !== undefined ||
      rawArgs.editMode !== undefined ||
      rawArgs.detailerTarget !== undefined) &&
      rawArgs.baseModel === undefined &&
      rawArgs.loras === undefined &&
      rawArgs.width === undefined &&
      rawArgs.height === undefined &&
      rawArgs.aspectRatio === undefined);

  // ---------------- 1. 创作页 (CreateTab) 草稿规范化 ----------------
  const createPatch: WorkbenchCreateDraft = {};

  if (
    !isEditFocused &&
    typeof rawArgs.provider === "string" &&
    ["colab_anima", "antigravity_native", "gemini_api", "openai_image"].includes(rawArgs.provider)
  ) {
    createPatch.provider = rawArgs.provider as ProviderId;
  }

  if (typeof rawArgs.baseModel === "string" && rawArgs.baseModel.trim()) {
    const rawBm = rawArgs.baseModel.trim();
    const aliasMap: Record<string, string> = {
      aesthetic: "anima-aesthetic-v1.1.safetensors",
      turbo: "anima-turbo-v1.2b.safetensors",
      base: "anima-base-v1.0.safetensors"
    };
    let candidate = aliasMap[rawBm.toLowerCase()] || rawBm;
    if (!candidate.toLowerCase().endsWith(".safetensors")) {
      candidate = `${candidate}.safetensors`;
    }
    const matchedAsset = assets.baseModels.find(
      (b) => b.category === "diffusion_models" && b.name.toLowerCase() === candidate.toLowerCase()
    );
    const resolvedBm = matchedAsset ? matchedAsset.name : candidate;
    createPatch.baseModel = resolvedBm;

    // 当底模在 Turbo 与非 Turbo 之间切换且未显式指定采样三要素时，自动联动推荐甜点参数
    const prevBm = shouldMerge ? prevDraft.create?.baseModel || "" : "";
    const nextIsTurbo = resolvedBm.toLowerCase().includes("turbo");
    const prevIsTurbo = prevBm.toLowerCase().includes("turbo");
    if (!shouldMerge || !prevBm || nextIsTurbo !== prevIsTurbo) {
      if (rawArgs.steps === undefined) createPatch.steps = nextIsTurbo ? 10 : 32;
      if (rawArgs.cfg === undefined) createPatch.cfg = nextIsTurbo ? 1.0 : 4.5;
      if (rawArgs.sampler === undefined) createPatch.sampler = nextIsTurbo ? "euler" : "er_sde";
    }
  }

  if (Array.isArray(rawArgs.loras)) {
    const normalizedLoras: LoraMount[] = [];
    for (const entry of rawArgs.loras) {
      const rawName = typeof entry === "string" ? entry.trim() : String(entry?.name || "").trim();
      if (!rawName || rawName.toLowerCase() === "none") continue;
      const withExt = rawName.toLowerCase().endsWith(".safetensors") ? rawName : `${rawName}.safetensors`;
      const hit =
        assets.loras.find((l) => l.name.toLowerCase() === withExt.toLowerCase()) ||
        assets.loras.find((l) => l.name.toLowerCase().startsWith(rawName.toLowerCase()));
      const finalName = hit ? hit.name : withExt;

      const rawModelWeight =
        typeof entry === "object" && entry !== null
          ? Number(entry.strengthModel ?? entry.weight ?? 0.9)
          : 0.9;
      const strengthModel = Math.round(Math.max(0, Math.min(1.5, Number.isFinite(rawModelWeight) ? rawModelWeight : 0.9)) * 100) / 100;
      const rawClipWeight =
        typeof entry === "object" && entry !== null && entry.strengthClip !== undefined
          ? Number(entry.strengthClip)
          : strengthModel;
      const strengthClip = Math.round(Math.max(0, Math.min(1.5, Number.isFinite(rawClipWeight) ? rawClipWeight : strengthModel)) * 100) / 100;

      normalizedLoras.push({ name: finalName, strengthModel, strengthClip });
    }
    createPatch.loras = normalizedLoras;
  }

  if (typeof rawArgs.aspectRatio === "string" && RATIO_DIMENSIONS[rawArgs.aspectRatio.trim()]) {
    const preset = RATIO_DIMENSIONS[rawArgs.aspectRatio.trim()];
    createPatch.width = preset.width;
    createPatch.height = preset.height;
  }
  if (rawArgs.width !== undefined && Number.isFinite(Number(rawArgs.width))) {
    createPatch.width = Math.max(512, Math.min(2048, Math.round(Number(rawArgs.width) / 64) * 64));
  }
  if (rawArgs.height !== undefined && Number.isFinite(Number(rawArgs.height))) {
    createPatch.height = Math.max(512, Math.min(2048, Math.round(Number(rawArgs.height) / 64) * 64));
  }

  if (!isEditFocused && rawArgs.steps !== undefined && Number.isFinite(Number(rawArgs.steps))) {
    createPatch.steps = Math.max(6, Math.min(60, Math.round(Number(rawArgs.steps))));
  }
  if (!isEditFocused && rawArgs.cfg !== undefined && Number.isFinite(Number(rawArgs.cfg))) {
    createPatch.cfg = Math.round(Math.max(1, Math.min(12, Number(rawArgs.cfg))) * 100) / 100;
  }
  if (typeof rawArgs.sampler === "string" && rawArgs.sampler.trim()) {
    const sp = rawArgs.sampler.trim();
    createPatch.sampler = sp === "dpmpp_2m_sde" ? "dpmpp_2m_sde_gpu" : sp;
  }
  if (rawArgs.seed !== undefined && Number.isFinite(Number(rawArgs.seed))) {
    const sd = Math.floor(Number(rawArgs.seed));
    createPatch.seed = sd < 0 ? -1 : sd;
  }

  let explicitRating: AnimaRating | undefined;
  if (
    typeof rawArgs.rating === "string" &&
    ["safe", "sensitive", "nsfw", "explicit"].includes(rawArgs.rating)
  ) {
    explicitRating = rawArgs.rating as AnimaRating;
    createPatch.rating = explicitRating;
    if (explicitRating !== "safe" && rawArgs.directDownload === undefined) {
      createPatch.directDownload = true;
      createPatch.provider = "colab_anima";
    } else if (explicitRating === "safe" && rawArgs.directDownload === undefined) {
      createPatch.directDownload = false;
    }
  }

  if (typeof rawArgs.directDownload === "boolean") {
    createPatch.directDownload = rawArgs.directDownload;
    if (rawArgs.directDownload) {
      createPatch.provider = "colab_anima";
    }
  }
  if (typeof rawArgs.skipGallery === "boolean") {
    createPatch.skipGallery = rawArgs.skipGallery;
  }
  if (typeof rawArgs.expandAdvanced === "boolean") {
    createPatch.expandAdvanced = rawArgs.expandAdvanced;
  }

  if (!isEditFocused && typeof rawArgs.prompt === "string") {
    const cleanPrompt = rawArgs.prompt.trim();
    const effectiveRating = explicitRating || (shouldMerge ? prevDraft.create?.rating : undefined);
    createPatch.prompt = effectiveRating ? applyAnimaRatingToPrompt(cleanPrompt, effectiveRating) : cleanPrompt;
  } else if (explicitRating && shouldMerge && prevDraft.create?.prompt) {
    createPatch.prompt = applyAnimaRatingToPrompt(prevDraft.create.prompt, explicitRating);
  }

  if (!isEditFocused && typeof rawArgs.negativePrompt === "string") {
    createPatch.negativePrompt = rawArgs.negativePrompt.trim();
  }

  // ---------------- 2. 改图页 (EditTab) 草稿规范化 ----------------
  const rawEdit =
    rawArgs.edit && typeof rawArgs.edit === "object" ? (rawArgs.edit as Record<string, any>) : {};
  const editPatch: WorkbenchEditDraft = {};

  const rawSourceId = rawEdit.sourceGalleryId ?? rawArgs.sourceGalleryId;
  if (typeof rawSourceId === "string" && rawSourceId.trim()) {
    const trimmedId = rawSourceId.trim();
    if (trimmedId.toLowerCase() === "latest") {
      const latest = gallery.listAll()[0];
      if (!latest) {
        throw new Error("当前画廊暂无可用作品，无法将改图原图设为 latest。");
      }
      editPatch.sourceGalleryId = latest.id;
    } else {
      const hit = gallery.getById(trimmedId);
      if (!hit) {
        const recentIds = gallery
          .listAll()
          .slice(0, 5)
          .map((g) => g.id)
          .join(", ");
        throw new Error(
          `未在画廊中找到作品 ID "${trimmedId}"。${recentIds ? `最近可用作品 ID: ${recentIds}` : "当前画廊为空。"}`
        );
      }
      editPatch.sourceGalleryId = hit.id;
    }
  }

  const rawEditMode = rawEdit.editMode ?? rawArgs.editMode;
  if (rawEditMode === "inpaint" || rawEditMode === "detailer" || rawEditMode === "semantic") {
    editPatch.editMode = rawEditMode as EditMode;
    if ((rawEditMode === "inpaint" || rawEditMode === "detailer") && !rawEdit.provider && !rawArgs.provider) {
      editPatch.provider = "colab_anima";
    }
  }

  const rawDetailerTarget = rawEdit.detailerTarget ?? rawArgs.detailerTarget;
  if (rawDetailerTarget === "eyes" || rawDetailerTarget === "hands" || rawDetailerTarget === "custom") {
    editPatch.detailerTarget = rawDetailerTarget as DetailerTarget;
    if (!editPatch.editMode && rawEditMode === undefined) {
      editPatch.editMode = "detailer";
      editPatch.provider = "colab_anima";
    }
    const preset = DETAILER_PRESETS[rawDetailerTarget as DetailerTarget];
    // 切换部位预设且未显式传入对应参数时，自动联动该部位甜点参数
    if (rawEdit.denoise === undefined && rawArgs.denoise === undefined) {
      editPatch.denoise = preset.denoise;
    }
    if (rawEdit.cropFactor === undefined && rawArgs.cropFactor === undefined) {
      editPatch.cropFactor = preset.cropFactor;
    }
    if (rawEdit.maskDilation === undefined && rawArgs.maskDilation === undefined) {
      editPatch.maskDilation = preset.maskDilation;
    }
    if (rawEdit.blendFeather === undefined && rawArgs.blendFeather === undefined) {
      editPatch.blendFeather = preset.blendFeather;
    }
    if (rawEdit.mergeRegions === undefined && rawArgs.mergeRegions === undefined) {
      editPatch.mergeRegions = preset.mergeRegions;
    }
    if (
      rawEdit.negativePrompt === undefined &&
      !(isEditFocused && typeof rawArgs.negativePrompt === "string")
    ) {
      editPatch.negativePrompt = preset.defaultNegative;
    }
  }

  const rawEditProvider = rawEdit.provider ?? (isEditFocused ? rawArgs.provider : undefined);
  if (
    typeof rawEditProvider === "string" &&
    ["colab_anima", "antigravity_native", "gemini_api", "openai_image"].includes(rawEditProvider)
  ) {
    editPatch.provider = rawEditProvider as ProviderId;
  }

  const rawEditPrompt = rawEdit.prompt ?? (isEditFocused ? rawArgs.prompt : undefined);
  if (typeof rawEditPrompt === "string") {
    editPatch.prompt = rawEditPrompt.trim();
  }

  const rawEditNeg = rawEdit.negativePrompt ?? (isEditFocused ? rawArgs.negativePrompt : undefined);
  if (typeof rawEditNeg === "string") {
    editPatch.negativePrompt = rawEditNeg.trim();
  }

  const rawDenoise = rawEdit.denoise ?? rawArgs.denoise;
  if (rawDenoise !== undefined && Number.isFinite(Number(rawDenoise))) {
    editPatch.denoise = Math.round(Math.max(0.1, Math.min(1.0, Number(rawDenoise))) * 100) / 100;
  }

  const rawEditSteps = rawEdit.steps ?? (isEditFocused ? rawArgs.steps : undefined);
  if (rawEditSteps !== undefined && Number.isFinite(Number(rawEditSteps))) {
    editPatch.steps = Math.max(6, Math.min(60, Math.round(Number(rawEditSteps))));
  }

  const rawEditCfg = rawEdit.cfg ?? (isEditFocused ? rawArgs.cfg : undefined);
  if (rawEditCfg !== undefined && Number.isFinite(Number(rawEditCfg))) {
    editPatch.cfg = Math.round(Math.max(1, Math.min(12, Number(rawEditCfg))) * 100) / 100;
  }

  const rawCropFactor = rawEdit.cropFactor ?? rawArgs.cropFactor;
  if (rawCropFactor !== undefined && Number.isFinite(Number(rawCropFactor))) {
    editPatch.cropFactor = Math.round(Math.max(1.2, Math.min(6.0, Number(rawCropFactor))) * 100) / 100;
  }

  const rawGuideSize = rawEdit.guideSize ?? rawArgs.guideSize;
  if (rawGuideSize !== undefined && Number.isFinite(Number(rawGuideSize))) {
    editPatch.guideSize = Math.max(512, Math.min(1280, Math.round(Number(rawGuideSize) / 16) * 16));
  }

  const rawMaskDilation = rawEdit.maskDilation ?? rawArgs.maskDilation;
  if (rawMaskDilation !== undefined && Number.isFinite(Number(rawMaskDilation))) {
    editPatch.maskDilation = Math.max(0, Math.min(64, Math.round(Number(rawMaskDilation))));
  }

  const rawBlendFeather = rawEdit.blendFeather ?? rawArgs.blendFeather;
  if (rawBlendFeather !== undefined && Number.isFinite(Number(rawBlendFeather))) {
    editPatch.blendFeather = Math.max(0, Math.min(48, Math.round(Number(rawBlendFeather))));
  }

  const rawMergeRegions = rawEdit.mergeRegions ?? rawArgs.mergeRegions;
  if (typeof rawMergeRegions === "boolean") {
    editPatch.mergeRegions = rawMergeRegions;
  }

  // ---------------- 3. 炼丹页 (TrainTab) 草稿规范化 ----------------
  const rawTrain =
    rawArgs.train && typeof rawArgs.train === "object" ? (rawArgs.train as Record<string, any>) : {};
  const trainPatch: WorkbenchTrainDraft = {};

  const rawProj = rawTrain.projectName ?? rawTrain.outputName;
  if (typeof rawProj === "string" && rawProj.trim()) {
    trainPatch.projectName = rawProj.trim();
  }
  if (typeof rawTrain.triggerWord === "string" && rawTrain.triggerWord.trim()) {
    trainPatch.triggerWord = rawTrain.triggerWord.trim();
  }
  if (typeof rawTrain.customDir === "string") {
    trainPatch.customDir = rawTrain.customDir.trim();
  }
  if (rawTrain.numRepeats !== undefined && Number.isFinite(Number(rawTrain.numRepeats))) {
    trainPatch.numRepeats = Math.max(1, Math.min(20, Math.round(Number(rawTrain.numRepeats))));
  }
  if (rawTrain.maxTrainEpochs !== undefined && Number.isFinite(Number(rawTrain.maxTrainEpochs))) {
    trainPatch.maxTrainEpochs = Math.max(2, Math.min(30, Math.round(Number(rawTrain.maxTrainEpochs))));
  }
  if (rawTrain.saveEveryNEpochs !== undefined && Number.isFinite(Number(rawTrain.saveEveryNEpochs))) {
    trainPatch.saveEveryNEpochs = Math.max(1, Math.min(10, Math.round(Number(rawTrain.saveEveryNEpochs))));
  }
  if (rawTrain.networkDim !== undefined && Number.isFinite(Number(rawTrain.networkDim))) {
    trainPatch.networkDim = Math.max(4, Math.min(128, Math.round(Number(rawTrain.networkDim))));
  }
  if (rawTrain.networkAlpha !== undefined && Number.isFinite(Number(rawTrain.networkAlpha))) {
    trainPatch.networkAlpha = Math.max(1, Math.min(128, Number(rawTrain.networkAlpha)));
  }
  if (
    typeof rawTrain.optimizer === "string" &&
    ["AdamW8bit", "Prodigy", "pytorch_optimizer.CAME"].includes(rawTrain.optimizer)
  ) {
    trainPatch.optimizer = rawTrain.optimizer as WorkbenchTrainDraft["optimizer"];
  }
  if (typeof rawTrain.learningRate === "string" && rawTrain.learningRate.trim()) {
    trainPatch.learningRate = rawTrain.learningRate.trim();
  }
  if (typeof rawTrain.autoUnassignAfterTrain === "boolean") {
    trainPatch.autoUnassignAfterTrain = rawTrain.autoUnassignAfterTrain;
  }

  const hasCreate = Object.keys(createPatch).length > 0;
  const hasEdit = Object.keys(editPatch).length > 0;
  const hasTrain = Object.keys(trainPatch).length > 0;

  let inferredTab: WorkspaceTab | undefined = explicitTab;
  if (!inferredTab) {
    if (hasTrain && !hasCreate && !hasEdit) inferredTab = "train";
    else if (hasEdit && !hasCreate) inferredTab = "edit";
    else if (hasCreate) inferredTab = "create";
  }

  const note =
    typeof rawArgs.note === "string" && rawArgs.note.trim() ? rawArgs.note.trim() : undefined;

  return config.saveWorkbenchDraft({
    targetTab: inferredTab,
    merge: shouldMerge,
    note,
    create: hasCreate ? createPatch : undefined,
    edit: hasEdit ? editPatch : undefined,
    train: hasTrain ? trainPatch : undefined
  });
}

const server = new Server(
  {
    name: "anima-forge",
    version: "0.1.0"
  },
  {
    capabilities: {
      tools: {},
      resources: {}
    }
  }
);

const PANE_META = {
  ui: { resourceUri: APP_RESOURCE_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Anima Forge", hideFloatingComposer: true },
      { type: "global", title: "Anima Forge" }
    ]
  }
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] }
};

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_RESOURCE_URI,
      name: "Anima Forge 云端生图·炼丹·改图工作台",
      description: "零本地大模型权重的 Anima 2B 生图、LoRA 炼丹与双模式改图交互面板",
      mimeType: "text/html;profile=mcp-app",
      _meta: {
        ui: {
          prefersBorder: false
        }
      }
    }
  ]
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  if (req.params.uri !== APP_RESOURCE_URI) {
    throw new Error(`未知资源 URI: ${req.params.uri}`);
  }
  const htmlPath = config.uiHtmlPath;
  const html = fs.existsSync(htmlPath)
    ? fs.readFileSync(htmlPath, "utf-8")
    : "<!doctype html><html><body><h3>Anima Forge UI 尚未构建，请运行 npm run build</h3></body></html>";

  return {
    contents: [
      {
        uri: APP_RESOURCE_URI,
        mimeType: "text/html;profile=mcp-app",
        text: html,
        _meta: {
          ui: {
            prefersBorder: false
          }
        }
      }
    ]
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "open_anima_forge",
      title: "Anima Forge",
      description:
        "打开 Anima Forge 纯云端生图、Anima LoRA 炼丹与一键改图工作台面板（可从侧边栏或全局视图启动，所有参数可选；也可同时附带 prompt 等草稿参数一键打开并预填工作台）。",
      inputSchema: {
        type: "object",
        properties: {
          tab: {
            type: "string",
            enum: ["create", "train", "edit", "gallery", "settings"],
            description: "初始打开的功能标签页"
          },
          probeColab: {
            type: "boolean",
            description: "是否立即查询 Google Colab OAuth 与活跃运行时状态"
          },
          prompt: {
            type: "string",
            description: "可选：打开工作台时同步预填的正向提示词（或改图指令）"
          },
          negativePrompt: {
            type: "string",
            description: "可选：打开工作台时同步预填的负面提示词"
          },
          baseModel: {
            type: "string",
            description: "可选：预选的 Anima 底模文件名"
          },
          loras: {
            type: "array",
            description: "可选：预挂载的 LoRA 列表",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                strengthModel: { type: "number" },
                strengthClip: { type: "number" }
              },
              required: ["name"]
            }
          },
          aspectRatio: {
            type: "string",
            enum: ["2:3", "1:1", "3:2", "9:16"],
            description: "可选：画面比例预设"
          },
          width: { type: "integer", description: "可选：精确宽度 (512~2048)" },
          height: { type: "integer", description: "可选：精确高度 (512~2048)" },
          steps: { type: "integer", description: "可选：采样步数 (6~60)" },
          cfg: { type: "number", description: "可选：CFG 引导强度 (1~12)" },
          sampler: { type: "string", description: "可选：采样器 (er_sde / euler_a / euler / dpmpp_2m_sde_gpu)" },
          seed: { type: "integer", description: "可选：随机种子 (-1 为随机)" }
        }
      },
      _meta: PANE_META
    },
    {
      name: "anima_set_workbench",
      title: "写入工作台提示词与参数",
      description:
        "将润色好的提示词、负面提示词及底模、LoRA 权重、画面比例/宽高、步数、CFG、采样器、种子、改图或炼丹参数写入 Anima Forge 工作台表单（不直接启动生图，供用户在工作台预览、微调并手动滑动开始创作；已打开的工作台会自动实时填入）。",
      inputSchema: {
        type: "object",
        properties: {
          tab: {
            type: "string",
            enum: ["create", "edit", "train", "gallery", "settings"],
            description: "写入后工作台自动切换到的目标标签页（省略时按写入字段自动推断，默认 create）"
          },
          merge: {
            type: "boolean",
            description: "是否与工作台现有参数增量合并（默认 true；设为 false 时先重置未传项为默认值再写入）"
          },
          note: {
            type: "string",
            description: "可选：在工作台顶部提示条展示的一句话变更说明（例如：已按 Anima 规范写入蓝海晴夜景提示词与采样参数）"
          },
          provider: {
            type: "string",
            enum: ["colab_anima", "antigravity_native", "gemini_api", "openai_image"],
            description: "绘图后端（如 colab_anima / antigravity_native / gemini_api / openai_image）"
          },
          prompt: {
            type: "string",
            description: "正向提示词（Anima 推荐首位质量词与分级标签 + 角色触发词 + 无下划线英文标签 + 自然语言细节；若 tab='edit' 则作为改图提示词/指令）"
          },
          negativePrompt: {
            type: "string",
            description: "负面提示词"
          },
          baseModel: {
            type: "string",
            description: "Anima 底模文件名（如 anima-aesthetic-v1.1.safetensors / anima-turbo-v1.2b.safetensors / anima-base-v1.0.safetensors，支持 aesthetic / turbo / base 简写）"
          },
          loras: {
            type: "array",
            description: "要挂载到工作台圆环与列表的 LoRA 数组（传空数组 [] 可清空当前已挂载 LoRA）",
            items: {
              type: "object",
              properties: {
                name: { type: "string", description: "LoRA 文件名（如 lanhaiqing_anima_v1.safetensors，可省略后缀）" },
                strengthModel: { type: "number", description: "模型权重 0~1.5（默认 0.9）" },
                strengthClip: { type: "number", description: "CLIP 权重 0~1.5（默认与 strengthModel 一致）" },
                weight: { type: "number", description: "strengthModel 与 strengthClip 的统一简写别名" }
              },
              required: ["name"]
            }
          },
          aspectRatio: {
            type: "string",
            enum: ["2:3", "1:1", "3:2", "9:16"],
            description: "快捷画面比例预设（2:3=832x1216 竖幅, 1:1=1024x1024 方幅, 3:2=1216x832 横幅, 9:16=768x1344 长竖）"
          },
          width: { type: "integer", description: "精确宽度 px（512~2048，64 的倍数，如 832）" },
          height: { type: "integer", description: "精确高度 px（512~2048，64 的倍数，如 1216）" },
          steps: { type: "integer", description: "采样步数（6~60，Aesthetic 推荐 32，Turbo 推荐 10）" },
          cfg: { type: "number", description: "CFG 引导强度（1~12，Aesthetic 推荐 4.5，Turbo 推荐 1.0）" },
          sampler: {
            type: "string",
            enum: ["er_sde", "euler_a", "euler", "dpmpp_2m_sde_gpu"],
            description: "采样器（er_sde 线条锐利 / euler_a 柔和 2.5D / euler 适配 Turbo）"
          },
          seed: { type: "integer", description: "随机种子（-1 表示随机）" },
          rating: {
            type: "string",
            enum: ["safe", "sensitive", "nsfw", "explicit"],
            description: "Anima 内容分级标签（设置非 safe 分级时自动开启工作台直通模式并同步提示词分级词）"
          },
          directDownload: {
            type: "boolean",
            description: "是否开启直通模式（跳过 Google Drive 云盘直存本机 Downloads）"
          },
          skipGallery: {
            type: "boolean",
            description: "直通模式下是否同时跳过写入本地画廊历史"
          },
          expandAdvanced: {
            type: "boolean",
            description: "是否在工作台中自动展开「高级选项」折叠框以便用户直观检视高级采样参数"
          },
          edit: {
            type: "object",
            description: "可选：写入「改图」标签页的原图与参数配置（支持局部放大精修 detailer 修眼/修手预设）",
            properties: {
              sourceGalleryId: {
                type: "string",
                description: "要载入改图画板的画廊作品 ID（传 'latest' 可自动载入最新一张画廊作品）"
              },
              editMode: {
                type: "string",
                enum: ["detailer", "inpaint", "semantic"],
                description:
                  "改图模式：detailer (局部裁剪超分精修 + 零损回贴，推荐修眼/修手)、inpaint (常规局部重绘) 或 semantic (免遮罩自然语言语义改图)"
              },
              detailerTarget: {
                type: "string",
                enum: ["eyes", "hands", "custom"],
                description: "局部放大精修部位预设：eyes (修眼)、hands (修手)、custom (通用细节)"
              },
              provider: {
                type: "string",
                enum: ["colab_anima", "antigravity_native", "gemini_api", "openai_image"]
              },
              prompt: { type: "string", description: "重绘目标提示词或自然语言修改指令" },
              negativePrompt: { type: "string", description: "重绘负面提示词（修手建议含解剖纠偏词）" },
              denoise: { type: "number", description: "重绘幅度 0.1~1.0（修眼推荐 0.36~0.42，修手推荐 0.58~0.68）" },
              cropFactor: { type: "number", description: "Detailer 包围盒上下文扩边倍率（修眼 2.2，修手 2.6）" },
              guideSize: { type: "integer", description: "Detailer 放大采样短边尺寸（默认 832）" },
              maskDilation: { type: "integer", description: "Detailer 遮罩外扩缓冲像素（修眼 0，修手 8）" },
              blendFeather: { type: "integer", description: "Detailer 本机零损回贴羽化宽度 px（修眼 4，修手 10）" },
              mergeRegions: {
                type: "boolean",
                description: "是否合并多处涂抹为同一裁片（双眼默认 true，左右分立双手建议 false）"
              }
            }
          },
          train: {
            type: "object",
            description: "可选：写入「炼丹」标签页的 Anima 2B LoRA 训练参数配置",
            properties: {
              projectName: { type: "string", description: "输出 LoRA 项目名称（如 lanhaiqing_anima_v2）" },
              triggerWord: { type: "string", description: "锁定首位的唯一角色/画风触发词" },
              customDir: { type: "string", description: "本地训练素材目录路径" },
              numRepeats: { type: "integer", description: "单图重复次数 (1~20)" },
              maxTrainEpochs: { type: "integer", description: "训练总轮数 (2~30)" },
              saveEveryNEpochs: { type: "integer", description: "每几轮保存并采样预览 (1~10)" },
              networkDim: { type: "integer", description: "LoRA Rank（推荐 16 或 32）" },
              networkAlpha: { type: "number", description: "LoRA Alpha（推荐 16）" },
              optimizer: {
                type: "string",
                enum: ["AdamW8bit", "Prodigy", "pytorch_optimizer.CAME"]
              },
              learningRate: { type: "string", description: "学习率（如 8e-5）" },
              autoUnassignAfterTrain: { type: "boolean", description: "完训后是否自动释放 Colab GPU" }
            }
          }
        }
      }
    },
    {
      name: "anima_open_webui",
      title: "启动或打开本地浏览器 WebUI 工作台",
      description:
        "在本地 127.0.0.1 启动（或复用已运行的）Anima Forge 独立浏览器全屏 WebUI 服务，支持在系统默认浏览器中直接打开，并与 MCP 插件实时共享画廊、Colab 连接及工作台草稿。",
      inputSchema: {
        type: "object",
        properties: {
          port: {
            type: "integer",
            description: "可选：首选本地监听端口（默认 7860，若被占用将自动复用同实例或顺延空闲端口）"
          },
          openBrowser: {
            type: "boolean",
            description: "是否在系统默认浏览器中立即打开 WebUI 页面（默认 true）"
          },
          tab: {
            type: "string",
            enum: ["create", "train", "edit", "gallery", "settings"],
            description: "可选：打开 WebUI 时默认定位的功能标签页"
          }
        }
      }
    },
    {
      name: "anima_colab_status",
      title: "查询 Colab 与云盘权重状态",
      description:
        "查询 Google Colab 登录态、活跃 GPU 运行时、单卡双态模式（ComfyUI 生图 / LoRA 炼丹）以及 Google Drive 中可直接零下载复用的 Anima 底模与 LoRA 列表。",
      inputSchema: {
        type: "object",
        properties: {
          probeCli: {
            type: "boolean",
            description: "是否调用 google-colab-cli 实时探测云端会话（默认 true）"
          }
        }
      }
    },
    {
      name: "anima_colab_control",
      title: "调度 Colab GPU 与单卡双态切换",
      description:
        "执行 Colab 登录、一键申请 T4/L4/A100 GPU、一键接管网页已开 GPU、挂载云盘共享权重、切换生图/炼丹模式或释放算力停止计费。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "login",
              "connect",
              "adopt",
              "mount_drive",
              "switch_inference",
              "reload_loras",
              "stop_training",
              "unassign"
            ],
            description: "控制动作"
          },
          gpu: {
            type: "string",
            enum: ["T4", "L4", "A100"],
            description: "申请的 GPU 型号（默认 T4）"
          },
          highMem: {
            type: "boolean",
            description: "是否请求高内存机型"
          },
          endpoint: {
            type: "string",
            description: "指定要接管或释放的 Colab endpoint（可选）"
          },
          variants: {
            type: "array",
            items: { type: "string" },
            description: "需装载到 ComfyUI 的 Anima 扩散底模文件名列表"
          }
        },
        required: ["action"]
      }
    },
    {
      name: "anima_generate_image",
      title: "云端生图 (Anima / 多模型)",
      description:
        "使用云端 Colab Anima 2B（支持多 LoRA 挂载，直接复用云盘已有底模与蓝海晴等角色 LoRA）或 Gemini / OpenAI BYOK 接口生成图片并自动归档至本地画廊。",
      inputSchema: {
        type: "object",
        properties: {
          provider: {
            type: "string",
            enum: ["colab_anima", "gemini_api", "openai_image"],
            description: "绘图后端（默认 colab_anima）"
          },
          prompt: {
            type: "string",
            description: "正向提示词（Anima 推荐无下划线英文标签 + 自然语言组合，首位放质量词与角色触发词）"
          },
          negativePrompt: {
            type: "string",
            description: "负面提示词"
          },
          baseModel: {
            type: "string",
            description: "Anima 底模文件名，如 anima-aesthetic-v1.1.safetensors / anima-turbo-v1.2b.safetensors / anima-base-v1.0.safetensors"
          },
          loras: {
            type: "array",
            description: "要挂载的云盘 LoRA 列表",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                strengthModel: { type: "number" },
                strengthClip: { type: "number" }
              },
              required: ["name"]
            }
          },
          width: { type: "integer", description: "图像宽度 (512~1536，推荐竖图 832)" },
          height: { type: "integer", description: "图像高度 (512~1536，推荐竖图 1216)" },
          steps: { type: "integer", description: "采样步数 (Aesthetic 推荐 32，Turbo 推荐 10)" },
          cfg: { type: "number", description: "CFG 引导系数 (Aesthetic 推荐 4.5，Turbo 推荐 1.0)" },
          sampler: { type: "string", description: "采样器 (推荐 er_sde / euler_a / euler)" },
          seed: { type: "integer", description: "随机种子 (-1 为随机)" },
          rating: {
            type: "string",
            enum: ["safe", "sensitive", "nsfw", "explicit"],
            description: "Anima 原生内容分级标签（默认 safe；开启 NSFW 生成时可选 sensitive / nsfw / explicit）"
          },
          directDownload: {
            type: "boolean",
            description: "不传 Google Drive 云盘、自动抹除远端 ComfyUI 临时缓存，并将原图直接保存至本机系统 Downloads 下载目录"
          },
          skipGallery: {
            type: "boolean",
            description: "无痕模式：不写入本地工作台画廊历史（仅直存至本机 Downloads 下载目录）"
          }
        },
        required: ["prompt"]
      }
    },
    {
      name: "anima_edit_image",
      title: "一键改图 (局部放大精修 / 局部重绘 / 语义修图)",
      description:
        "对画廊中的已有作品进行二次改图，自动建立父子版本树保留原图。支持局部裁剪超分零损精修 (editMode='detailer'，专治修眼/修手，蒙版外 RGBA 零误差)、常规局部 Mask 重绘 (editMode='inpaint') 与免遮罩自然语言语义改图 (gemini_api / openai_image)。",
      inputSchema: {
        type: "object",
        properties: {
          provider: {
            type: "string",
            enum: ["colab_anima", "gemini_api", "openai_image"]
          },
          sourceGalleryId: {
            type: "string",
            description: "画廊中原图作品的 ID"
          },
          editMode: {
            type: "string",
            enum: ["detailer", "inpaint", "semantic"],
            description: "改图子模式：detailer (局部裁剪放大到 832 重绘并像素级零损贴回)、inpaint (全图潜空间重绘)、semantic (多模态语义改图)"
          },
          detailerTarget: {
            type: "string",
            enum: ["eyes", "hands", "custom"],
            description: "当 editMode='detailer' 时的部位预设（eyes 修眼 / hands 修手 / custom 通用细节）"
          },
          prompt: {
            type: "string",
            description: "修改后的目标提示词或自然语言修图指令"
          },
          negativePrompt: { type: "string" },
          maskDataUrl: {
            type: "string",
            description: "可选（detailer 模式必填）：黑底白斑 PNG DataURL 遮罩（白色区域为局部重绘区）"
          },
          denoise: {
            type: "number",
            description: "重绘幅度 0.1~1.0（修眼推荐 0.38，修手推荐 0.62，常规重绘默认 0.65）"
          },
          cropFactor: {
            type: "number",
            description: "Detailer 上下文扩边倍率（1.2~6.0，修眼默认 2.2，修手默认 2.6）"
          },
          guideSize: {
            type: "integer",
            description: "Detailer 放大采样短边引导尺寸（默认 832）"
          },
          maskDilation: {
            type: "integer",
            description: "Detailer 遮罩外扩缓冲像素（修眼默认 0，修手默认 8）"
          },
          blendFeather: {
            type: "integer",
            description: "Detailer 本机零损回贴边缘羽化宽度 px（修眼默认 4，修手默认 10）"
          },
          mergeRegions: {
            type: "boolean",
            description: "Detailer 是否将多处涂抹块合并为单一上下文裁片（双眼默认 true，左右分立双手默认 false）"
          },
          steps: { type: "integer" },
          cfg: { type: "number" },
          sampler: { type: "string" },
          seed: { type: "integer" },
          baseModel: { type: "string" }
        },
        required: ["sourceGalleryId", "prompt"]
      }
    },
    {
      name: "anima_import_to_gallery",
      title: "归档外部或 Nano Banana 图片至画廊版本树",
      description:
        "将本机文件（如 Antigravity 内置 image-generator Nano Banana 生成的图片或云盘样图）导入 Anima Forge 画廊，可选绑定 parentId 挂接为改图子节点。",
      inputSchema: {
        type: "object",
        properties: {
          filePath: {
            type: "string",
            description: "本地图片绝对路径"
          },
          prompt: {
            type: "string",
            description: "生成或改图提示词记录"
          },
          parentId: {
            type: "string",
            description: "若为改图产物，填入原图作品 ID 以挂入版本树"
          },
          provider: {
            type: "string",
            enum: ["antigravity_native", "colab_anima", "gemini_api", "openai_image"]
          }
        },
        required: ["filePath", "prompt"]
      }
    },
    {
      name: "anima_dataset_manage",
      title: "Anima 炼丹数据集检查、打标与云盘同步",
      description:
        "本地零 GPU 备料工具：检查数据集分辨率与比例、批量写入首位触发词特征解耦标签（适配 Anima Qwen3 0.6B），并一键同步到 Google Drive 供 Colab 训练。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["inspect", "save_captions", "sync_to_drive"]
          },
          projectName: {
            type: "string",
            description: "数据集项目名（如 lanhaiqing_v2）"
          },
          triggerWord: {
            type: "string",
            description: "角色或画风唯一触发词（自动锁定在标签首位）"
          },
          customDir: {
            type: "string",
            description: "可选：自定义本地素材文件夹路径"
          },
          captions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                fileName: { type: "string" },
                caption: { type: "string" }
              },
              required: ["fileName", "caption"]
            }
          }
        },
        required: ["action", "projectName"]
      }
    },
    {
      name: "anima_train_lora",
      title: "启动或监控云端 Anima LoRA 炼丹",
      description:
        "在当前 Colab GPU 上自动关闭 ComfyUI 释放显存，复用云盘 anima-base-v1.0 + qwen_3_06b_base + qwen_image_vae 启动 LoRA 训练，自动转换 ComfyUI 兼容格式并实时回传 Loss 与样图。",
      inputSchema: {
        type: "object",
        properties: {
          outputName: { type: "string", description: "输出 LoRA 名称（如 lanhaiqing_anima_v2）" },
          datasetDir: {
            type: "string",
            description: "Colab 上的云盘训练集路径（默认 /content/drive/MyDrive/Anima-Forge/datasets/<outputName>）"
          },
          triggerWord: { type: "string", description: "首位触发词" },
          numRepeats: { type: "integer", description: "单图重复次数（默认 5）" },
          maxTrainEpochs: { type: "integer", description: "总训练轮数（默认 10）" },
          saveEveryNEpochs: { type: "integer", description: "每几轮保存并采样预览图（默认 2）" },
          networkDim: { type: "integer", description: "LoRA Rank（推荐 16 或 32）" },
          networkAlpha: { type: "number", description: "LoRA Alpha（推荐 16）" },
          optimizer: {
            type: "string",
            enum: ["AdamW8bit", "Prodigy", "pytorch_optimizer.CAME"],
            description: "优化器（默认 AdamW8bit）"
          },
          learningRate: { type: "string", description: "学习率（默认 8e-5）" },
          autoUnassignAfterTrain: {
            type: "boolean",
            description: "完训且权重同步云盘后是否由 Watchdog 自动关机释放算力"
          }
        },
        required: ["outputName"]
      }
    },
    // ======================== App-Only 高频 UI 交互内部工具 ========================
    {
      name: "app_open_webui",
      description: "从 MCP 内嵌面板顶栏一键拉起并在系统默认浏览器打开全屏独立 WebUI",
      inputSchema: {
        type: "object",
        properties: {
          tab: { type: "string", enum: ["create", "train", "edit", "gallery", "settings"] }
        }
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_polish_prompt",
      description: "在独立浏览器 WebUI 模式下使用已配置的 BYOK API Key 按 Anima 2B 规范润色提示词并写回工作台",
      inputSchema: {
        type: "object",
        properties: {
          prompt: { type: "string" },
          loras: { type: "array", items: { type: "string" } },
          rating: { type: "string", enum: ["safe", "sensitive", "nsfw", "explicit"] }
        },
        required: ["prompt"]
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_get_draft",
      description: "轻量轮询模型最新写入的工作台提示词与参数草稿版本（内存命中，微秒级响应）",
      inputSchema: {
        type: "object",
        properties: {
          sinceRevision: { type: "integer" }
        }
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_get_state",
      description: "获取工作台完整实时快照",
      inputSchema: {
        type: "object",
        properties: {
          probeCli: { type: "boolean" }
        }
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_get_gallery_image",
      description: "按作品 ID 读取画廊原图 DataURL 与版本树上下游",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          skipDataUrl: { type: "boolean" }
        },
        required: ["id"]
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_gallery_action",
      description: "画廊收藏、删除或一键从本机云盘导入历史样图",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["toggle_favorite", "delete", "sync_drive_samples"] },
          id: { type: "string" }
        },
        required: ["action"]
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_upload_local_image",
      description:
        "从 WebUI 或面板本地上传图片（PNG/JPG/WebP DataURL）归档至画廊，自动还原 ComfyUI PNG 内嵌提示词与 LoRA 元数据，并可直接送入改图画板。",
      inputSchema: {
        type: "object",
        properties: {
          dataUrl: { type: "string" },
          fileName: { type: "string" },
          prompt: { type: "string" },
          parentId: { type: "string" }
        },
        required: ["dataUrl"]
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_save_settings",
      description: "保存云盘共享目录、Watchdog 超时与 BYOK API 密钥配置",
      inputSchema: {
        type: "object",
        properties: {
          driveRoots: { type: "array", items: { type: "string" } },
          localDriveMount: { type: "string" },
          defaultGpu: { type: "string", enum: ["T4", "L4", "A100"] },
          highMem: { type: "boolean" },
          idleTimeoutMinutes: { type: "integer" },
          autoUnassignAfterTrain: { type: "boolean" },
          hfEndpoint: { type: "string" },
          defaultProvider: {
            type: "string",
            enum: ["colab_anima", "antigravity_native", "gemini_api", "openai_image"]
          },
          defaultBaseModel: { type: "string" },
          geminiModel: { type: "string" },
          openaiBaseUrl: { type: "string" },
          openaiModel: { type: "string" },
          geminiApiKey: { type: "string" },
          openaiApiKey: { type: "string" }
        }
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_get_train_sample",
      description: "读取远端 Colab 训练产出的预览验证样图 Base64",
      inputSchema: {
        type: "object",
        properties: {
          remotePath: { type: "string" }
        },
        required: ["remotePath"]
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_start_image_job",
      description: "异步启动云端生图或改图任务（立即返回 jobId，彻底避免长耗时采样触发 60s RPC 超时）",
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["generate", "edit"] },
          payload: { type: "object" }
        },
        required: ["kind", "payload"]
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_poll_image_job",
      description: "轮询异步生图/改图任务实时步数进度与完成结果",
      inputSchema: {
        type: "object",
        properties: {
          jobId: { type: "string" }
        },
        required: ["jobId"]
      },
      _meta: APP_ONLY_META
    },
    {
      name: "app_local_file_action",
      description: "将作品直接下载保存至本机 Downloads 文件夹，或在系统资源管理器中高亮打开本地文件位置",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["save_to_downloads", "reveal"] },
          id: { type: "string" }
        },
        required: ["action", "id"]
      },
      _meta: APP_ONLY_META
    }
  ]
}));

async function executeToolCall(name: string, rawArgs?: Record<string, any>): Promise<ToolCallResponse> {
  const args = (rawArgs || {}) as Record<string, any>;

  try {
    switch (name) {
      case "open_anima_forge": {
        let updatedDraft: WorkbenchDraft | null = null;
        if (hasAnyDraftPayload(args)) {
          updatedDraft = await normalizeAndPersistWorkbenchDraft(args);
          webUiRef?.broadcastDraft(updatedDraft);
        }
        const tab = (args.tab as WorkspaceTab) || updatedDraft?.targetTab || "create";
        const snap = await buildWorkspaceSnapshot(tab, Boolean(args.probeColab));
        const ditCount = snap.assets.baseModels.filter((m) => m.category === "diffusion_models").length;
        const draftSuffix = updatedDraft
          ? ` 已同步写入工作台草稿 (revision #${updatedDraft.revision})。`
          : "";
        return {
          content: [
            {
              type: "text",
              text:
                `Anima Forge 工作台已打开（当前标签页: ${tab}）。${draftSuffix}` +
                ` 已发现可复用云盘底模组件 ${snap.assets.baseModels.length} 个（含扩散主模型 ${ditCount} 个）、` +
                `ComfyUI 格式 LoRA ${snap.assets.loras.length} 个，画廊作品 ${snap.gallery.length} 张。`
            }
          ],
          structuredContent: snap
        };
      }

      case "anima_open_webui":
      case "app_open_webui": {
        const shouldOpen = args.openBrowser !== false;
        const tabQuery =
          typeof args.tab === "string" &&
          ["create", "train", "edit", "gallery", "settings"].includes(args.tab)
            ? `?tab=${encodeURIComponent(args.tab)}`
            : "";
        const handle = await startOrReuseWebUiServer({
          config,
          gallery,
          executeTool: executeToolCall,
          preferredPort: typeof args.port === "number" ? args.port : undefined,
          openBrowser: false
        });
        if (!handle.reusedExistingProcess) {
          webUiRef = handle;
        }
        const targetUrl = `${handle.url}/${tabQuery}`;
        if (shouldOpen) {
          openUrlInSystemBrowser(targetUrl);
        }
        return {
          content: [
            {
              type: "text",
              text:
                `🌐 Anima Forge 独立浏览器 WebUI 已就绪: ${targetUrl}\n` +
                `- 状态: ${handle.reusedExistingProcess ? "复用已运行实例" : "本机回环已启动"}\n` +
                `- 外部模型 REST 写入端点: POST ${handle.url}/api/workbench`
            }
          ],
          structuredContent: {
            ok: true,
            url: targetUrl,
            baseUrl: handle.url,
            port: handle.port,
            reused: handle.reusedExistingProcess
          }
        };
      }

      case "app_polish_prompt": {
        const rawDraft = String(args.prompt || "").trim();
        if (!rawDraft) {
          throw new Error("请先输入需要润色的画面构想或草稿提示词");
        }
        const rating: AnimaRating =
          typeof args.rating === "string" && ["safe", "sensitive", "nsfw", "explicit"].includes(args.rating)
            ? (args.rating as AnimaRating)
            : "safe";
        const loraNames = Array.isArray(args.loras) ? args.loras.map((x: unknown) => String(x)) : [];
        const polished = await polishAnimaPromptViaByok({
          draftPrompt: rawDraft,
          loraNames,
          rating
        });
        const draft = await normalizeAndPersistWorkbenchDraft({
          tab: "create",
          merge: true,
          prompt: polished,
          rating,
          note: "已完成 Anima 2B 规范提示词润色并回填工作台。"
        });
        webUiRef?.broadcastDraft(draft);
        return {
          content: [{ type: "text", text: polished }],
          structuredContent: { ok: true, prompt: polished, draft }
        };
      }

      case "anima_set_workbench": {
        if (!hasAnyDraftPayload(args) && args.tab === undefined && args.merge !== false) {
          throw new Error("请至少提供一项要写入工作台的提示词、采样参数、改图配置、炼丹配置或目标标签页 (tab)。");
        }
        const draft = await normalizeAndPersistWorkbenchDraft(args);
        webUiRef?.broadcastDraft(draft);
        const targetTab = draft.targetTab || "create";
        const summaryLines: string[] = [
          `✅ 已将提示词与参数写入 Anima Forge 工作台（草稿版本 #${draft.revision}，目标标签页: ${targetTab}，模式: ${draft.merge ? "增量合并" : "重置覆盖"}）。`
        ];
        if (draft.create) {
          const c = draft.create;
          if (c.prompt !== undefined) summaryLines.push(`- 正向提示词: ${c.prompt}`);
          if (c.negativePrompt !== undefined) summaryLines.push(`- 负面提示词: ${c.negativePrompt}`);
          const modelParts: string[] = [];
          if (c.provider) modelParts.push(`后端=${c.provider}`);
          if (c.baseModel) modelParts.push(`底模=${c.baseModel}`);
          if (c.loras) {
            modelParts.push(
              `LoRA=${c.loras.length > 0 ? c.loras.map((l) => `${l.name}@${l.strengthModel}`).join(", ") : "(无)"}`
            );
          }
          if (modelParts.length > 0) summaryLines.push(`- 模型配置: ${modelParts.join(" · ")}`);

          const paramParts: string[] = [];
          if (c.width && c.height) paramParts.push(`${c.width}×${c.height}`);
          if (c.steps !== undefined) paramParts.push(`Steps=${c.steps}`);
          if (c.cfg !== undefined) paramParts.push(`CFG=${c.cfg}`);
          if (c.sampler) paramParts.push(`Sampler=${c.sampler}`);
          if (c.seed !== undefined) paramParts.push(`Seed=${c.seed}`);
          if (c.rating) paramParts.push(`Rating=${c.rating}`);
          if (c.directDownload !== undefined) paramParts.push(`直通模式=${c.directDownload ? "开启" : "关闭"}`);
          if (paramParts.length > 0) summaryLines.push(`- 采样参数: ${paramParts.join(" · ")}`);
        }
        if (draft.edit) {
          const e = draft.edit;
          summaryLines.push(
            `- 改图配置: 源作品=${e.sourceGalleryId || "(保持当前预览)"} · 模式=${e.editMode || "inpaint"} · 幅度=${e.denoise ?? 0.65}${e.prompt ? ` · 指令=${e.prompt}` : ""}`
          );
        }
        if (draft.train) {
          const t = draft.train;
          summaryLines.push(
            `- 炼丹配置: 项目=${t.projectName || "(保持当前)"} · 触发词=${t.triggerWord || "(保持当前)"}${t.networkDim ? ` · Rank=${t.networkDim}/Alpha=${t.networkAlpha ?? 16}` : ""}${t.learningRate ? ` · LR=${t.learningRate}` : ""}`
          );
        }
        summaryLines.push(
          "提示：已打开的工作台会自动实时填入上述参数；若用户尚未打开工作台面板，可调用 open_anima_forge 在侧边栏唤起面板。"
        );

        return {
          content: [{ type: "text", text: summaryLines.join("\n") }],
          structuredContent: { ok: true, draft }
        };
      }

      case "anima_colab_status": {
        const st = await colab.getStatus(args.probeCli !== false);
        const assets = await colab.getMergedAssets();
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  loggedIn: st.loggedIn,
                  connected: st.connected,
                  mode: st.mode,
                  statusMessage: st.statusMessage,
                  gpu: st.gpu,
                  assignments: st.assignments,
                  reusableBaseModels: assets.baseModels.map((b) => `${b.name} (${b.sizeMb} MB)`),
                  reusableLoras: assets.loras.map((l) => `${l.name} (${l.sizeMb} MB)`),
                  trainJob: st.trainJob
                },
                null,
                2
              )
            }
          ],
          structuredContent: { colab: st, assets }
        };
      }

      case "anima_colab_control": {
        const action = String(args.action);
        let result: Record<string, unknown>;
        if (action === "login") {
          result = await colab.login();
        } else if (action === "connect") {
          result = await colab.connectRuntime({
            gpu: args.gpu,
            highMem: args.highMem,
            adoptExisting: false,
            variants: args.variants
          });
        } else if (action === "adopt") {
          result = await colab.connectRuntime({
            adoptExisting: true,
            endpoint: args.endpoint,
            variants: args.variants
          });
        } else if (action === "mount_drive") {
          result = await colab.triggerDriveMount();
        } else if (action === "switch_inference") {
          result = await colab.switchToInference(args.variants);
        } else if (action === "reload_loras") {
          result = await colab.reloadLoras();
        } else if (action === "stop_training") {
          result = await colab.stopTraining();
        } else if (action === "unassign") {
          result = await colab.unassignRuntime();
        } else {
          throw new Error(`不支持的控制动作: ${action}`);
        }
        const snap = await buildWorkspaceSnapshot("create", false);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: { result, snapshot: snap }
        };
      }

      case "anima_generate_image": {
        const loras: LoraMount[] = Array.isArray(args.loras)
          ? args.loras.map((l: any) => ({
              name: String(l.name),
              strengthModel: Number(l.strengthModel ?? 0.9),
              strengthClip: Number(l.strengthClip ?? l.strengthModel ?? 0.9)
            }))
          : [];
        const item = await providers.generate({
          provider: args.provider as ProviderId | undefined,
          prompt: String(args.prompt),
          negativePrompt: args.negativePrompt,
          baseModel: args.baseModel,
          loras,
          width: args.width,
          height: args.height,
          steps: args.steps,
          cfg: args.cfg,
          sampler: args.sampler,
          seed: args.seed,
          rating: args.rating as AnimaRating | undefined,
          directDownload: Boolean(args.directDownload),
          skipGallery: Boolean(args.skipGallery)
        });
        const storageDesc = item.ephemeral
          ? `🔒 无痕直下成功（未上传云盘 · 未写入画廊 · 远端临时缓存已抹除）！\n- 直下本机路径: ${item.downloadPath || item.filePath}`
          : item.downloadPath
            ? `✅ 生图成功（未上传云盘 · 已直存本机下载目录并归档本地画廊）！\n- 直下本机路径: ${item.downloadPath}`
            : `✅ 生图成功并已入库画廊！\n- 本地路径: ${item.filePath}`;
        return {
          content: [
            {
              type: "text",
              text: `${storageDesc}\n- 作品 ID: ${item.id}\n- 分辨率: ${item.width}x${item.height}\n- 底模: ${item.baseModel}`
            }
          ],
          structuredContent: { item }
        };
      }

      case "anima_edit_image": {
        const item = await providers.edit({
          provider: args.provider as ProviderId | undefined,
          sourceGalleryId: String(args.sourceGalleryId),
          editMode: args.editMode as EditMode | undefined,
          detailerTarget: args.detailerTarget as DetailerTarget | undefined,
          prompt: String(args.prompt),
          negativePrompt: args.negativePrompt,
          maskDataUrl: args.maskDataUrl,
          denoise: args.denoise,
          cropFactor: args.cropFactor,
          guideSize: args.guideSize,
          maskDilation: args.maskDilation,
          blendFeather: args.blendFeather,
          mergeRegions: args.mergeRegions,
          steps: args.steps,
          cfg: args.cfg,
          sampler: args.sampler,
          seed: args.seed,
          baseModel: args.baseModel
        });
        return {
          content: [
            {
              type: "text",
              text: `✅ 改图成功并已挂入版本树！\n- 新作品 ID: ${item.id} (父节点: ${item.parentId})\n- 模式: ${item.mode}\n- 本地路径: ${item.filePath}`
            }
          ],
          structuredContent: { item }
        };
      }

      case "anima_import_to_gallery": {
        const fp = String(args.filePath);
        if (!fs.existsSync(fp)) {
          throw new Error(`要导入的图片文件不存在: ${fp}`);
        }
        const buf = fs.readFileSync(fp);
        const dims = inspectImageDimensions(buf);
        const meta = extractComfyPngMetadata(buf);
        const rawExt = path.extname(fp).toLowerCase();
        const ext = (rawExt === ".webp" ? ".webp" : rawExt === ".jpg" || rawExt === ".jpeg" ? ".jpg" : ".png") as
          | ".png"
          | ".webp"
          | ".jpg";
        const item = gallery.saveImage({
          imageBuffer: buf,
          ext,
          parentId: args.parentId || null,
          provider: (args.provider as ProviderId) || (meta.baseModel ? "colab_anima" : "antigravity_native"),
          mode: args.parentId ? "semantic_edit" : "import",
          prompt: String(args.prompt || meta.prompt || path.basename(fp)),
          negativePrompt: meta.negativePrompt,
          editInstruction: args.parentId ? String(args.prompt) : undefined,
          baseModel:
            meta.baseModel ||
            (args.provider === "antigravity_native" ? "nano-banana" : config.getSettings().defaultBaseModel),
          loras: meta.loras,
          width: dims.width,
          height: dims.height,
          steps: meta.steps,
          cfg: meta.cfg,
          sampler: meta.sampler,
          seed: meta.seed,
          rating: meta.rating
        });
        return {
          content: [
            {
              type: "text",
              text: `✅ 已将图片归档至 Anima Forge 画廊 (ID: ${item.id}, 父节点: ${item.parentId || "根节点"})`
            }
          ],
          structuredContent: { item }
        };
      }

      case "anima_dataset_manage": {
        const action = String(args.action);
        const projectName = String(args.projectName);
        const triggerWord = String(args.triggerWord || projectName);
        if (action === "inspect") {
          const summary = datasets.inspectProject(projectName, triggerWord, args.customDir);
          return {
            content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
            structuredContent: { summary }
          };
        }
        if (action === "save_captions") {
          const summary = datasets.saveCaptions(projectName, triggerWord, args.captions || [], args.customDir);
          return {
            content: [
              {
                type: "text",
                text: `✅ 已更新 ${projectName} 的标签文件（共 ${summary.captionedCount}/${summary.totalImages} 张已打标，首位触发词: ${triggerWord}）`
              }
            ],
            structuredContent: { summary }
          };
        }
        if (action === "sync_to_drive") {
          const syncRes = datasets.syncToLocalGoogleDrive(projectName, args.customDir);
          return {
            content: [
              {
                type: "text",
                text: `☁️ 已同步 ${syncRes.syncedFiles} 个文件至云端硬盘: ${syncRes.driveTargetDir}\nColab 训练读取路径: ${syncRes.colabDatasetPath}`
              }
            ],
            structuredContent: syncRes
          };
        }
        throw new Error(`未知数据集操作: ${action}`);
      }

      case "anima_train_lora": {
        const settings = config.getSettings();
        const outputName = String(args.outputName).trim();
        const payload = {
          output_name: outputName,
          dataset_dir:
            args.datasetDir || `${settings.driveRoots[0].replace(/\/$/, "")}/datasets/${outputName}`,
          trigger_word: args.triggerWord || outputName,
          num_repeats: args.numRepeats ?? 5,
          max_train_epochs: args.maxTrainEpochs ?? 10,
          save_every_n_epochs: args.saveEveryNEpochs ?? 2,
          network_dim: args.networkDim ?? 32,
          network_alpha: args.networkAlpha ?? 16,
          optimizer: args.optimizer || "AdamW8bit",
          learning_rate: args.learningRate || "8e-5",
          auto_unassign_after_train: args.autoUnassignAfterTrain ?? settings.autoUnassignAfterTrain
        };
        const res = await colab.switchToTraining(payload);
        return {
          content: [
            {
              type: "text",
              text: `🔥 已向 Colab 双态守护进程下发 Anima LoRA 炼丹任务 (${outputName})：${JSON.stringify(res)}`
            }
          ],
          structuredContent: { result: res, payload }
        };
      }

      case "app_get_draft": {
        await draftWriteChain;
        const since = typeof args.sinceRevision === "number" ? args.sinceRevision : 0;
        const draft = config.getWorkbenchDraft();
        if (draft.revision <= since) {
          return {
            content: [{ type: "text", text: "unchanged" }],
            structuredContent: { changed: false, revision: draft.revision }
          };
        }
        return {
          content: [{ type: "text", text: "updated" }],
          structuredContent: { changed: true, revision: draft.revision, draft }
        };
      }

      case "app_get_state": {
        const snap = await buildWorkspaceSnapshot("create", Boolean(args.probeCli));
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: snap
        };
      }

      case "app_get_gallery_image": {
        const id = String(args.id);
        if (args.skipDataUrl) {
          const item = gallery.getById(id);
          if (!item) {
            throw new Error(`未找到画廊图片: ${id}`);
          }
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: {
              item,
              dataUrl: `/api/gallery/image/${encodeURIComponent(id)}`,
              lineage: gallery.getLineage(id)
            }
          };
        }
        const data = gallery.readImageDataUrl(id);
        if (!data) {
          throw new Error(`未找到画廊图片: ${id}`);
        }
        const lineage = gallery.getLineage(id);
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            item: data.item,
            dataUrl: data.dataUrl,
            lineage
          }
        };
      }

      case "app_gallery_action": {
        const act = String(args.action);
        if (act === "toggle_favorite") {
          const updated = gallery.toggleFavorite(String(args.id));
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { updated, gallery: gallery.listAll().slice(0, 60) }
          };
        }
        if (act === "delete") {
          const ok = gallery.deleteItem(String(args.id));
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { ok, gallery: gallery.listAll().slice(0, 60) }
          };
        }
        if (act === "sync_drive_samples") {
          const count = gallery.syncExistingDriveSamples();
          return {
            content: [{ type: "text", text: `已从云盘导入 ${count} 张历史作品` }],
            structuredContent: { imported: count, gallery: gallery.listAll().slice(0, 60) }
          };
        }
        throw new Error(`未知画廊操作: ${act}`);
      }

      case "app_upload_local_image": {
        const rawDataUrl = String(args.dataUrl || "").trim();
        const m = rawDataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\r\n]+)$/i);
        if (!m) {
          throw new Error("仅支持上传 PNG、JPG 或 WebP 格式的本地图片");
        }
        const fmt = m[1].toLowerCase();
        const buf = Buffer.from(m[2], "base64");
        if (buf.length < 32) {
          throw new Error("上传的图片内容为空或已损坏");
        }
        if (buf.length > 14 * 1024 * 1024) {
          throw new Error("单张上传图片体积请控制在 14 MB 以内");
        }
        const ext = (fmt === "webp" ? ".webp" : fmt === "jpg" || fmt === "jpeg" ? ".jpg" : ".png") as
          | ".png"
          | ".webp"
          | ".jpg";
        const dims = inspectImageDimensions(buf);
        const meta = ext === ".png" ? extractComfyPngMetadata(buf) : {};
        const rawName = path.basename(String(args.fileName || "uploaded_image")).replace(/\.[^.]+$/, "").trim();
        const explicitPrompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
        const finalPrompt =
          explicitPrompt || meta.prompt || `masterpiece, best quality, score_7, safe, 1girl (${rawName || "local"})`;

        const item = gallery.saveImage({
          imageBuffer: buf,
          ext,
          parentId: typeof args.parentId === "string" && args.parentId.trim() ? args.parentId.trim() : null,
          provider: "colab_anima",
          mode: "import",
          prompt: finalPrompt,
          negativePrompt: meta.negativePrompt,
          baseModel: meta.baseModel || config.getSettings().defaultBaseModel,
          loras: meta.loras,
          width: dims.width || 1024,
          height: dims.height || 1024,
          steps: meta.steps,
          cfg: meta.cfg,
          sampler: meta.sampler,
          seed: meta.seed,
          rating: meta.rating,
          notes: `local_upload:${rawName || "image"}`
        });

        return {
          content: [
            {
              type: "text",
              text: `✅ 已上传本地图片并归档至画廊 (${item.id}, ${item.width}×${item.height})`
            }
          ],
          structuredContent: {
            item,
            recoveredMetadata: Boolean(meta.prompt || meta.loras?.length),
            gallery: gallery.listAll().slice(0, 60)
          }
        };
      }

      case "app_save_settings": {
        const saved = config.saveSettings(args);
        const assets = await colab.getMergedAssets();
        return {
          content: [{ type: "text", text: "设置已保存" }],
          structuredContent: { settings: saved, assets }
        };
      }

      case "app_get_train_sample": {
        const remotePath = String(args.remotePath);
        const res = await colab.requestRemote(
          8189,
          `/sample-image?path=${encodeURIComponent(remotePath)}`,
          { timeoutMs: 20_000 }
        );
        const pkt = (await res.json()) as { ok?: boolean; mime?: string; data_b64?: string; error?: string };
        if (!pkt.ok || !pkt.data_b64) {
          throw new Error(pkt.error || "读取训练样图失败");
        }
        return {
          content: [{ type: "text", text: "ok" }],
          structuredContent: {
            dataUrl: `data:${pkt.mime || "image/png"};base64,${pkt.data_b64}`
          }
        };
      }

      case "app_start_image_job": {
        const kind = args.kind === "edit" ? "edit" : "generate";
        const p = (args.payload || {}) as Record<string, any>;
        const settings = config.getSettings();
        const resolvedProvider = (p.provider as ProviderId | undefined) || settings.defaultProvider;
        const resolvedBaseModel = String(p.baseModel || settings.defaultBaseModel || "");
        const isTurbo = resolvedBaseModel.toLowerCase().includes("turbo");
        const expectedSteps =
          Number(p.steps) ||
          (kind === "edit"
            ? isTurbo
              ? 10
              : p.editMode === "detailer"
                ? DETAILER_PRESETS[(p.detailerTarget as DetailerTarget) || "eyes"]?.steps || 24
                : 30
            : isTurbo
              ? 10
              : 32);

        let baselineLogTail = "";
        try {
          const st = await colab.getStatus(false);
          const logs = st.recentLogs || [];
          baselineLogTail = logs.length > 0 ? logs[logs.length - 1] : "";
        } catch {
          // 忽略初始日志快照失败
        }
        const jobId = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
        const job: AsyncImageJob = {
          id: jobId,
          kind,
          provider: resolvedProvider,
          status: "running",
          startedAt: Date.now(),
          expectedSteps,
          promptId: "",
          baselineLogTail,
          seenSampling: false,
          samplingFinished: false,
          maxPercent: 0,
          determinate: false,
          lastPhase: "submitting",
          lastLabel: "正在提交创作任务..."
        };
        activeJobs.set(jobId, job);

        const onStage = (report: {
          phase: string;
          percent?: number;
          determinate?: boolean;
          label: string;
          promptId?: string;
        }) => {
          advanceJobProgress(job, report);
        };

        (async () => {
          try {
            if (kind === "generate") {
              const loras: LoraMount[] = Array.isArray(p.loras)
                ? p.loras.map((l: any) => ({
                    name: String(l.name),
                    strengthModel: Number(l.strengthModel ?? 0.9),
                    strengthClip: Number(l.strengthClip ?? l.strengthModel ?? 0.9)
                  }))
                : [];
              job.item = await providers.generate({
                provider: p.provider as ProviderId | undefined,
                prompt: String(p.prompt),
                negativePrompt: p.negativePrompt,
                baseModel: p.baseModel,
                loras,
                width: p.width,
                height: p.height,
                steps: p.steps,
                cfg: p.cfg,
                sampler: p.sampler,
                seed: p.seed,
                rating: p.rating as AnimaRating | undefined,
                directDownload: Boolean(p.directDownload),
                skipGallery: Boolean(p.skipGallery),
                onStage
              });
            } else {
              job.item = await providers.edit({
                provider: p.provider as ProviderId | undefined,
                sourceGalleryId: String(p.sourceGalleryId),
                editMode: p.editMode as EditMode | undefined,
                detailerTarget: p.detailerTarget as DetailerTarget | undefined,
                prompt: String(p.prompt),
                negativePrompt: p.negativePrompt,
                maskDataUrl: p.maskDataUrl,
                denoise: p.denoise,
                cropFactor: p.cropFactor,
                guideSize: p.guideSize,
                maskDilation: p.maskDilation,
                blendFeather: p.blendFeather,
                mergeRegions: p.mergeRegions,
                steps: p.steps,
                cfg: p.cfg,
                sampler: p.sampler,
                seed: p.seed,
                baseModel: p.baseModel,
                onStage
              });
            }
            job.status = "completed";
          } catch (e: unknown) {
            job.status = "failed";
            job.error = e instanceof Error ? e.message : String(e);
          }
        })();

        return {
          content: [{ type: "text", text: "started" }],
          structuredContent: { jobId }
        };
      }

      case "app_poll_image_job": {
        const jobId = String(args.jobId);
        const job = activeJobs.get(jobId);
        if (!job) {
          throw new Error(`未找到生图任务: ${jobId}`);
        }
        if (job.status === "completed") {
          activeJobs.delete(jobId);
          return {
            content: [{ type: "text", text: "completed" }],
            structuredContent: {
              status: "completed",
              item: job.item,
              percent: 100,
              determinate: true,
              phase: "completed",
              label: "渲染完成"
            }
          };
        }
        if (job.status === "failed") {
          activeJobs.delete(jobId);
          return {
            content: [{ type: "text", text: "failed" }],
            structuredContent: { status: "failed", error: job.error || "云端推理失败" }
          };
        }
        const prog = await extractLiveJobProgress(job);
        return {
          content: [{ type: "text", text: "running" }],
          structuredContent: {
            status: "running",
            percent: prog.percent,
            determinate: prog.determinate,
            phase: prog.phase,
            label: prog.label
          }
        };
      }

      case "app_local_file_action": {
        const act = String(args.action);
        const id = String(args.id);
        if (act === "save_to_downloads") {
          const exported = gallery.exportToDownloads(id);
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: {
              ok: true,
              downloadPath: exported.downloadPath,
              item: exported.item
            }
          };
        }
        if (act === "reveal") {
          const item = gallery.getById(id);
          if (!item) {
            throw new Error(`未找到作品记录: ${id}`);
          }
          const targetPath =
            item.downloadPath && fs.existsSync(item.downloadPath) ? item.downloadPath : item.filePath;
          if (!fs.existsSync(targetPath)) {
            throw new Error(`本地文件不存在: ${targetPath}`);
          }
          revealTrustedFileOnHost(targetPath);
          return {
            content: [{ type: "text", text: "ok" }],
            structuredContent: { ok: true, revealedPath: targetPath }
          };
        }
        throw new Error(`未知本地文件操作: ${act}`);
      }

      default:
        throw new Error(`未知工具: ${name}`);
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: "text", text: `❌ ${msg}` }],
      structuredContent: { error: msg }
    };
  }
}

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  return executeToolCall(req.params.name, (req.params.arguments || {}) as Record<string, any>);
});

function hasCliFlag(flag: string): boolean {
  return process.argv.slice(2).some((a) => a === flag || a.startsWith(`${flag}=`));
}

function getCliOption(flag: string): string | undefined {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith(`${flag}=`)) {
      return argv[i].slice(flag.length + 1);
    }
    if (argv[i] === flag && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      return argv[i + 1];
    }
  }
  return undefined;
}

async function main() {
  const webUiMode = hasCliFlag("--webui") || process.env.ANIMA_FORGE_WEBUI === "1";
  const alsoMcp = hasCliFlag("--mcp") || !webUiMode;

  if (webUiMode) {
    const portArg = getCliOption("--port");
    const hostArg = getCliOption("--host") || "127.0.0.1";
    const noOpen = hasCliFlag("--no-open");
    const explicitOpen = hasCliFlag("--open");
    // 纯独立 --webui 启动时默认自动打开系统浏览器（传 --no-open 时静默启动，便于后台守护或自动化测试）
    const shouldOpenBrowser = explicitOpen || (!noOpen && !hasCliFlag("--mcp"));

    const handle = await startOrReuseWebUiServer({
      config,
      gallery,
      executeTool: executeToolCall,
      preferredPort: portArg ? Number(portArg) : undefined,
      host: hostArg,
      openBrowser: shouldOpenBrowser
    });
    if (!handle.reusedExistingProcess) {
      webUiRef = handle;
    }

    process.stderr.write(
      [
        `✨ Anima Forge WebUI 已启动 (${handle.reusedExistingProcess ? "复用已有进程" : `PID ${process.pid}`})`,
        `   • 浏览器访问地址: ${handle.url}`,
        `   • 模型写入接口:   POST ${handle.url}/api/workbench`,
        `   • 共享数据目录:   ${config.dataDir}`,
        ""
      ].join("\n")
    );

    if (handle.reusedExistingProcess && !alsoMcp) {
      return;
    }
  }

  if (alsoMcp) {
    const transport = new StdioServerTransport();
    await server.connect(transport);
  }
}

main().catch((err) => {
  process.stderr.write(`Anima Forge 服务启动失败: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
