import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ConfigManager } from "../config.js";
import type { AnimaRating, GalleryItem, LoraMount, ProviderId } from "../types.js";

export interface SaveGalleryInput {
  imageBuffer: Buffer;
  ext?: ".png" | ".webp" | ".jpg";
  parentId?: string | null;
  provider: ProviderId;
  mode: GalleryItem["mode"];
  prompt: string;
  negativePrompt?: string;
  editInstruction?: string;
  baseModel: string;
  loras?: LoraMount[];
  width: number;
  height: number;
  steps?: number;
  cfg?: number;
  sampler?: string;
  seed?: number;
  denoise?: number;
  rating?: AnimaRating;
  /** 直接保存至本机系统 Downloads 下载目录（不传云盘） */
  directDownload?: boolean;
  /** 无痕直下模式：不写入本地画廊 index.json 持久化列表，仅写入本机 Downloads 并在当前会话内存中提供预览 */
  skipGallery?: boolean;
  notes?: string;
}

/**
 * 本地画廊与父子改图版本树存储管理器
 */
export class GalleryStore {
  private readonly galleryDir: string;
  private readonly imagesDir: string;
  private readonly indexPath: string;
  /** 当前进程会话内的无痕直下图片临时索引（不落盘 index.json，重启即清空索引，物理文件已存入本机 Downloads） */
  private readonly ephemeralItems = new Map<string, GalleryItem>();

  constructor(private readonly config: ConfigManager) {
    this.galleryDir = path.join(this.config.dataDir, "gallery");
    this.imagesDir = path.join(this.galleryDir, "images");
    this.indexPath = path.join(this.galleryDir, "index.json");
    fs.mkdirSync(this.imagesDir, { recursive: true });
  }

  /**
   * 解析并确保本机系统「下载 (Downloads)」目录可用
   */
  public resolveDownloadsDir(): string {
    const sysDownloads = path.join(os.homedir(), "Downloads");
    try {
      fs.mkdirSync(sysDownloads, { recursive: true });
      return sysDownloads;
    } catch {
      const fallback = path.join(this.config.dataDir, "downloads");
      fs.mkdirSync(fallback, { recursive: true });
      return fallback;
    }
  }

