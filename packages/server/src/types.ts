/**
 * Anima Forge 全局类型定义
 */

export type ProviderId =
  | "colab_anima"
  | "antigravity_native"
  | "gemini_api"
  | "openai_image";

export type ColabMode =
  | "disconnected"
  | "idle"
  | "provisioning"
  | "ready_inference"
  | "switching"
  | "ready_training"
  | "switching_back"
  | "error";

export type WorkspaceTab = "create" | "train" | "edit" | "gallery" | "settings";

/** CircleStone Labs Anima 2B 原生内容分级标签 */
export type AnimaRating = "safe" | "sensitive" | "nsfw" | "explicit";

/** 改图工作台核心模式：常规涂抹重绘 / 局部放大零损精修 (Detailer) / 多模态自然语言语义改图 */
export type EditMode = "inpaint" | "detailer" | "semantic";

/** 局部放大精修 (Detailer) 目标部位预设 */
export type DetailerTarget = "eyes" | "hands" | "custom";

export interface LoraMount {
  name: string;
  strengthModel: number;
  strengthClip: number;
}

export interface GalleryItem {
  id: string;
  /** 父节点作品 ID，用于构建改图父子版本树，原图永不丢失 */
  parentId: string | null;
  createdAt: string;
  provider: ProviderId;
  mode: "txt2img" | "inpaint" | "detailer" | "semantic_edit" | "import";
  prompt: string;
  negativePrompt: string;
  editInstruction?: string;
  baseModel: string;
  loras: LoraMount[];
  width: number;
  height: number;
  steps: number;
  cfg: number;
  sampler: string;
  seed: number;
  denoise?: number;
  rating?: AnimaRating;
  /** 是否为无痕直下作品（未写入本地画廊 index.json 持久化列表，仅存于本机 Downloads 目录） */
  ephemeral?: boolean;
  /** 直接下载到本机 Downloads 目录的文件绝对路径 */
  downloadPath?: string;
  fileName: string;
  filePath: string;
  favorite: boolean;
  notes?: string;
}

export interface DriveModelAsset {
  name: string;
  sizeMb: number;
  source: "local_drive" | "remote_drive" | "remote_nvme";
  category: "diffusion_models" | "text_encoders" | "vae" | "lora";
  path?: string;
}

export interface TrainJobTelemetry {
  active: boolean;
  outputName: string;
  step: number;
  totalSteps: number;
  epoch: number;
  totalEpochs: number;
  loss: number | null;
  lossHistory: Array<{ step: number; loss: number }>;
  lr: string | null;
  checkpoints: string[];
  samples: Array<{ name: string; path: string }>;
  autoUnassignAfterTrain: boolean;
}

export interface InferJobTelemetry {
  active: boolean;
  promptId: string;
  node: string | null;
  step: number;
  maxSteps: number;
  updatedAt: number;
}

export interface ColabRuntimeStatus {
  loggedIn: boolean;
  pendingAuthUrl?: string | null;
  pendingDriveAuthUrl?: string | null;
  driveMounted?: boolean;
  connected: boolean;
  endpoint: string;
  accelerator: string;
  bridgeUrl: string;
  mode: ColabMode;
  statusMessage: string;
  lastError: string | null;
  needWebTakeover?: boolean;
  colabUrl?: string;
  ccu?: {
    tier?: string;
    paidBalance?: number | null;
    freeQuota?: number | null;
  };
  gpu?: {
    available: boolean;
    name: string;
    vramUsedMb: number;
    vramTotalMb: number;
    utilizationPct?: number;
  };
  watchdog?: {
    enabled: boolean;
    idleTimeoutMinutes: number;
    remainingSeconds: number;
  };
  assignments: Array<{
    endpoint: string;
    accelerator: string;
    variant: string;
    machineShape: string;
  }>;
  trainJob: TrainJobTelemetry | null;
  inferJob?: InferJobTelemetry | null;
  recentLogs: string[];
}

export interface AppSettings {
  /** Colab 远端挂载后的 Google Drive 搜索目录列表（首项为主写入目录，其余共享复用） */
  driveRoots: string[];
  /** 本机挂载的 Google Drive 桌面版路径（如 G:\我的云端硬盘），用于离线秒扫权重与同步数据集 */
  localDriveMount: string;
  defaultGpu: "T4" | "L4" | "A100";
  highMem: boolean;
  idleTimeoutMinutes: number;
  autoUnassignAfterTrain: boolean;
  hfEndpoint: string;
  defaultProvider: ProviderId;
  defaultBaseModel: string;
  geminiModel: string;
  openaiBaseUrl: string;
  openaiModel: string;
}

export interface SecretStore {
  geminiApiKey?: string;
  openaiApiKey?: string;
}

export interface PublicSettingsView extends AppSettings {
  hasGeminiApiKey: boolean;
  hasOpenaiApiKey: boolean;
}

/** 模型写入工作台「创作页」的提示词与采样草稿 */
export interface WorkbenchCreateDraft {
  provider?: ProviderId;
  baseModel?: string;
  prompt?: string;
  negativePrompt?: string;
  loras?: LoraMount[];
  width?: number;
  height?: number;
  steps?: number;
  cfg?: number;
  sampler?: string;
  seed?: number;
  rating?: AnimaRating;
  directDownload?: boolean;
  skipGallery?: boolean;
  expandAdvanced?: boolean;
}

/** 模型写入工作台「改图页」的参数草稿 */
export interface WorkbenchEditDraft {
  sourceGalleryId?: string;
  editMode?: EditMode;
  detailerTarget?: DetailerTarget;
  provider?: ProviderId;
  prompt?: string;
  negativePrompt?: string;
  denoise?: number;
  steps?: number;
  cfg?: number;
  cropFactor?: number;
  guideSize?: number;
  maskDilation?: number;
  blendFeather?: number;
  mergeRegions?: boolean;
}

/** 模型写入工作台「炼丹页」的参数草稿 */
export interface WorkbenchTrainDraft {
  projectName?: string;
  triggerWord?: string;
  customDir?: string;
  numRepeats?: number;
  maxTrainEpochs?: number;
  saveEveryNEpochs?: number;
  networkDim?: number;
  networkAlpha?: number;
  optimizer?: "AdamW8bit" | "Prodigy" | "pytorch_optimizer.CAME";
  learningRate?: string;
  autoUnassignAfterTrain?: boolean;
}

/** 工作台跨会话持久化草稿状态（通过单调递增 revision 驱动前端幂等同步） */
export interface WorkbenchDraft {
  revision: number;
  updatedAt: string;
  targetTab?: WorkspaceTab;
  /** 为 true 时在前端现有参数上增量覆盖；为 false 时先恢复默认参数再写入本草稿 */
  merge: boolean;
  note?: string;
  create?: WorkbenchCreateDraft;
  edit?: WorkbenchEditDraft;
  train?: WorkbenchTrainDraft;
}
