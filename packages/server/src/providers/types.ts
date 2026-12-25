import type { AnimaRating, GalleryItem, LoraMount, ProviderId } from "../types.js";

export interface GenerateRequest {
  provider?: ProviderId;
  prompt: string;
  negativePrompt?: string;
  baseModel?: string;
  loras?: LoraMount[];
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  sampler?: string;
  seed?: number;
  /** Anima 原生内容分级控制标签（safe / sensitive / nsfw / explicit） */
  rating?: AnimaRating;
  /** 不传云盘、远端临时文件阅后即焚，并直接落盘至本机系统 Downloads 下载目录 */
  directDownload?: boolean;
  /** 无痕模式：不写入工作台本地画廊历史记录（配合 directDownload 仅直存本机 Downloads） */
  skipGallery?: boolean;
}

export interface EditRequest {
  provider?: ProviderId;
  sourceGalleryId: string;
  /** 局部重绘或语义修改指令 */
  prompt: string;
  negativePrompt?: string;
  /** 黑底白斑遮罩 PNG DataURL（白色 R=255 为重绘区，黑色 R=0 为保留区）；省略则走免遮罩语义改图或整图 Img2Img */
  maskDataUrl?: string;
  denoise?: number;
  baseModel?: string;
  loras?: LoraMount[];
  steps?: number;
  cfg?: number;
  sampler?: string;
  seed?: number;
}

export interface ImageProvider {
  readonly id: ProviderId;
  generate(req: GenerateRequest): Promise<GalleryItem>;
  edit(req: EditRequest): Promise<GalleryItem>;
}