  private buildDownloadFilePath(ext: string, rating?: AnimaRating, seed?: number): { fileName: string; fullPath: string } {
    const dlDir = this.resolveDownloadsDir();
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp =
      `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_` +
      `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const tag = rating && rating !== "safe" ? `_${rating}` : "";
    const seedPart = seed !== undefined && seed >= 0 ? `_s${seed}` : `_${crypto.randomBytes(2).toString("hex")}`;
    const fileName = `AnimaForge${tag}_${stamp}${seedPart}${ext}`;
    return {
      fileName,
      fullPath: path.join(dlDir, fileName)
    };
  }

  public listAll(): GalleryItem[] {
    try {
      if (!fs.existsSync(this.indexPath)) {
        return [];
      }
      const items = JSON.parse(fs.readFileSync(this.indexPath, "utf-8")) as GalleryItem[];
      return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    } catch {
      return [];
    }
  }

  private writeAll(items: GalleryItem[]): void {
    fs.writeFileSync(this.indexPath, JSON.stringify(items, null, 2), "utf-8");
  }

  public getById(id: string): GalleryItem | undefined {
    return this.ephemeralItems.get(id) || this.listAll().find((item) => item.id === id);
  }

  /**
   * 获取指定图片所在的完整版本树链条（祖先链 + 直接衍生改图节点）
   */
  public getLineage(id: string): { ancestors: GalleryItem[]; children: GalleryItem[] } {
    if (this.ephemeralItems.has(id)) {
      return { ancestors: [], children: [] };
    }
    const all = this.listAll();
    const byId = new Map(all.map((x) => [x.id, x]));
    const ancestors: GalleryItem[] = [];
    let cur = byId.get(id);
    const guard = new Set<string>();
    while (cur?.parentId && byId.has(cur.parentId) && !guard.has(cur.parentId)) {
      guard.add(cur.parentId);
      const parent = byId.get(cur.parentId)!;
      ancestors.unshift(parent);
      cur = parent;
    }
    const children = all.filter((x) => x.parentId === id);
    return { ancestors, children };
  }

  public saveImage(input: SaveGalleryInput): GalleryItem {
    const id = `af_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const ext = input.ext || ".png";
    const shouldDirectDownload = Boolean(input.directDownload || input.skipGallery);

    let downloadPath: string | undefined;
    let dlFileName: string | undefined;
    if (shouldDirectDownload) {
      const target = this.buildDownloadFilePath(ext, input.rating, input.seed);
      fs.writeFileSync(target.fullPath, input.imageBuffer);
      downloadPath = target.fullPath;
      dlFileName = target.fileName;
    }

    if (input.skipGallery && downloadPath && dlFileName) {
      const ephemeralItem: GalleryItem = {
        id,
        parentId: input.parentId ?? null,
        createdAt: new Date().toISOString(),
        provider: input.provider,
        mode: input.mode,
        prompt: input.prompt,
        negativePrompt: input.negativePrompt || "",
        editInstruction: input.editInstruction,
        baseModel: input.baseModel,
        loras: input.loras || [],
        width: input.width,
        height: input.height,
        steps: input.steps ?? 32,
        cfg: input.cfg ?? 4.5,
        sampler: input.sampler ?? "er_sde",
        seed: input.seed ?? -1,
        denoise: input.denoise,
        rating: input.rating,
        ephemeral: true,
        downloadPath,
        fileName: dlFileName,
        filePath: downloadPath,
        favorite: false,
        notes: input.notes
      };
      this.ephemeralItems.set(id, ephemeralItem);
      if (this.ephemeralItems.size > 25) {
        const oldestKey = this.ephemeralItems.keys().next().value;
        if (oldestKey) this.ephemeralItems.delete(oldestKey);
      }
      return ephemeralItem;
    }

    const fileName = `${id}${ext}`;
    const filePath = path.join(this.imagesDir, fileName);
    fs.writeFileSync(filePath, input.imageBuffer);

    const item: GalleryItem = {
      id,
      parentId: input.parentId ?? null,
      createdAt: new Date().toISOString(),
      provider: input.provider,
      mode: input.mode,
      prompt: input.prompt,
      negativePrompt: input.negativePrompt || "",
      editInstruction: input.editInstruction,
      baseModel: input.baseModel,
      loras: input.loras || [],
      width: input.width,
      height: input.height,
      steps: input.steps ?? 32,
      cfg: input.cfg ?? 4.5,
      sampler: input.sampler ?? "er_sde",
      seed: input.seed ?? -1,
      denoise: input.denoise,
      rating: input.rating,
      downloadPath,
      fileName,
      filePath,
      favorite: false,
      notes: input.notes
    };

    const all = this.listAll();
    all.unshift(item);
    this.writeAll(all);
    return item;
  }

  /**
   * 将任意已有作品一键另存至本机系统 Downloads 下载文件夹
   */
  public exportToDownloads(id: string): { item: GalleryItem; downloadPath: string } {
    const item = this.getById(id);
    if (!item || !fs.existsSync(item.filePath)) {
      throw new Error(`未找到本地图片文件: ${id}`);
    }
    if (item.downloadPath && fs.existsSync(item.downloadPath)) {
      return { item, downloadPath: item.downloadPath };
    }
    const ext = path.extname(item.fileName) || ".png";
    const target = this.buildDownloadFilePath(ext, item.rating, item.seed);
    fs.copyFileSync(item.filePath, target.fullPath);
    item.downloadPath = target.fullPath;
    if (!item.ephemeral) {
      const all = this.listAll();
      const hit = all.find((x) => x.id === id);
      if (hit) {
        hit.downloadPath = target.fullPath;
        this.writeAll(all);
      }
    }
    return { item, downloadPath: target.fullPath };
  }

  /**
   * 读取图片为 DataURL 供 MCP App 沙盒面板展示
   */
  public readImageDataUrl(id: string): { item: GalleryItem; dataUrl: string } | null {
    const item = this.getById(id);
    if (!item || !fs.existsSync(item.filePath)) {
      return null;
    }
    const buf = fs.readFileSync(item.filePath);
    const ext = path.extname(item.fileName).toLowerCase();
    const mime = ext === ".webp" ? "image/webp" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "image/png";
    return {
      item,
      dataUrl: `data:${mime};base64,${buf.toString("base64")}`
    };
  }

  public toggleFavorite(id: string): GalleryItem | null {
    const all = this.listAll();
    const target = all.find((x) => x.id === id);
    if (!target) return null;
    target.favorite = !target.favorite;
    this.writeAll(all);
    return target;
  }

