import type { ColabManager } from "../colab/colabManager.js";
import type { ConfigManager } from "../config.js";
import type { GalleryStore } from "../gallery/galleryStore.js";
import type { GalleryItem, ProviderId } from "../types.js";
import { GeminiApiProvider, OpenAiImageProvider } from "./cloudApis.js";
import { ColabAnimaProvider } from "./colabAnima.js";
import type { EditRequest, GenerateRequest, ImageProvider } from "./types.js";

export class ProviderRegistry {
  private readonly providers = new Map<ProviderId, ImageProvider>();

  constructor(
    private readonly config: ConfigManager,
    colab: ColabManager,
    gallery: GalleryStore
  ) {
    this.providers.set("colab_anima", new ColabAnimaProvider(config, colab, gallery));
    this.providers.set("gemini_api", new GeminiApiProvider(config, gallery));
    this.providers.set("openai_image", new OpenAiImageProvider(config, gallery));
  }

  public async generate(req: GenerateRequest): Promise<GalleryItem> {
    const id = req.provider || this.config.getSettings().defaultProvider;
    if (req.rating && (req.rating === "nsfw" || req.rating === "explicit") && id !== "colab_anima") {
      throw new Error(
        `NSFW / Explicit 分级生成仅支持 Colab Anima 原生无头 ComfyUI (colab_anima)，商业云端 API (${id}) 会被平台安全策略拦截。`
      );
    }
    if (id === "antigravity_native") {
      throw new Error(
        "antigravity_native 通道通过当前对话中的内置 image-generator (Nano Banana) 子代理执行，生成后调用 anima_import_to_gallery 入库画廊。"
      );
    }
    const provider = this.providers.get(id);
    if (!provider) {
      throw new Error(`未知绘图后端: ${id}`);
    }
    return provider.generate(req);
  }

  public async edit(req: EditRequest): Promise<GalleryItem> {
    const id = req.provider || this.config.getSettings().defaultProvider;
    if (id === "antigravity_native") {
      throw new Error(
        "antigravity_native 语义改图通过当前对话中的内置 image-generator (Nano Banana) 子代理执行，生成后调用 anima_import_to_gallery(parentId=...) 入库版本树。"
      );
    }
    const provider = this.providers.get(id);
    if (!provider) {
      throw new Error(`未知改图后端: ${id}`);
    }
    return provider.edit(req);
  }
}
