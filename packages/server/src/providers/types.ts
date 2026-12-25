import type {
  AnimaRating,
  DetailerTarget,
  EditMode,
  GalleryItem,
  LoraMount,
  ProviderId
} from "../types.js";

export interface JobStageReport {
  phase: string;
  percent?: number;
  determinate?: boolean;
  label: string;
  promptId?: string;
}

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
  /** 可选的任务阶段实时回调，用于驱动前端单趟平滑进度条 */
  onStage?: (report: JobStageReport) => void;
}

export interface EditRequest {
  provider?: ProviderId;
  sourceGalleryId: string;
  /** 改图子模式：inpaint（全图潜空间重绘）、detailer（局部裁剪放大精修 + 零损回贴）、semantic（多模态语义改图） */
  editMode?: EditMode;
  /** 局部放大精修部位预设（eyes 修眼 / hands 修手 / custom 通用细节） */
  detailerTarget?: DetailerTarget;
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
  /** Detailer 上下文包围盒扩边倍率（修眼默认 2.2，修手默认 2.6） */
  cropFactor?: number;
  /** Detailer 放大采样短边引导尺寸（默认 832，最大 1024） */
  guideSize?: number;
  /** Detailer 遮罩外扩缓冲像素（修眼默认 0，修手默认 8） */
  maskDilation?: number;
  /** Detailer 本机回贴连续羽化宽度（原图尺度像素，修眼默认 4，修手默认 10） */
  blendFeather?: number;
  /** Detailer 潜空间噪声蒙版羽化半径（放大图尺度像素，修眼默认 8，修手默认 14） */
  noiseMaskFeather?: number;
  /** Detailer 是否将多个涂抹区块合并至同一上下文裁片（双眼默认 true，左右分立双手建议 false） */
  mergeRegions?: boolean;
  onStage?: (report: JobStageReport) => void;
}

export interface ImageProvider {
  readonly id: ProviderId;
  generate(req: GenerateRequest): Promise<GalleryItem>;
  edit(req: EditRequest): Promise<GalleryItem>;
}
