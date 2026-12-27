import fs from "node:fs";
import type { ColabManager } from "../colab/colabManager.js";
import type { ConfigManager } from "../config.js";
import { GalleryStore, inspectImageDimensions } from "../gallery/galleryStore.js";
import type { DetailerTarget, GalleryItem } from "../types.js";
import {
  ANIMA_DEFAULT_NEGATIVE,
  applyAnimaRatingToPrompt,
  buildAnimaDetailerWorkflow,
  buildAnimaInpaintWorkflow,
  buildAnimaTxt2ImgWorkflow,
  buildComfyNormalizePngWorkflow,
  sanitizeNegativeForRating
} from "../workflows/animaWorkflow.js";
import {
  compositeDetailerRegionInPlace,
  decodePngToRgba,
  DETAILER_PRESETS,
  encodeRgbaToPng,
  isPngBuffer,
  planDetailerRegions,
  type RgbaImage
} from "../workflows/detailerEngine.js";
import type { EditRequest, GenerateRequest, ImageProvider, JobStageReport } from "./types.js";

/**
 * Colab GPU + 无头 ComfyUI Anima 2B 绘图与局部重绘后端
 */
export class ColabAnimaProvider implements ImageProvider {
  public readonly id = "colab_anima" as const;

  constructor(
    private readonly config: ConfigManager,
    private readonly colab: ColabManager,
    private readonly gallery: GalleryStore
  ) {}

