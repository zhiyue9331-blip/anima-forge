export type ProviderId =
  | "colab_anima"
  | "antigravity_native"
  | "gemini_api"
  | "openai_image";

export type WorkspaceTab = "create" | "train" | "edit" | "gallery" | "settings";

export type AnimaRating = "safe" | "sensitive" | "nsfw" | "explicit";

export type EditMode = "inpaint" | "detailer" | "semantic";

export type DetailerTarget = "eyes" | "hands" | "custom";

export interface LoraMount {
  name: string;
  strengthModel: number;
  strengthClip: number;
}

export interface GalleryItem {
  id: string;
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
  ephemeral?: boolean;
  downloadPath?: string;
  fileName: string;
  filePath: string;
  favorite: boolean;
}

export interface DriveModelAsset {
  name: string;
  sizeMb: number;
  source: string;
  category: "diffusion_models" | "text_encoders" | "vae" | "lora";
  path?: string;
}

export interface ColabStatus {
  loggedIn: boolean;
  pendingAuthUrl?: string | null;
  pendingDriveAuthUrl?: string | null;
  driveMounted?: boolean;
  connected: boolean;
  endpoint: string;
  accelerator: string;
  bridgeUrl: string;
  mode: string;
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
  trainJob: {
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
  } | null;
  recentLogs: string[];
}

export interface PublicSettings {
  driveRoots: string[];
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
  hasGeminiApiKey: boolean;
  hasOpenaiApiKey: boolean;
}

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

export interface WorkbenchDraft {
  revision: number;
  updatedAt: string;
  targetTab?: WorkspaceTab;
  merge: boolean;
  note?: string;
  create?: WorkbenchCreateDraft;
  edit?: WorkbenchEditDraft;
  train?: WorkbenchTrainDraft;
}

export interface WorkspaceSnapshot {
  initialTab?: WorkspaceTab;
  settings: PublicSettings;
  colab: ColabStatus;
  assets: {
    baseModels: DriveModelAsset[];
    loras: DriveModelAsset[];
    localDriveDetected: boolean;
  };
  gallery: GalleryItem[];
  datasetProjects: string[];
  workbenchDraft?: WorkbenchDraft;
}
