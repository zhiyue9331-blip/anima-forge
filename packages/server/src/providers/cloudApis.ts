import fs from "node:fs";
import type { ConfigManager } from "../config.js";
import { GalleryStore, inspectImageDimensions } from "../gallery/galleryStore.js";
import type { GalleryItem } from "../types.js";
import type { EditRequest, GenerateRequest, ImageProvider } from "./types.js";

/**
 * Google Gemini Image API (BYOK) 生图与免遮罩语义改图后端
 */
export class GeminiApiProvider implements ImageProvider {
  public readonly id = "gemini_api" as const;

  constructor(
    private readonly config: ConfigManager,
    private readonly gallery: GalleryStore
  ) {}

  private getKeyAndModel(): { apiKey: string; model: string } {
    const apiKey = this.config.getSecrets().geminiApiKey || process.env.GEMINI_API_KEY || "";
    if (!apiKey) {
      throw new Error("尚未配置 Gemini API Key。请在「设置」页填入密钥，或改用 Antigravity 内置 Nano Banana 联动 / Colab Anima 后端。");
    }
    return {
      apiKey,
      model: this.config.getSettings().geminiModel || "gemini-2.5-flash-image"
    };
  }

  private async callGeminiImage(parts: Array<Record<string, unknown>>, model: string, apiKey: string): Promise<Buffer> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: {
          responseModalities: ["TEXT", "IMAGE"]
        }
      }),
      signal: AbortSignal.timeout(120_000)
    });

    if (!res.ok) {
      throw new Error(`Gemini Image API 请求失败 (HTTP ${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ inlineData?: { data?: string }; text?: string }> };
      }>;
    };
    for (const cand of json.candidates || []) {
      for (const part of cand.content?.parts || []) {
        if (part.inlineData?.data) {
          return Buffer.from(part.inlineData.data, "base64");
        }
      }
    }
    throw new Error("Gemini API 响应中未包含生成的图像数据");
  }

  public async generate(req: GenerateRequest): Promise<GalleryItem> {
    const { apiKey, model } = this.getKeyAndModel();
    const buf = await this.callGeminiImage([{ text: req.prompt }], model, apiKey);
    const dims = inspectImageDimensions(buf);
    return this.gallery.saveImage({
      imageBuffer: buf,
      provider: "gemini_api",
      mode: "txt2img",
      prompt: req.prompt,
      baseModel: model,
      width: dims.width,
      height: dims.height
    });
  }

  public async edit(req: EditRequest): Promise<GalleryItem> {
    const { apiKey, model } = this.getKeyAndModel();
    const source = this.gallery.getById(req.sourceGalleryId);
    if (!source || !fs.existsSync(source.filePath)) {
      throw new Error(`未找到原图作品: ${req.sourceGalleryId}`);
    }
    const srcBuf = fs.readFileSync(source.filePath);
    const parts: Array<Record<string, unknown>> = [
      {
        inlineData: {
          mimeType: "image/png",
          data: srcBuf.toString("base64")
        }
      },
      { text: req.prompt }
    ];
    const outBuf = await this.callGeminiImage(parts, model, apiKey);
    const dims = inspectImageDimensions(outBuf);

    return this.gallery.saveImage({
      imageBuffer: outBuf,
      parentId: source.id,
      provider: "gemini_api",
      mode: "semantic_edit",
      prompt: req.prompt,
      editInstruction: req.prompt,
      baseModel: model,
      width: dims.width,
      height: dims.height
    });
  }
}

/**
 * OpenAI Images API (gpt-image-1 BYOK 或兼容端点) 生图与改图后端
 */
export class OpenAiImageProvider implements ImageProvider {
  public readonly id = "openai_image" as const;

  constructor(
    private readonly config: ConfigManager,
    private readonly gallery: GalleryStore
  ) {}

  private getClientCfg(): { apiKey: string; baseUrl: string; model: string } {
    const apiKey = this.config.getSecrets().openaiApiKey || process.env.OPENAI_API_KEY || "";
    if (!apiKey) {
      throw new Error("尚未配置 OpenAI API Key。请在「设置」页填入密钥后再调用。");
    }
    const s = this.config.getSettings();
    return {
      apiKey,
      baseUrl: (s.openaiBaseUrl || "https://api.openai.com/v1").replace(/\/$/, ""),
      model: s.openaiModel || "gpt-image-1"
    };
  }

  private async extractBuffer(res: Response): Promise<Buffer> {
    if (!res.ok) {
      throw new Error(`OpenAI Images API 请求失败 (HTTP ${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
    const item = json.data?.[0];
    if (item?.b64_json) {
      return Buffer.from(item.b64_json, "base64");
    }
    if (item?.url) {
      const dl = await fetch(item.url);
      return Buffer.from(await dl.arrayBuffer());
    }
    throw new Error("OpenAI Images API 未返回图像数据");
  }

  public async generate(req: GenerateRequest): Promise<GalleryItem> {
    const { apiKey, baseUrl, model } = this.getClientCfg();
    const w = req.width || 1024;
    const h = req.height || 1024;
    const size = w < h ? "1024x1536" : w > h ? "1536x1024" : "1024x1024";

    const res = await fetch(`${baseUrl}/images/generations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        prompt: req.prompt,
        size,
        n: 1
      }),
      signal: AbortSignal.timeout(120_000)
    });

    const buf = await this.extractBuffer(res);
    const dims = inspectImageDimensions(buf);
    return this.gallery.saveImage({
      imageBuffer: buf,
      provider: "openai_image",
      mode: "txt2img",
      prompt: req.prompt,
      baseModel: model,
      width: dims.width,
      height: dims.height
    });
  }

  public async edit(req: EditRequest): Promise<GalleryItem> {
    const { apiKey, baseUrl, model } = this.getClientCfg();
    const source = this.gallery.getById(req.sourceGalleryId);
    if (!source || !fs.existsSync(source.filePath)) {
      throw new Error(`未找到原图作品: ${req.sourceGalleryId}`);
    }

    const form = new FormData();
    form.append("model", model);
    form.append("prompt", req.prompt);
    form.append("image", new Blob([fs.readFileSync(source.filePath)], { type: "image/png" }), "source.png");

    const res = await fetch(`${baseUrl}/images/edits`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`
      },
      body: form,
      signal: AbortSignal.timeout(120_000)
    });

    const buf = await this.extractBuffer(res);
    const dims = inspectImageDimensions(buf);
    return this.gallery.saveImage({
      imageBuffer: buf,
      parentId: source.id,
      provider: "openai_image",
      mode: "semantic_edit",
      prompt: req.prompt,
      editInstruction: req.prompt,
      baseModel: model,
      width: dims.width,
      height: dims.height
    });
  }
}
