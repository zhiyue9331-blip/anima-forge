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
  mode: "txt2img" | "inpaint" | "semantic_edit" | "import";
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
