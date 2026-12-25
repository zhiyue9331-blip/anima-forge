import fs from "node:fs";
import type { ColabManager } from "../colab/colabManager.js";
import type { ConfigManager } from "../config.js";
import { GalleryStore, inspectImageDimensions } from "../gallery/galleryStore.js";
import type { GalleryItem } from "../types.js";
import {
  ANIMA_DEFAULT_NEGATIVE,
  applyAnimaRatingToPrompt,
  buildAnimaInpaintWorkflow,
  buildAnimaTxt2ImgWorkflow,
  sanitizeNegativeForRating
} from "../workflows/animaWorkflow.js";
import type { EditRequest, GenerateRequest, ImageProvider } from "./types.js";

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

  private async ensureInferenceReady(baseModel: string): Promise<void> {
    const st = await this.colab.getStatus(false);
    if (!st.connected) {
      throw new Error("当前未连接 Colab GPU，请先在顶部算力栏一键开卡或接管网页 GPU 实例。");
    }
    if (st.mode !== "ready_inference") {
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

  private async submitAndAwaitImage(
    workflow: Record<string, unknown>,
    opts?: { purgeRemote?: boolean }
  ): Promise<Buffer> {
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
    await this.ensureInferenceReady(baseModel);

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

    const imgBuf = await this.submitAndAwaitImage(workflow, { purgeRemote });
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

  public async edit(req: EditRequest): Promise<GalleryItem> {
    const source = this.gallery.getById(req.sourceGalleryId);
    if (!source || !fs.existsSync(source.filePath)) {
      throw new Error(`未找到原图作品: ${req.sourceGalleryId}`);
    }

    const settings = this.config.getSettings();
    const baseModel = req.baseModel || source.baseModel || settings.defaultBaseModel;
    await this.ensureInferenceReady(baseModel);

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

    const outBuf = await this.submitAndAwaitImage(workflow);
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
