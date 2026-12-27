import type { AnimaRating, LoraMount } from "../types.js";

export interface AnimaTxt2ImgParams {
  prompt: string;
  negativePrompt: string;
  baseModel: string;
  loras: LoraMount[];
  width: number;
  height: number;
  steps: number;
  cfg: number;
  sampler: string;
  scheduler?: string;
  seed: number;
  /** 无痕直下模式：使用 PreviewImage 仅输出至临时缓冲区，不写入 ComfyUI output 正式目录 */
  ephemeral?: boolean;
}

export interface AnimaInpaintParams extends AnimaTxt2ImgParams {
  sourceImageName: string;
  maskImageName?: string;
  denoise: number;
}

export interface AnimaDetailerParams extends Omit<AnimaTxt2ImgParams, "width" | "height"> {
  cropImageName: string;
  upscaledNoiseMaskName: string;
  cropWidth: number;
  cropHeight: number;
  upscaledWidth: number;
  upscaledHeight: number;
  denoise: number;
}

export const ANIMA_DEFAULT_POSITIVE_PREFIX = "masterpiece, best quality, score_7, safe, ";
export const ANIMA_DEFAULT_NEGATIVE =
  "worst quality, low quality, score_1, score_2, score_3, artist name, blurry, jpeg artifacts, chromatic aberration, outline, white outline, sticker";

const RATING_TOKEN_RE = /\b(safe|sensitive|nsfw|explicit)\b/i;

/**
 * 按用户指定的 Anima 内容分级标签自动对齐正向提示词中的 Rating Token
 */
export function applyAnimaRatingToPrompt(rawPrompt: string, rating?: AnimaRating): string {
  const trimmed = rawPrompt.trim();
  if (!rating) return trimmed;
  if (RATING_TOKEN_RE.test(trimmed)) {
    return trimmed.replace(RATING_TOKEN_RE, rating);
  }
  if (/score_\d+\s*,/i.test(trimmed)) {
    return trimmed.replace(/(score_\d+\s*,)/i, `$1 ${rating},`);
  }
  return `${rating}, ${trimmed}`;
}

/**
 * 当目标分级为 nsfw / explicit 时，自动剔除负面提示词中可能互相冲突的安全压制词
 */
export function sanitizeNegativeForRating(negativePrompt: string, rating?: AnimaRating): string {
  if (!rating || rating === "safe" || rating === "sensitive") {
    return negativePrompt;
  }
  return negativePrompt
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t && !/^(nsfw|explicit|nudity|nude|censored)$/i.test(t))
    .join(", ");
}

/**
 * 构建经官方验证的 CircleStone Labs Anima 2B + Qwen3 0.6B 文生图 ComfyUI API Prompt JSON
 * 支持 0 ~ N 个 LoRA 动态串联挂载
 */
export function buildAnimaTxt2ImgWorkflow(params: AnimaTxt2ImgParams): Record<string, unknown> {
  const isTurbo = params.baseModel.toLowerCase().includes("turbo");
  const steps = params.steps || (isTurbo ? 10 : 32);
  const cfg = params.cfg || (isTurbo ? 1.0 : 4.5);
  const rawSampler = params.sampler || (isTurbo ? "euler" : "er_sde");
  const sampler = rawSampler === "euler_a" ? "euler_ancestral" : rawSampler;
  const scheduler = params.scheduler || "simple";

  const graph: Record<string, unknown> = {
    "15": {
      inputs: { vae_name: "qwen_image_vae.safetensors" },
      class_type: "VAELoader"
    },
    "44": {
      inputs: { unet_name: params.baseModel, weight_dtype: "default" },
      class_type: "UNETLoader"
    },
    "45": {
      inputs: {
        clip_name: "qwen_3_06b_base.safetensors",
        type: "stable_diffusion",
        device: "default"
      },
      class_type: "CLIPLoader"
    }
  };

  let modelRef: [string, number] = ["44", 0];
  let clipRef: [string, number] = ["45", 0];

  const activeLoras = (params.loras || []).filter(
    (l) => l.name && l.name !== "None" && (l.strengthModel !== 0 || l.strengthClip !== 0)
  );

  activeLoras.forEach((lora, idx) => {
    const nodeId = String(100 + idx);
    graph[nodeId] = {
      inputs: {
        lora_name: lora.name,
        strength_model: Number(lora.strengthModel ?? 0.9),
        strength_clip: Number(lora.strengthClip ?? lora.strengthModel ?? 0.9),
        model: modelRef,
        clip: clipRef
      },
      class_type: "LoraLoader"
    };
    modelRef = [nodeId, 0];
    clipRef = [nodeId, 1];
  });

  graph["11"] = {
    inputs: { text: params.prompt, clip: clipRef },
    class_type: "CLIPTextEncode"
  };
  graph["12"] = {
    inputs: { text: params.negativePrompt || ANIMA_DEFAULT_NEGATIVE, clip: clipRef },
    class_type: "CLIPTextEncode"
  };
  graph["28"] = {
    inputs: {
      width: Math.max(512, Math.min(1536, Math.round(params.width / 16) * 16)),
      height: Math.max(512, Math.min(1536, Math.round(params.height / 16) * 16)),
      batch_size: 1
    },
    class_type: "EmptyLatentImage"
  };
  graph["19"] = {
    inputs: {
      seed: params.seed >= 0 ? params.seed : Math.floor(Math.random() * 2_147_483_647),
      steps,
      cfg,
      sampler_name: sampler,
      scheduler,
      denoise: 1.0,
      model: modelRef,
      positive: ["11", 0],
      negative: ["12", 0],
      latent_image: ["28", 0]
    },
    class_type: "KSampler"
  };
  graph["8"] = {
    inputs: { samples: ["19", 0], vae: ["15", 0] },
    class_type: "VAEDecode"
  };
  graph["1"] = params.ephemeral
    ? {
        inputs: { images: ["8", 0] },
        class_type: "PreviewImage"
      }
    : {
        inputs: { filename_prefix: "AnimaForge", images: ["8", 0] },
        class_type: "SaveImage"
      };

  return graph;
}

