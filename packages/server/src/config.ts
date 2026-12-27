import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AppSettings,
  DriveModelAsset,
  PublicSettingsView,
  SecretStore,
  WorkbenchCreateDraft,
  WorkbenchDraft,
  WorkbenchEditDraft,
  WorkbenchTrainDraft,
  WorkspaceTab
} from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * 解析命令行参数中的 --data-dir 与 --plugin-root
 */
function parseCliArg(flag: string): string | undefined {
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
    if (arg === flag && process.argv[i + 1]) {
      return process.argv[i + 1];
    }
  }
  return undefined;
}

/**
 * 自动探测本机是否已挂载 Google Drive 桌面客户端（兼容 Windows 盘符与 macOS FileProvider / Volumes）
 */
export function detectLocalGoogleDriveMount(preferredRoots?: string[]): string {
  const home = os.homedir();
  const candidates: string[] = [
    "G:\\我的云端硬盘",
    "G:\\My Drive",
    "G:\\我的雲端硬碟",
    "H:\\我的云端硬盘",
    "H:\\My Drive",
    "H:\\我的雲端硬碟",
    path.join(home, "Google Drive", "My Drive"),
    path.join(home, "Google Drive", "我的云端硬盘"),
    path.join(home, "GoogleDrive", "My Drive"),
    path.join(home, "GoogleDrive", "我的云端硬盘"),
    "/Volumes/GoogleDrive/My Drive",
    "/Volumes/GoogleDrive/我的云端硬盘",
    "/Volumes/GoogleDrive/我的雲端硬碟"
  ];

  // macOS FileProvider 标准挂载目录: ~/Library/CloudStorage/GoogleDrive-<account>/{我的云端硬盘,My Drive}
  const macCloudStorage = path.join(home, "Library", "CloudStorage");
  try {
    if (fs.existsSync(macCloudStorage) && fs.statSync(macCloudStorage).isDirectory()) {
      const entries = fs
        .readdirSync(macCloudStorage, { withFileTypes: true })
        .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && /^GoogleDrive/i.test(e.name))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        const accountRoot = path.join(macCloudStorage, ent.name);
        for (const sub of ["我的云端硬盘", "My Drive", "我的雲端硬碟"]) {
          candidates.unshift(path.join(accountRoot, sub));
        }
      }
    }
  } catch {
    // 忽略无权限目录枚举异常
  }

  const validMounts: string[] = [];
  const seen = new Set<string>();
  for (const cand of candidates) {
    if (seen.has(cand)) continue;
    seen.add(cand);
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
        validMounts.push(cand);
      }
    } catch {
      // 忽略无权限盘符
    }
  }

  if (validMounts.length <= 1) {
    return validMounts[0] || "";
  }

  // 多账号挂载时优先选择包含 Anima 工作目录的云盘挂载点
  const rootHints = (
    preferredRoots && preferredRoots.length > 0
      ? preferredRoots
      : ["Anima-Forge", "Anima_LoRA_蓝海晴"]
  ).map((r) => r.replace(/^\/content\/drive\/MyDrive\//, "").replace(/^MyDrive[\\/]/i, ""));

  for (const mount of validMounts) {
    for (const hint of rootHints) {
      const probe = path.join(mount, ...hint.split("/").filter(Boolean));
      try {
        if (fs.existsSync(probe)) {
          return mount;
        }
      } catch {
        // 忽略探测异常
      }
    }
  }

  return validMounts[0];
}

export class ConfigManager {
  public readonly pluginRoot: string;
  public readonly dataDir: string;
  private readonly settingsPath: string;
  private readonly secretsPath: string;
  private readonly workbenchDraftPath: string;
  private cachedDraft: WorkbenchDraft | null = null;
  private cachedDraftMtimeMs = -1;

  constructor() {
    // 编译后位于 plugin-bundle/bin/anima-forge-server.mjs，开发态位于 packages/server/src
    const defaultRoot = fs.existsSync(path.resolve(__dirname, "../plugin.json"))
      ? path.resolve(__dirname, "..")
      : path.resolve(__dirname, "../../../plugin-bundle");

    const agyPluginDataDir = path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "anima-forge");
    const defaultDataDir = fs.existsSync(agyPluginDataDir)
      ? agyPluginDataDir
      : path.join(os.homedir(), ".gemini", "anima-forge-data");

    this.pluginRoot = parseCliArg("--plugin-root") || process.env.ANIMA_FORGE_PLUGIN_ROOT || defaultRoot;
    this.dataDir = parseCliArg("--data-dir") || process.env.ANIMA_FORGE_DATA_DIR || defaultDataDir;

    fs.mkdirSync(this.dataDir, { recursive: true });
    this.settingsPath = path.join(this.dataDir, "settings.json");
    this.secretsPath = path.join(this.dataDir, "secrets.json");
    this.workbenchDraftPath = path.join(this.dataDir, "workbench_draft.json");
  }

  public get uiHtmlPath(): string {
    if (process.env.ANIMA_FORGE_UI_HTML && fs.existsSync(process.env.ANIMA_FORGE_UI_HTML)) {
      return process.env.ANIMA_FORGE_UI_HTML;
    }
    return path.join(this.pluginRoot, "ui", "index.html");
  }

  public get workersDir(): string {
    return path.join(this.pluginRoot, "workers");
  }

  public getSettings(): AppSettings {
    const detectedMount = detectLocalGoogleDriveMount();
    const defaults: AppSettings = {
      driveRoots: [
        "/content/drive/MyDrive/Anima-Forge",
        "/content/drive/MyDrive/Anima_LoRA_蓝海晴"
      ],
      localDriveMount: detectedMount,
      defaultGpu: "T4",
      highMem: false,
      idleTimeoutMinutes: 35,
      autoUnassignAfterTrain: true,
      hfEndpoint: "",
      defaultProvider: "colab_anima",
      defaultBaseModel: "anima-aesthetic-v1.1.safetensors",
      geminiModel: "gemini-2.5-flash-image",
      openaiBaseUrl: "https://api.openai.com/v1",
      openaiModel: "gpt-image-1"
    };

    try {
      if (fs.existsSync(this.settingsPath)) {
        const raw = JSON.parse(fs.readFileSync(this.settingsPath, "utf-8")) as Partial<AppSettings>;
        const effectiveRoots =
          Array.isArray(raw.driveRoots) && raw.driveRoots.length > 0
            ? raw.driveRoots
            : defaults.driveRoots;
        const savedMount = typeof raw.localDriveMount === "string" ? raw.localDriveMount.trim() : "";
        return {
          ...defaults,
          ...raw,
          localDriveMount:
            savedMount && fs.existsSync(savedMount)
              ? savedMount
              : detectLocalGoogleDriveMount(effectiveRoots),
          driveRoots: effectiveRoots
        };
      }
    } catch {
      // 配置文件损坏时回退至安全默认值
    }
    return defaults;
  }

  public saveSettings(patch: Partial<AppSettings> & { geminiApiKey?: string; openaiApiKey?: string }): PublicSettingsView {
    const current = this.getSettings();
    const { geminiApiKey, openaiApiKey, ...rest } = patch;
    const merged: AppSettings = {
      ...current,
      ...rest,
      driveRoots:
        Array.isArray(rest.driveRoots) && rest.driveRoots.length > 0
          ? rest.driveRoots.map((s) => s.trim()).filter(Boolean)
          : current.driveRoots
    };
    fs.writeFileSync(this.settingsPath, JSON.stringify(merged, null, 2), "utf-8");

    if (geminiApiKey !== undefined || openaiApiKey !== undefined) {
      const sec = this.getSecrets();
      if (geminiApiKey !== undefined) {
        sec.geminiApiKey = geminiApiKey.trim() || undefined;
      }
      if (openaiApiKey !== undefined) {
        sec.openaiApiKey = openaiApiKey.trim() || undefined;
      }
      fs.writeFileSync(this.secretsPath, JSON.stringify(sec, null, 2), { encoding: "utf-8", mode: 0o600 });
    }

    return this.getPublicSettings();
  }

  public getSecrets(): SecretStore {
    try {
      if (fs.existsSync(this.secretsPath)) {
        return JSON.parse(fs.readFileSync(this.secretsPath, "utf-8")) as SecretStore;
      }
    } catch {
      // 忽略解析异常
    }
    return {};
  }

  public getPublicSettings(): PublicSettingsView {
    const settings = this.getSettings();
    const secrets = this.getSecrets();
    return {
      ...settings,
      hasGeminiApiKey: Boolean(secrets.geminiApiKey),
      hasOpenaiApiKey: Boolean(secrets.openaiApiKey)
    };
  }

  /**
   * 读取工作台持久化草稿（带 mtimeMs 内存缓存，高频轮询零 JSON 解析开销）
   */
  public getWorkbenchDraft(): WorkbenchDraft {
    try {
      if (!fs.existsSync(this.workbenchDraftPath)) {
        return { revision: 0, updatedAt: "", merge: true };
      }
      const st = fs.statSync(this.workbenchDraftPath);
      if (this.cachedDraft && st.mtimeMs === this.cachedDraftMtimeMs) {
        return this.cachedDraft;
      }
      const parsed = JSON.parse(fs.readFileSync(this.workbenchDraftPath, "utf-8")) as Partial<WorkbenchDraft>;
      const draft: WorkbenchDraft = {
        revision: typeof parsed.revision === "number" ? parsed.revision : 0,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
        targetTab: parsed.targetTab,
        merge: parsed.merge !== false,
        note: parsed.note,
        create: parsed.create,
        edit: parsed.edit,
        train: parsed.train
      };
      this.cachedDraft = draft;
      this.cachedDraftMtimeMs = st.mtimeMs;
      return draft;
    } catch {
      return { revision: 0, updatedAt: "", merge: true };
    }
  }

  /**
   * 写入模型下发的工作台提示词与参数草稿，并递增 revision 触发前端实时同步
   */
  public saveWorkbenchDraft(update: {
    targetTab?: WorkspaceTab;
    merge?: boolean;
    note?: string;
    create?: WorkbenchCreateDraft;
    edit?: WorkbenchEditDraft;
    train?: WorkbenchTrainDraft;
  }): WorkbenchDraft {
    const current = this.getWorkbenchDraft();
    const shouldMerge = update.merge !== false;

    const stripUndefined = <T extends Record<string, any>>(obj?: T): T | undefined => {
      if (!obj) return undefined;
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined) {
          out[k] = v;
        }
      }
      return Object.keys(out).length > 0 ? (out as T) : undefined;
    };

    const nextCreate = shouldMerge
      ? stripUndefined({ ...(current.create || {}), ...(stripUndefined(update.create) || {}) })
      : stripUndefined(update.create);

    const nextEdit = shouldMerge
      ? stripUndefined({ ...(current.edit || {}), ...(stripUndefined(update.edit) || {}) })
      : stripUndefined(update.edit);

    const nextTrain = shouldMerge
      ? stripUndefined({ ...(current.train || {}), ...(stripUndefined(update.train) || {}) })
      : stripUndefined(update.train);

    const nextDraft: WorkbenchDraft = {
      revision: (current.revision || 0) + 1,
      updatedAt: new Date().toISOString(),
      targetTab: update.targetTab,
      merge: shouldMerge,
      note: update.note,
      create: nextCreate,
      edit: nextEdit,
      train: nextTrain
    };

    fs.writeFileSync(this.workbenchDraftPath, JSON.stringify(nextDraft, null, 2), "utf-8");
    try {
      const st = fs.statSync(this.workbenchDraftPath);
      this.cachedDraft = nextDraft;
      this.cachedDraftMtimeMs = st.mtimeMs;
    } catch {
      this.cachedDraft = nextDraft;
    }
    return nextDraft;
  }

  /**
   * 将 Colab 云端路径 (/content/drive/MyDrive/xxx) 映射为本机 Google Drive 挂载路径
   */
  public resolveLocalDriveFolder(colabDrivePath: string): string | null {
    const mount = this.getSettings().localDriveMount;
    if (!mount || !fs.existsSync(mount)) {
      return null;
    }
    const prefix = "/content/drive/MyDrive/";
    const rel = colabDrivePath.startsWith(prefix)
      ? colabDrivePath.slice(prefix.length)
      : colabDrivePath.replace(/^MyDrive[\\/]/i, "");
    return path.join(mount, ...rel.split("/").filter(Boolean));
  }

  /**
   * 离线直扫本机已挂载的云端硬盘目录（无需开 Colab 卡即可秒级列出已缓存的 Anima 底模与蓝海晴等 LoRA）
   */
  public scanLocalDriveAssets(): DriveModelAsset[] {
    const settings = this.getSettings();
    if (!settings.localDriveMount || !fs.existsSync(settings.localDriveMount)) {
      return [];
    }

    const found = new Map<string, DriveModelAsset>();

    const walkSafetensors = (dir: string, categoryHint?: DriveModelAsset["category"], maxDepth = 4) => {
      if (maxDepth < 0 || !fs.existsSync(dir)) return;
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (ent.name.startsWith("._") || ent.name === ".DS_Store") continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          // 跳过 sd_scripts_format 目录，避免把未转换键名的原始 LoRA 与 comfyui_format 混用
          if (ent.name === "sd_scripts_format") continue;
          walkSafetensors(full, categoryHint, maxDepth - 1);
        } else if (ent.isFile() && ent.name.endsWith(".safetensors")) {
          try {
            const st = fs.statSync(full);
            const sizeMb = Math.round((st.size / (1024 * 1024)) * 10) / 10;
            const norm = full.replace(/\\/g, "/");
            let cat: DriveModelAsset["category"] = categoryHint || "lora";
            if (norm.includes("/diffusion_models/")) cat = "diffusion_models";
            else if (norm.includes("/text_encoders/")) cat = "text_encoders";
            else if (norm.includes("/vae/")) cat = "vae";

            const key = `${cat}:${ent.name}`;
            if (!found.has(key)) {
              found.set(key, {
                name: ent.name,
                sizeMb,
                source: "local_drive",
                category: cat,
                path: full
              });
            }
          } catch {
            // 忽略单个文件 stat 异常
          }
        }
      }
    };

    for (const colabRoot of settings.driveRoots) {
      const localRoot = this.resolveLocalDriveFolder(colabRoot);
      if (!localRoot || !fs.existsSync(localRoot)) continue;

      walkSafetensors(path.join(localRoot, "base_models"), undefined, 4);
      walkSafetensors(path.join(localRoot, "loras"), "lora", 2);

      // 扫描项目子目录下的 comfyui_format/*.safetensors（如 lanhaiqing_anima_v1/comfyui_format）
      try {
        for (const sub of fs.readdirSync(localRoot, { withFileTypes: true })) {
          if (sub.isDirectory() && sub.name !== "base_models" && sub.name !== "loras") {
            const comfyFmtDir = path.join(localRoot, sub.name, "comfyui_format");
            if (fs.existsSync(comfyFmtDir)) {
              walkSafetensors(comfyFmtDir, "lora", 1);
            }
          }
        }
      } catch {
        // 忽略目录读取错误
      }
    }

    return Array.from(found.values());
  }
}