  private async ensureInferenceReady(
    baseModel: string,
    onStage?: (report: JobStageReport) => void
  ): Promise<void> {
    const st = await this.colab.getStatus(false);
    if (!st.connected) {
      throw new Error("当前未连接 Colab GPU，请先在顶部算力栏一键开卡或接管网页 GPU 实例。");
    }
    if (st.mode !== "ready_inference") {
      onStage?.({
        phase: "provisioning",
        percent: 3,
        determinate: true,
        label: "正在唤醒云端无头 ComfyUI 引擎..."
      });
      await this.colab.switchToInference([baseModel]);
      // 轮询等待 ComfyUI 就绪（最长 160 秒）
      const deadline = Date.now() + 160_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2500));
        const cur = await this.colab.getStatus(false);
        if (cur.mode === "ready_inference") return;
        if (cur.mode === "error") {
          throw new Error(`切换到生图模式失败: ${cur.lastError || cur.statusMessage}`);
        }
      }
      throw new Error("等待远端无头 ComfyUI 就绪超时");
    }
  }

  private async uploadBufferToComfy(buf: Buffer, fileName: string): Promise<string> {
    const form = new FormData();
    form.append("image", new Blob([buf], { type: "image/png" }), fileName);
    form.append("overwrite", "true");

    const res = await this.colab.requestRemote(8188, "/upload/image", {
      method: "POST",
      body: form
    });
    if (!res.ok) {
      throw new Error(`上传图片至远端 ComfyUI 失败 (HTTP ${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as { name?: string };
    return data.name || fileName;
  }

  private touchRemoteWatchdog(): void {
    this.colab
      .requestRemote(8189, "/touch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        timeoutMs: 5000
      })
      .catch(() => {});
  }

  private async submitAndAwaitImage(
    workflow: Record<string, unknown>,
    opts?: { purgeRemote?: boolean; onStage?: (report: JobStageReport) => void }
  ): Promise<Buffer> {
    this.touchRemoteWatchdog();
    const submitRes = await this.colab.requestRemote(8188, "/prompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: workflow, client_id: "anima-forge-mcp" })
    });
    if (!submitRes.ok) {
      throw new Error(`ComfyUI 提交任务失败 (HTTP ${submitRes.status}): ${await submitRes.text()}`);
    }
    const submitJson = (await submitRes.json()) as { prompt_id?: string; node_errors?: unknown };
    const promptId = submitJson.prompt_id;
    if (!promptId) {
      throw new Error(`ComfyUI 未返回 prompt_id: ${JSON.stringify(submitJson.node_errors || submitJson)}`);
    }

    opts?.onStage?.({
      phase: "queued",
      percent: 8,
      determinate: true,
      label: "已进入推理队列 · 准备装载权重...",
      promptId
    });

    const deadline = Date.now() + 240_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1500));
      const histRes = await this.colab.requestRemote(8188, `/history/${promptId}`, { timeoutMs: 15_000 });
      if (!histRes.ok) continue;
      const histJson = (await histRes.json()) as Record<
        string,
        {
          status?: { status_str?: string; messages?: unknown[] };
          outputs?: Record<string, { images?: Array<{ filename: string; subfolder: string; type: string }> }>;
        }
      >;
      const entry = histJson[promptId];
      if (!entry) continue;

      if (entry.status?.status_str === "error") {
        throw new Error(`ComfyUI 执行出错: ${JSON.stringify(entry.status.messages || entry.status)}`);
      }

      const imgs = entry.outputs?.["1"]?.images;
      if (imgs && imgs.length > 0) {
        opts?.onStage?.({
          phase: "fetching",
          percent: 96,
          determinate: true,
          label: "正在回传高清原图...",
          promptId
        });
        const first = imgs[0];
        const qs = new URLSearchParams({
          filename: first.filename,
          subfolder: first.subfolder || "",
          type: first.type || "output"
        });
        const viewRes = await this.colab.requestRemote(8188, `/view?${qs.toString()}`, { timeoutMs: 60_000 });
        if (!viewRes.ok) {
          throw new Error(`拉取 ComfyUI 生成图片失败 (HTTP ${viewRes.status})`);
        }
        const imgBuf = Buffer.from(await viewRes.arrayBuffer());
        this.touchRemoteWatchdog();

        // 无痕直下模式：二进制流回传本机内存后，立即抹除 ComfyUI 内存历史记录与实例临时文件，绝不落云盘且零残留
        if (opts?.purgeRemote) {
          await Promise.allSettled([
            this.colab.requestRemote(8188, "/history", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ delete: [promptId] }),
              timeoutMs: 8000
            }),
            this.colab.requestRemote(8189, "/purge-temp", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ filenames: imgs.map((x) => x.filename) }),
              timeoutMs: 8000
            })
          ]);
        }

        return imgBuf;
      }
    }
    throw new Error("等待 ComfyUI 出图超时 (240s)");
  }

  public async generate(req: GenerateRequest): Promise<GalleryItem> {
    const settings = this.config.getSettings();
    const baseModel = req.baseModel || settings.defaultBaseModel;
    await this.ensureInferenceReady(baseModel, req.onStage);

    const isTurbo = baseModel.toLowerCase().includes("turbo");
    const width = req.width || 832;
    const height = req.height || 1216;
    const steps = req.steps || (isTurbo ? 10 : 32);
    const cfg = req.cfg ?? (isTurbo ? 1.0 : 4.5);
    const sampler = req.sampler || (isTurbo ? "euler" : "er_sde");
    const seed = req.seed !== undefined && req.seed >= 0 ? req.seed : Math.floor(Math.random() * 2_147_483_647);
    const rating = req.rating;
    const directDownload = Boolean(req.directDownload || req.skipGallery);
    const purgeRemote = Boolean(directDownload || (rating && rating !== "safe"));
    const effectivePrompt = applyAnimaRatingToPrompt(req.prompt, rating);
    const negativePrompt = sanitizeNegativeForRating(req.negativePrompt ?? ANIMA_DEFAULT_NEGATIVE, rating);
    const loras = req.loras || [];

    if (loras.length > 0) {
      req.onStage?.({
        phase: "syncing_lora",
        percent: 6,
        determinate: true,
        label: "正在校验云盘 LoRA 权重..."
      });
      await this.colab.ensureRemoteLorasAvailable(loras.map((l) => l.name));
    }

    const workflow = buildAnimaTxt2ImgWorkflow({
      prompt: effectivePrompt,
      negativePrompt,
      baseModel,
      loras,
      width,
      height,
      steps,
      cfg,
      sampler,
      seed,
      ephemeral: purgeRemote
    });

    const imgBuf = await this.submitAndAwaitImage(workflow, { purgeRemote, onStage: req.onStage });
    const dims = inspectImageDimensions(imgBuf);

    return this.gallery.saveImage({
      imageBuffer: imgBuf,
      provider: "colab_anima",
      mode: "txt2img",
      prompt: effectivePrompt,
      negativePrompt,
      baseModel,
      loras,
      width: dims.width || width,
      height: dims.height || height,
      steps,
      cfg,
      sampler,
      seed,
      rating,
      directDownload,
      skipGallery: req.skipGallery
    });
  }

  /**
   * 将原图二进制标准化解码为 RGBA 矩阵；若原图为导入的 JPG/WebP 或隔行 PNG，借用远端 ComfyUI 无损转为标准 8-bit PNG
   */
  private async decodeSourceToRgba(
    srcBuf: Buffer,
    sourceId: string,
    purgeRemote: boolean,
    onStage?: (report: JobStageReport) => void
  ): Promise<RgbaImage> {
    if (isPngBuffer(srcBuf)) {
      try {
        return decodePngToRgba(srcBuf);
      } catch {
        // 隔行扫描 PNG 等罕见格式回退至远端 ComfyUI 标准化
      }
    }
    const uploadedRaw = await this.uploadBufferToComfy(srcBuf, `norm_${sourceId}.png`);
    const normPng = await this.submitAndAwaitImage(buildComfyNormalizePngWorkflow(uploadedRaw), {
      purgeRemote,
      onStage
    });
    return decodePngToRgba(normPng);
  }

  /**
   * 局部裁剪超分重绘 + 本机像素级零损蒙版回贴 (Detailer: 修眼 / 修手 / 局部细节)
   * 复用 docs/FACEDETAILER-EYES.md 验证通过的核心机制：
   * 1) 本机按涂抹遮罩求外接框并扩边裁出无缩放局部上下文
   * 2) 送入 ComfyUI 按 guideSize=832 放大采样重绘，再缩回裁片原尺寸
   * 3) 本机仅按连续羽化权重 blendWeight 逐像素贴回重绘区，蒙版外 RGBA 逐像素差异严格为 0
   */
  private async editWithDetailer(req: EditRequest, source: GalleryItem): Promise<GalleryItem> {
    if (!req.maskDataUrl) {
      throw new Error("局部放大精修 (Detailer) 模式需要先在原图上涂抹目标区域遮罩（如眼睛或手部）。");
    }

    const detailerTarget: DetailerTarget = req.detailerTarget || "eyes";
    const preset = DETAILER_PRESETS[detailerTarget];

    const b64 = req.maskDataUrl.replace(/^data:image\/\w+;base64,/, "");
    const maskBuf = Buffer.from(b64, "base64");
    const maskImg = decodePngToRgba(maskBuf);

    const srcBuf = fs.readFileSync(source.filePath);
    const purgeRemote = Boolean(source.rating && source.rating !== "safe");

    // 若原图已是标准 PNG，在唤醒云端前先本地预检遮罩与裁片，空遮罩可毫秒级报错
    let preDecodedCanvas: RgbaImage | null = null;
    if (isPngBuffer(srcBuf)) {
      try {
        preDecodedCanvas = decodePngToRgba(srcBuf);
      } catch {
        preDecodedCanvas = null;
      }
    }

    const planOpts = {
      target: detailerTarget,
      cropFactor: req.cropFactor,
      guideSize: req.guideSize,
      maskDilation: req.maskDilation,
      blendFeather: req.blendFeather,
      noiseMaskFeather: req.noiseMaskFeather,
      mergeRegions: req.mergeRegions
    };

    let plannedRegions = preDecodedCanvas
      ? planDetailerRegions(preDecodedCanvas, maskImg, planOpts)
      : null;

    const settings = this.config.getSettings();
    const validSourceBm =
      source.baseModel && source.baseModel.toLowerCase().endsWith(".safetensors")
        ? source.baseModel
        : undefined;
    const baseModel = req.baseModel || validSourceBm || settings.defaultBaseModel;
    await this.ensureInferenceReady(baseModel, req.onStage);

    const canvasImg =
      preDecodedCanvas || (await this.decodeSourceToRgba(srcBuf, source.id, purgeRemote, req.onStage));
    if (!plannedRegions) {
      plannedRegions = planDetailerRegions(canvasImg, maskImg, planOpts);
    }

    const isTurbo = baseModel.toLowerCase().includes("turbo");
    const steps = req.steps || (isTurbo ? 10 : preset.steps);
    const cfg = req.cfg ?? (isTurbo ? 1.0 : preset.cfg);
    const sampler = req.sampler || (isTurbo ? "euler" : preset.sampler);
    const denoise = req.denoise ?? preset.denoise;
    const baseSeed =
      req.seed !== undefined && req.seed >= 0 ? req.seed : Math.floor(Math.random() * 2_147_483_647);
    const loras = req.loras ?? source.loras;
    if (loras && loras.length > 0) {
      req.onStage?.({
        phase: "syncing_lora",
        percent: 6,
        determinate: true,
        label: "正在校验云盘角色 LoRA 权重..."
      });
      await this.colab.ensureRemoteLorasAvailable(loras.map((l) => l.name));
    }

    const negativePrompt =
      req.negativePrompt && req.negativePrompt.trim()
        ? sanitizeNegativeForRating(req.negativePrompt.trim(), source.rating)
        : sanitizeNegativeForRating(preset.defaultNegative, source.rating);

    const totalRegions = plannedRegions.length;
    for (let i = 0; i < totalRegions; i++) {
      const reg = plannedRegions[i];
      const regionSeed = (baseSeed + i * 137) % 2_147_483_647;
      const regionTag = totalRegions > 1 ? ` (${i + 1}/${totalRegions})` : "";

      req.onStage?.({
        phase: "uploading_crop",
        percent: Math.round(7 + (i / totalRegions) * 85),
        determinate: true,
        label: `正在上传局部裁片${regionTag} (${reg.cropW}×${reg.cropH} → ${reg.upscaledW}×${reg.upscaledH})...`
      });

      const stamp = `${source.id}_r${i}_${Date.now()}`;
      const [uploadedCropName, uploadedNoiseMaskName] = await Promise.all([
        this.uploadBufferToComfy(reg.cropImagePng, `detail_crop_${stamp}.png`),
        this.uploadBufferToComfy(reg.upscaledNoiseMaskPng, `detail_mask_${stamp}.png`)
      ]);

      const workflow = buildAnimaDetailerWorkflow({
        prompt: req.prompt,
        negativePrompt,
        baseModel,
        loras,
        steps,
        cfg,
        sampler,
        seed: regionSeed,
        cropImageName: uploadedCropName,
        upscaledNoiseMaskName: uploadedNoiseMaskName,
        cropWidth: reg.cropW,
        cropHeight: reg.cropH,
        upscaledWidth: reg.upscaledW,
        upscaledHeight: reg.upscaledH,
        denoise
      });

      const regionStageAdapter =
        totalRegions === 1
          ? req.onStage
          : (report: JobStageReport) => {
              const subPct = typeof report.percent === "number" ? report.percent : 50;
              const mappedPct = Math.round(8 + ((i + subPct / 100) / totalRegions) * 86);
              req.onStage?.({
                ...report,
                percent: mappedPct,
                label: `${report.label}${regionTag}`
              });
            };

      const redrawnCropBuf = await this.submitAndAwaitImage(workflow, {
        purgeRemote,
        onStage: regionStageAdapter
      });
      const redrawnCropImg = decodePngToRgba(redrawnCropBuf);
      compositeDetailerRegionInPlace(canvasImg, reg, redrawnCropImg);
    }

    req.onStage?.({
      phase: "compositing",
      percent: 98,
      determinate: true,
      label: "正在执行像素级零损蒙版合成并写入版本树..."
    });

    const finalPngBuf = encodeRgbaToPng(canvasImg.width, canvasImg.height, canvasImg.data);

    return this.gallery.saveImage({
      imageBuffer: finalPngBuf,
      parentId: source.id,
      provider: "colab_anima",
      mode: "detailer",
      prompt: req.prompt,
      negativePrompt,
      editInstruction: `[Detailer:${detailerTarget}] ${req.prompt}`,
      baseModel,
      loras,
      width: canvasImg.width,
      height: canvasImg.height,
      steps,
      cfg,
      sampler,
      seed: baseSeed,
      denoise,
      rating: source.rating
    });
  }

  public async edit(req: EditRequest): Promise<GalleryItem> {
    const source = this.gallery.getById(req.sourceGalleryId);
    if (!source || !fs.existsSync(source.filePath)) {
      throw new Error(`未找到原图作品: ${req.sourceGalleryId}`);
    }

    if (req.editMode === "detailer") {
      return this.editWithDetailer(req, source);
    }

    const settings = this.config.getSettings();
    const validSourceBm =
      source.baseModel && source.baseModel.toLowerCase().endsWith(".safetensors")
        ? source.baseModel
        : undefined;
    const baseModel = req.baseModel || validSourceBm || settings.defaultBaseModel;
    await this.ensureInferenceReady(baseModel, req.onStage);

    const srcBuf = fs.readFileSync(source.filePath);
    const uploadedSrcName = await this.uploadBufferToComfy(srcBuf, `src_${source.id}.png`);

    let uploadedMaskName: string | undefined;
    if (req.maskDataUrl) {
      const b64 = req.maskDataUrl.replace(/^data:image\/\w+;base64,/, "");
      const maskBuf = Buffer.from(b64, "base64");
      uploadedMaskName = await this.uploadBufferToComfy(maskBuf, `mask_${source.id}_${Date.now()}.png`);
    }

    const isTurbo = baseModel.toLowerCase().includes("turbo");
    const steps = req.steps || (isTurbo ? 12 : 30);
    const cfg = req.cfg ?? (isTurbo ? 1.0 : 4.5);
    const sampler = req.sampler || (isTurbo ? "euler" : "er_sde");
    const denoise = req.denoise ?? 0.65;
    const seed = req.seed !== undefined && req.seed >= 0 ? req.seed : Math.floor(Math.random() * 2_147_483_647);
    const loras = req.loras ?? source.loras;
    if (loras && loras.length > 0) {
      await this.colab.ensureRemoteLorasAvailable(loras.map((l) => l.name));
    }
    const negativePrompt = req.negativePrompt ?? (source.negativePrompt || ANIMA_DEFAULT_NEGATIVE);

    const workflow = buildAnimaInpaintWorkflow({
      prompt: req.prompt,
      negativePrompt,
      baseModel,
      loras,
      width: source.width,
      height: source.height,
      steps,
      cfg,
      sampler,
      seed,
      sourceImageName: uploadedSrcName,
      maskImageName: uploadedMaskName,
      denoise
    });

    const outBuf = await this.submitAndAwaitImage(workflow, { onStage: req.onStage });
    const dims = inspectImageDimensions(outBuf);

    return this.gallery.saveImage({
      imageBuffer: outBuf,
      parentId: source.id,
      provider: "colab_anima",
      mode: "inpaint",
      prompt: req.prompt,
      negativePrompt,
      editInstruction: req.prompt,
      baseModel,
      loras,
      width: dims.width || source.width,
      height: dims.height || source.height,
      steps,
      cfg,
      sampler,
      seed,
      denoise
    });
  }
}