/**
 * 构建 Anima 局部涂抹重绘 (Inpaint) 与整图重绘 (Img2Img) ComfyUI API Prompt JSON
 */
export function buildAnimaInpaintWorkflow(params: AnimaInpaintParams): Record<string, unknown> {
  const baseGraph = buildAnimaTxt2ImgWorkflow(params);
  delete baseGraph["28"];

  baseGraph["50"] = {
    inputs: { image: params.sourceImageName },
    class_type: "LoadImage"
  };
  baseGraph["52"] = {
    inputs: { pixels: ["50", 0], vae: ["15", 0] },
    class_type: "VAEEncode"
  };

  let latentRef: [string, number] = ["52", 0];
  if (params.maskImageName) {
    baseGraph["51"] = {
      inputs: { image: params.maskImageName, channel: "red" },
      class_type: "LoadImageMask"
    };
    baseGraph["53"] = {
      inputs: { samples: ["52", 0], mask: ["51", 0] },
      class_type: "SetLatentNoiseMask"
    };
    latentRef = ["53", 0];
  }

  const samplerNode = baseGraph["19"] as { inputs: Record<string, unknown> };
  samplerNode.inputs.latent_image = latentRef;
  samplerNode.inputs.denoise = Math.max(0.1, Math.min(1.0, params.denoise ?? 0.65));

  if (!params.ephemeral) {
    const saveNode = baseGraph["1"] as { inputs: Record<string, unknown> };
    saveNode.inputs.filename_prefix = "AnimaForge_Edit";
  }

  return baseGraph;
}

/**
 * 构建 Anima 局部裁剪超分重绘 (Detailer: 修眼 / 修手 / 局部精修) ComfyUI API Prompt JSON
 * - 全部采用 ComfyUI 核心内置节点（LoadImage -> ImageScale(lanczos) -> VAEEncode -> SetLatentNoiseMask -> KSampler -> VAEDecode -> ImageScale -> PreviewImage），零第三方 custom_nodes 依赖
 * - 节点编号与 mapComfyNodeToWeightedProgress 保持 100% 兼容（44/45/15/100+/11/12/50..55/19/8/1），直接驱动前端单趟实时采样进度条
 */
export function buildAnimaDetailerWorkflow(params: AnimaDetailerParams): Record<string, unknown> {
  const baseGraph = buildAnimaTxt2ImgWorkflow({
    ...params,
    width: params.upscaledWidth,
    height: params.upscaledHeight,
    // 局部裁片仅作为回贴中间产物使用 PreviewImage，不污染远端正式 output 目录
    ephemeral: true
  });
  delete baseGraph["28"];

  baseGraph["50"] = {
    inputs: { image: params.cropImageName },
    class_type: "LoadImage"
  };
  baseGraph["54"] = {
    inputs: {
      image: ["50", 0],
      upscale_method: "lanczos",
      width: params.upscaledWidth,
      height: params.upscaledHeight,
      crop: "disabled"
    },
    class_type: "ImageScale"
  };
  baseGraph["52"] = {
    inputs: { pixels: ["54", 0], vae: ["15", 0] },
    class_type: "VAEEncode"
  };
  baseGraph["51"] = {
    inputs: { image: params.upscaledNoiseMaskName, channel: "red" },
    class_type: "LoadImageMask"
  };
  baseGraph["53"] = {
    inputs: { samples: ["52", 0], mask: ["51", 0] },
    class_type: "SetLatentNoiseMask"
  };

  const samplerNode = baseGraph["19"] as { inputs: Record<string, unknown> };
  samplerNode.inputs.latent_image = ["53", 0];
  samplerNode.inputs.denoise = Math.max(0.1, Math.min(1.0, params.denoise));

  baseGraph["55"] = {
    inputs: {
      image: ["8", 0],
      upscale_method: "lanczos",
      width: params.cropWidth,
      height: params.cropHeight,
      crop: "disabled"
    },
    class_type: "ImageScale"
  };
  baseGraph["1"] = {
    inputs: { images: ["55", 0] },
    class_type: "PreviewImage"
  };

  return baseGraph;
}

/**
 * 构建极简格式标准化工作流：当原图为导入的 JPG/WebP 或隔行 PNG 时，借用远端 ComfyUI 无损解码为标准 8-bit PNG
 */
export function buildComfyNormalizePngWorkflow(sourceImageName: string): Record<string, unknown> {
  return {
    "50": {
      inputs: { image: sourceImageName },
      class_type: "LoadImage"
    },
    "1": {
      inputs: { images: ["50", 0] },
      class_type: "PreviewImage"
    }
  };
}
