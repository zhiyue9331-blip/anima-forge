import fs from "node:fs";
import path from "node:path";
import type { ConfigManager } from "../config.js";
import { inspectImageDimensions } from "../gallery/galleryStore.js";

export interface DatasetImageEntry {
  fileName: string;
  imagePath: string;
  captionPath: string;
  width: number;
  height: number;
  aspectRatio: string;
  caption: string;
  hasTriggerAtStart: boolean;
}

export interface DatasetSummary {
  projectName: string;
  localDir: string;
  driveTargetDir: string | null;
  triggerWord: string;
  totalImages: number;
  captionedCount: number;
  lowResWarnings: string[];
  entries: DatasetImageEntry[];
}

/**
 * 本地零 GPU 数据集备料与云盘同步管理器
 */
export class DatasetManager {
  private readonly datasetsRoot: string;

  constructor(private readonly config: ConfigManager) {
    this.datasetsRoot = path.join(this.config.dataDir, "datasets");
    fs.mkdirSync(this.datasetsRoot, { recursive: true });
  }

  public listProjects(): string[] {
    const names = new Set<string>();
    try {
      for (const ent of fs.readdirSync(this.datasetsRoot, { withFileTypes: true })) {
        if (ent.isDirectory()) names.add(ent.name);
      }
    } catch {
      // 忽略空目录
    }
    const primaryLocal = this.config.resolveLocalDriveFolder(this.config.getSettings().driveRoots[0]);
    if (primaryLocal) {
      const driveDs = path.join(primaryLocal, "datasets");
      if (fs.existsSync(driveDs)) {
        try {
          for (const ent of fs.readdirSync(driveDs, { withFileTypes: true })) {
            if (ent.isDirectory()) names.add(ent.name);
          }
        } catch {
          // 忽略异常
        }
      }
    }
    return Array.from(names).sort();
  }

  public inspectProject(projectName: string, triggerWord = "anima_char", customDir?: string): DatasetSummary {
    const safeName = projectName.trim() || "default_project";
    const localDir = customDir && fs.existsSync(customDir) ? customDir : path.join(this.datasetsRoot, safeName);
    fs.mkdirSync(localDir, { recursive: true });

    const primaryColabRoot = this.config.getSettings().driveRoots[0];
    const primaryLocalDrive = this.config.resolveLocalDriveFolder(primaryColabRoot);
    const driveTargetDir = primaryLocalDrive ? path.join(primaryLocalDrive, "datasets", safeName) : null;

    const exts = new Set([".png", ".jpg", ".jpeg", ".webp"]);
    const files = fs
      .readdirSync(localDir)
      .filter((fn) => !fn.startsWith("._") && exts.has(path.extname(fn).toLowerCase()))
      .sort();

    const entries: DatasetImageEntry[] = [];
    const lowResWarnings: string[] = [];
    let captionedCount = 0;

    for (const fn of files) {
      const imgPath = path.join(localDir, fn);
      const base = fn.slice(0, fn.length - path.extname(fn).length);
      const capPath = path.join(localDir, `${base}.txt`);
      const buf = fs.readFileSync(imgPath);
      const dims = inspectImageDimensions(buf);
      const caption = fs.existsSync(capPath) ? fs.readFileSync(capPath, "utf-8").trim() : "";
      if (caption) captionedCount++;
      if (Math.min(dims.width, dims.height) < 512) {
        lowResWarnings.push(`${fn} (${dims.width}x${dims.height} 低于推荐下限 512px)`);
      }

      const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
      const g = gcd(dims.width || 1, dims.height || 1);
      const firstToken = caption.split(",")[0]?.trim().toLowerCase() || "";

      entries.push({
        fileName: fn,
        imagePath: imgPath,
        captionPath: capPath,
        width: dims.width,
        height: dims.height,
        aspectRatio: `${Math.round(dims.width / g)}:${Math.round(dims.height / g)}`,
        caption,
        hasTriggerAtStart: Boolean(triggerWord && firstToken === triggerWord.trim().toLowerCase())
      });
    }

    return {
      projectName: safeName,
      localDir,
      driveTargetDir,
      triggerWord,
      totalImages: entries.length,
      captionedCount,
      lowResWarnings,
      entries
    };
  }

  /**
   * 批量写入或更新标签（确保首位固定触发词，符合 Anima keep_tokens=1 解耦规范）
   */
  public saveCaptions(
    projectName: string,
    triggerWord: string,
    captions: Array<{ fileName: string; caption: string }>,
    customDir?: string
  ): DatasetSummary {
    const summary = this.inspectProject(projectName, triggerWord, customDir);
    const trig = triggerWord.trim();
    for (const item of captions) {
      const base = item.fileName.replace(/\.[^.]+$/, "");
      const capPath = path.join(summary.localDir, `${base}.txt`);
      let clean = item.caption.trim();
      if (trig) {
        const parts = clean
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s && s.toLowerCase() !== trig.toLowerCase());
        clean = [trig, ...parts].join(", ");
      }
      fs.writeFileSync(capPath, clean + "\n", "utf-8");
    }
    return this.inspectProject(projectName, triggerWord, customDir);
  }

  /**
   * 将本地整理完毕的数据集一键同步至本机挂载的 Google Drive 目录，供 Colab 远端开训
   */
  public syncToLocalGoogleDrive(
    projectName: string,
    customDir?: string
  ): { ok: boolean; syncedFiles: number; driveTargetDir: string; colabDatasetPath: string } {
    const primaryColabRoot = this.config.getSettings().driveRoots[0];
    const colabDatasetPath = `${primaryColabRoot.replace(/\/$/, "")}/datasets/${projectName}`;
    const summary = this.inspectProject(projectName, "", customDir);
    if (!summary.driveTargetDir) {
      throw new Error("未检测到本机挂载的 Google Drive 目录，请在设置页检查本地云盘挂载路径。");
    }

    fs.mkdirSync(summary.driveTargetDir, { recursive: true });
    let syncedFiles = 0;
    for (const ent of summary.entries) {
      fs.copyFileSync(ent.imagePath, path.join(summary.driveTargetDir, ent.fileName));
      syncedFiles++;
      if (fs.existsSync(ent.captionPath)) {
        fs.copyFileSync(ent.captionPath, path.join(summary.driveTargetDir, path.basename(ent.captionPath)));
        syncedFiles++;
      }
    }

    return {
      ok: true,
      syncedFiles,
      driveTargetDir: summary.driveTargetDir,
      colabDatasetPath
    };
  }
}