  public deleteItem(id: string): boolean {
    const all = this.listAll();
    const idx = all.findIndex((x) => x.id === id);
    if (idx === -1) return false;
    const [removed] = all.splice(idx, 1);
    // 将子节点的 parentId 上移至被删节点的父节点，防止版本树断裂
    for (const item of all) {
      if (item.parentId === removed.id) {
        item.parentId = removed.parentId;
      }
    }
    this.writeAll(all);
    try {
      if (fs.existsSync(removed.filePath)) {
        fs.unlinkSync(removed.filePath);
      }
    } catch {
      // 忽略文件清理异常
    }
    return true;
  }

  /**
   * 从云盘已有成品图目录（如 Anima_LoRA_蓝海晴/.../infer_gallery 或 comfyui_outputs）快速导入画廊
   */
  public syncExistingDriveSamples(): number {
    const all = this.listAll();
    const knownNotes = new Set(all.map((x) => x.notes).filter(Boolean));
    let imported = 0;

    for (const colabRoot of this.config.getSettings().driveRoots) {
      const localRoot = this.config.resolveLocalDriveFolder(colabRoot);
      if (!localRoot || !fs.existsSync(localRoot)) continue;

      const candidateDirs: string[] = [path.join(localRoot, "comfyui_outputs")];
      try {
        for (const sub of fs.readdirSync(localRoot, { withFileTypes: true })) {
          if (sub.isDirectory()) {
            const infDir = path.join(localRoot, sub.name, "infer_gallery");
            if (fs.existsSync(infDir)) candidateDirs.push(infDir);
          }
        }
      } catch {
        // 忽略目录枚举异常
      }

      for (const dir of candidateDirs) {
        if (!fs.existsSync(dir)) continue;
        let files: string[] = [];
        try {
          files = fs
            .readdirSync(dir)
            .filter((f) => !f.startsWith("._") && /\.(png|webp|jpg|jpeg)$/i.test(f));
        } catch {
          continue;
        }
        for (const fn of files.slice(0, 12)) {
          const full = path.join(dir, fn);
          const marker = `drive_import:${full}`;
          if (knownNotes.has(marker)) continue;
          try {
            const stat = fs.statSync(full);
            if (stat.size > 15 * 1024 * 1024) continue;
            const buf = fs.readFileSync(full);
            const dims = inspectImageDimensions(buf);
            const ext = (path.extname(fn).toLowerCase() === ".webp" ? ".webp" : ".png") as ".png" | ".webp";
            this.saveImage({
              imageBuffer: buf,
              ext,
              provider: "colab_anima",
              mode: "import",
              prompt: `云盘历史作品导入 (${fn})`,
              baseModel: fn.includes("aesthetic") ? "anima-aesthetic-v1.1.safetensors" : "anima-base-v1.0.safetensors",
              loras: fn.toLowerCase().includes("lanhaiqing")
                ? [{ name: "lanhaiqing_anima_v1.safetensors", strengthModel: 0.9, strengthClip: 0.9 }]
                : [],
              width: dims.width || 832,
              height: dims.height || 1216,
              notes: marker
            });
            knownNotes.add(marker);
            imported++;
          } catch {
            // 忽略单图导入错误
          }
        }
      }
    }
    return imported;
  }
}

/**
 * 纯 TypeScript 零原生依赖解析 PNG / JPEG / WebP 图像宽高
 */
export function inspectImageDimensions(buf: Buffer): { width: number; height: number } {
  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20)
    };
  }
  // JPEG SOF0 / SOF2
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buf[offset + 1];
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        return {
          height: buf.readUInt16BE(offset + 5),
          width: buf.readUInt16BE(offset + 7)
        };
      }
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      offset += 2 + segLen;
    }
  }
  // WebP VP8X / VP8 / VP8L
  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      return {
        width: 1 + buf.readUIntLE(24, 3),
        height: 1 + buf.readUIntLE(27, 3)
      };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      return {
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff
      };
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const b0 = buf[21];
      const b1 = buf[22];
      const b2 = buf[23];
      const b3 = buf[24];
      return {
        width: 1 + (((b1 & 0x3f) << 8) | b0),
        height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6))
      };
    }
  }
  return { width: 1024, height: 1024 };
}
