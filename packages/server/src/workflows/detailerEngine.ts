import zlib from "node:zlib";
import type { DetailerTarget } from "../types.js";

export interface RgbaImage {
  width: number;
  height: number;
  /** 长度为 width * height * 4 的连续 RGBA 字节数组 */
  data: Uint8Array;
}

export interface DetailerPresetConfig {
  target: DetailerTarget;
  label: string;
  denoise: number;
  steps: number;
  cfg: number;
  sampler: string;
  cropFactor: number;
  minCropSize: number;
  guideSize: number;
  maxSize: number;
  maskDilation: number;
  blendFeather: number;
  noiseMaskFeather: number;
  mergeRegions: boolean;
  defaultNegative: string;
}

/**
 * 经实测对齐的 Anima 2B 局部放大精修 (Detailer) 预设字典
 * - eyes: 对齐 docs/FACEDETAILER-EYES.md 参数（合并双眼以保持视线对称，紧凑羽化避开刘海发饰）
 * - hands: 针对手指粘连/多指/手势重构提高 denoise 与外扩余量，默认分区域逐手放大到 832 精修
 * - custom: 通用局部细节（关节、脚掌、服装配饰）均衡参数
 */
export const DETAILER_PRESETS: Record<DetailerTarget, DetailerPresetConfig> = {
  eyes: {
    target: "eyes",
    label: "修眼 (瞳孔/眼神)",
    denoise: 0.38,
    steps: 22,
    cfg: 4.3,
    sampler: "er_sde",
    cropFactor: 2.2,
    minCropSize: 256,
    guideSize: 832,
    maxSize: 1024,
    maskDilation: 0,
    blendFeather: 4,
    noiseMaskFeather: 8,
    mergeRegions: true,
    defaultNegative:
      "bad anatomy, extra eyes, crossed eyes, asymmetric eyes, closed eyes, blurry, deformed pupils, flat eyes, real photo, text, outline, white outline, sticker"
  },
  hands: {
    target: "hands",
    label: "修手 (五指/手势)",
    denoise: 0.62,
    steps: 26,
    cfg: 4.3,
    sampler: "er_sde",
    cropFactor: 2.6,
    minCropSize: 320,
    guideSize: 832,
    maxSize: 1024,
    maskDilation: 8,
    blendFeather: 10,
    noiseMaskFeather: 14,
    mergeRegions: false,
    defaultNegative:
      "bad hands, mutated hands, poorly drawn hands, extra fingers, missing fingers, fused fingers, too many fingers, six fingers, twisted wrist, bad anatomy, deformed, blurry, jpeg artifacts, outline, white outline, sticker"
  },
  custom: {
    target: "custom",
    label: "通用细节 (关节/配饰)",
    denoise: 0.52,
    steps: 24,
    cfg: 4.3,
    sampler: "er_sde",
    cropFactor: 2.4,
    minCropSize: 288,
    guideSize: 832,
    maxSize: 1024,
    maskDilation: 4,
    blendFeather: 8,
    noiseMaskFeather: 10,
    mergeRegions: true,
    defaultNegative:
      "worst quality, low quality, score_1, score_2, score_3, bad anatomy, deformed, disfigured, blurry, jpeg artifacts, outline, white outline, sticker"
  }
};

export interface DetailerPlanOptions {
  target?: DetailerTarget;
  cropFactor?: number;
  minCropSize?: number;
  guideSize?: number;
  maxSize?: number;
  maskDilation?: number;
  blendFeather?: number;
  noiseMaskFeather?: number;
  mergeRegions?: boolean;
}

export interface PlannedDetailerRegion {
  index: number;
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
  upscaledW: number;
  upscaledH: number;
  /** 无缩放原图局部裁片 PNG Buffer (cropW × cropH) */
  cropImagePng: Buffer;
  /** 放大尺度平滑羽化潜空间噪声遮罩 PNG Buffer (upscaledW × upscaledH，R 通道 0..255) */
  upscaledNoiseMaskPng: Buffer;
  /** 本机零损贴回连续混合权重 (cropW * cropH，遮罩外严格等于 0) */
  blendWeight: Float32Array;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(typeAndData: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < typeAndData.length; i++) {
    c = CRC32_TABLE[(c ^ typeAndData[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * 检测 Buffer 是否为标准 PNG 格式
 */
export function isPngBuffer(buf: Buffer): boolean {
  return buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIG);
}

/**
 * 纯 TypeScript 零原生依赖解码标准非隔行 PNG 至 8-bit RGBA 像素矩阵
 */
export function decodePngToRgba(buf: Buffer): RgbaImage {
  if (!isPngBuffer(buf)) {
    throw new Error("输入图像不是有效的 PNG 格式");
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Buffer[] = [];

  let offset = 8;
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`PNG 数据块截断 (${type})`);
    }
    const chunkData = buf.subarray(dataStart, dataEnd);

    if (type === "IHDR") {
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8];
      colorType = chunkData[9];
      interlace = chunkData[12];
      if (interlace !== 0) {
        throw new Error("暂不支持直接解码 Adam7 隔行扫描 PNG");
      }
      if (bitDepth !== 8 && bitDepth !== 16) {
        throw new Error(`不支持的 PNG 位深: ${bitDepth}`);
      }
    } else if (type === "PLTE") {
      palette = new Uint8Array(chunkData);
    } else if (type === "tRNS") {
      trns = new Uint8Array(chunkData);
    } else if (type === "IDAT") {
      idatChunks.push(chunkData);
    } else if (type === "IEND") {
      break;
    }

    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || idatChunks.length === 0) {
    throw new Error("PNG 缺少有效的 IHDR 或 IDAT 数据");
  }

  const channels =
    colorType === 6
      ? 4
      : colorType === 2
        ? 3
        : colorType === 4
          ? 2
          : colorType === 0 || colorType === 3
            ? 1
            : 0;
  if (channels === 0) {
    throw new Error(`不支持的 PNG 颜色类型: ${colorType}`);
  }

  const bytesPerSample = bitDepth === 16 ? 2 : 1;
  const bpp = channels * bytesPerSample;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  if (raw.length < height * (1 + stride)) {
    throw new Error("PNG 解压扫描行长度不足");
  }

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (1 + stride)];
    const srcBase = y * (1 + stride) + 1;
    const dstBase = y * stride;
    const prevBase = (y - 1) * stride;

    for (let i = 0; i < stride; i++) {
      const xByte = raw[srcBase + i];
      const a = i >= bpp ? recon[dstBase + i - bpp] : 0;
      const b = y > 0 ? recon[prevBase + i] : 0;
      const c = y > 0 && i >= bpp ? recon[prevBase + i - bpp] : 0;

      let val = xByte;
      if (filter === 1) {
        val = (xByte + a) & 0xff;
      } else if (filter === 2) {
        val = (xByte + b) & 0xff;
      } else if (filter === 3) {
        val = (xByte + ((a + b) >>> 1)) & 0xff;
      } else if (filter === 4) {
        val = (xByte + paethPredictor(a, b, c)) & 0xff;
      } else if (filter !== 0) {
        throw new Error(`未知的 PNG 扫描行滤波器: ${filter}`);
      }
      recon[dstBase + i] = val;
    }
  }

  const out = new Uint8Array(width * height * 4);
  const pixelCount = width * height;

  if (colorType === 6 && bitDepth === 8) {
    out.set(recon);
    return { width, height, data: out };
  }

  for (let p = 0; p < pixelCount; p++) {
    const sIdx = p * bpp;
    const dIdx = p * 4;
    if (colorType === 6) {
      // 16-bit RGBA 取高 8 位
      out[dIdx] = recon[sIdx];
      out[dIdx + 1] = recon[sIdx + 2];
      out[dIdx + 2] = recon[sIdx + 4];
      out[dIdx + 3] = recon[sIdx + 6];
    } else if (colorType === 2) {
      const r = recon[sIdx];
      const g = recon[sIdx + bytesPerSample];
      const b = recon[sIdx + bytesPerSample * 2];
      let a = 255;
      if (trns && trns.length >= 6) {
        if (r === trns[1] && g === trns[3] && b === trns[5]) a = 0;
      }
      out[dIdx] = r;
      out[dIdx + 1] = g;
      out[dIdx + 2] = b;
      out[dIdx + 3] = a;
    } else if (colorType === 4) {
      const v = recon[sIdx];
      const a = recon[sIdx + bytesPerSample];
      out[dIdx] = v;
      out[dIdx + 1] = v;
      out[dIdx + 2] = v;
      out[dIdx + 3] = a;
    } else if (colorType === 0) {
      const v = recon[sIdx];
      let a = 255;
      if (trns && trns.length >= 2 && v === trns[1]) a = 0;
      out[dIdx] = v;
      out[dIdx + 1] = v;
      out[dIdx + 2] = v;
      out[dIdx + 3] = a;
    } else if (colorType === 3) {
      if (!palette) throw new Error("索引色 PNG 缺少 PLTE 调色板");
      const idx = recon[sIdx];
      out[dIdx] = palette[idx * 3] ?? 0;
      out[dIdx + 1] = palette[idx * 3 + 1] ?? 0;
      out[dIdx + 2] = palette[idx * 3 + 2] ?? 0;
      out[dIdx + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }

  return { width, height, data: out };
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const buf = Buffer.allocUnsafe(12 + data.length);
  buf.writeUInt32BE(data.length, 0);
  buf.write(type, 4, 4, "ascii");
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(buf, 8);
  const crc = crc32(buf.subarray(4, 8 + data.length));
  buf.writeUInt32BE(crc, 8 + data.length);
  return buf;
}

/**
 * 将 8-bit RGBA 像素矩阵无损编码为标准 PNG Buffer（使用 Sub 行差分滤波加速并压缩体积）
 */
export function encodeRgbaToPng(width: number, height: number, rgba: Uint8Array): Buffer {
  if (rgba.length !== width * height * 4) {
    throw new Error(`RGBA 像素字节数 (${rgba.length}) 与尺寸 ${width}x${height} 不匹配`);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth 8
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const filtered = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rowIn = y * stride;
    const rowOut = y * (1 + stride);
    filtered[rowOut] = 1; // Sub filter
    for (let i = 0; i < stride; i++) {
      const left = i >= 4 ? rgba[rowIn + i - 4] : 0;
      filtered[rowOut + 1 + i] = (rgba[rowIn + i] - left) & 0xff;
    }
  }

  const compressed = zlib.deflateSync(filtered, { level: 6 });
  return Buffer.concat([
    PNG_SIG,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", new Uint8Array(0))
  ]);
}

/**
 * Felzenszwalb & Huttenlocher 精确线性时间 2D 欧氏距离变换 (EDT)
 * 计算每个像素到最近前景像素 (mask[i] === 1) 的欧氏距离
 */
export function computeEuclideanDistanceTransform(
  mask: Uint8Array,
  width: number,
  height: number
): Float32Array {
  const INF = 1e12;
  const total = width * height;
  const grid = new Float64Array(total);
  let hasFg = false;

  for (let i = 0; i < total; i++) {
    if (mask[i]) {
      grid[i] = 0;
      hasFg = true;
    } else {
      grid[i] = INF;
    }
  }

  const out = new Float32Array(total);
  if (!hasFg) {
    out.fill(1e6);
    return out;
  }

  const maxDim = Math.max(width, height);
  const f = new Float64Array(maxDim);
  const d = new Float64Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float64Array(maxDim + 1);

  const edt1d = (n: number) => {
    let k = 0;
    v[0] = 0;
    z[0] = -1e20;
    z[1] = 1e20;
    for (let q = 1; q < n; q++) {
      let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) {
        k--;
        s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      }
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = 1e20;
    }
    k = 0;
    for (let q = 0; q < n; q++) {
      while (z[k + 1] < q) k++;
      const dx = q - v[k];
      d[q] = dx * dx + f[v[k]];
    }
  };

  // 1. 沿列变换
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      f[y] = grid[y * width + x];
    }
    edt1d(height);
    for (let y = 0; y < height; y++) {
      grid[y * width + x] = d[y];
    }
  }

  // 2. 沿行变换并开方
  for (let y = 0; y < height; y++) {
    const base = y * width;
    for (let x = 0; x < width; x++) {
      f[x] = grid[base + x];
    }
    edt1d(width);
    for (let x = 0; x < width; x++) {
      out[base + x] = Math.sqrt(d[x]);
    }
  }

  return out;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

interface ConnectedComponent {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  pixels: number[];
}

function bboxDistance(a: ConnectedComponent, b: ConnectedComponent): number {
  const dx = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
  const dy = Math.max(0, a.minY - b.maxY, b.minY - a.maxY);
  return Math.hypot(dx, dy);
}

/**
 * 从遮罩 RGBA 图像中提取对齐到原图尺寸的二值前景掩膜
 * 同时兼容：
 * 1) 工作台画笔导出的黑底白斑遮罩 (R > 24 && A > 24)
 * 2) Codex 文档中 Alpha=0 代表重绘挖空区的 RGBA 裁片遮罩
 */
function extractAlignedBinaryMask(maskImg: RgbaImage, srcW: number, srcH: number): Uint8Array {
  const bin = new Uint8Array(srcW * srcH);
  let hasTransparentHole = false;
  let hasOpaquePixel = false;
  for (let i = 3; i < maskImg.data.length; i += 4) {
    const a = maskImg.data[i];
    if (a < 128) hasTransparentHole = true;
    if (a >= 128) hasOpaquePixel = true;
  }

  // 检查是否为 Alpha 挖空型遮罩（存在透明重绘洞且非全透明画布）
  let blackWhiteCount = 0;
  for (let y = 0; y < srcH; y++) {
    const my = Math.min(maskImg.height - 1, Math.floor((y * maskImg.height) / srcH));
    for (let x = 0; x < srcW; x++) {
      const mx = Math.min(maskImg.width - 1, Math.floor((x * maskImg.width) / srcW));
      const idx = (my * maskImg.width + mx) * 4;
      const r = maskImg.data[idx];
      const a = maskImg.data[idx + 3];
      if (r > 24 && a > 24) {
        bin[y * srcW + x] = 1;
        blackWhiteCount++;
      }
    }
  }

  // 若整张图全为非黑底但带有 Alpha=0 挖空区（例如直接上传了带透明眼洞的 RGBA 图），则取 Alpha < 128 为重绘区
  if (hasTransparentHole && hasOpaquePixel && blackWhiteCount > srcW * srcH * 0.85) {
    bin.fill(0);
    for (let y = 0; y < srcH; y++) {
      const my = Math.min(maskImg.height - 1, Math.floor((y * maskImg.height) / srcH));
      for (let x = 0; x < srcW; x++) {
        const mx = Math.min(maskImg.width - 1, Math.floor((x * maskImg.width) / srcW));
        const a = maskImg.data[(my * maskImg.width + mx) * 4 + 3];
        if (a < 128) {
          bin[y * srcW + x] = 1;
        }
      }
    }
  }

  return bin;
}

/**
 * 规划局部放大精修 (Detailer) 裁片、放大分辨率、潜空间羽化遮罩与本机零损混合权重
 */
export function planDetailerRegions(
  srcImg: RgbaImage,
  maskImg: RgbaImage,
  options: DetailerPlanOptions = {}
): PlannedDetailerRegion[] {
  const preset = DETAILER_PRESETS[options.target || "eyes"];
  const cropFactor = Math.max(1.2, Math.min(6.0, options.cropFactor ?? preset.cropFactor));
  const minCropSize = Math.max(128, Math.min(768, options.minCropSize ?? preset.minCropSize));
  const guideSize = Math.max(512, Math.min(1280, options.guideSize ?? preset.guideSize));
  const maxSize = Math.max(guideSize, Math.min(1536, options.maxSize ?? preset.maxSize));
  const maskDilation = Math.max(0, Math.min(64, Math.round(options.maskDilation ?? preset.maskDilation)));
  const blendFeather = Math.max(0, Math.min(48, Math.round(options.blendFeather ?? preset.blendFeather)));
  const noiseMaskFeather = Math.max(
    0,
    Math.min(64, Math.round(options.noiseMaskFeather ?? preset.noiseMaskFeather))
  );
  const mergeRegions = options.mergeRegions ?? preset.mergeRegions;

  const { width: srcW, height: srcH } = srcImg;
  const fullMask = extractAlignedBinaryMask(maskImg, srcW, srcH);

  // 8-邻域 BFS 提取连通分量，过滤 < 4 像素的误触孤立点
  const visited = new Uint8Array(srcW * srcH);
  const rawComponents: ConnectedComponent[] = [];
  const queue = new Int32Array(srcW * srcH);

  for (let i = 0; i < fullMask.length; i++) {
    if (!fullMask[i] || visited[i]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    visited[i] = 1;

    let minX = srcW;
    let minY = srcH;
    let maxX = 0;
    let maxY = 0;
    const pixels: number[] = [];

    while (head < tail) {
      const cur = queue[head++];
      pixels.push(cur);
      const cx = cur % srcW;
      const cy = (cur - cx) / srcW;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;

      for (let dy = -1; dy <= 1; dy++) {
        const ny = cy + dy;
        if (ny < 0 || ny >= srcH) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          if (nx < 0 || nx >= srcW) continue;
          const nIdx = ny * srcW + nx;
          if (fullMask[nIdx] && !visited[nIdx]) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }
    }

    if (pixels.length >= 4) {
      rawComponents.push({ minX, minY, maxX, maxY, pixels });
    }
  }

  if (rawComponents.length === 0) {
    throw new Error("未在遮罩中检测到有效涂抹区域，请先在原图上涂抹需要精修的眼睛或手部位置。");
  }

  // 分组合并：mergeRegions=true 全部合为一个上下文（适合双眼/双手紧握）；false 时仅归并 <=28px 的同部位断笔，分离左右手
  let groups: ConnectedComponent[] = [];
  if (mergeRegions || rawComponents.length === 1) {
    const merged: ConnectedComponent = {
      minX: Math.min(...rawComponents.map((c) => c.minX)),
      minY: Math.min(...rawComponents.map((c) => c.minY)),
      maxX: Math.max(...rawComponents.map((c) => c.maxX)),
      maxY: Math.max(...rawComponents.map((c) => c.maxY)),
      pixels: rawComponents.flatMap((c) => c.pixels)
    };
    groups = [merged];
  } else {
    const remaining = [...rawComponents];
    while (remaining.length > 0) {
      const seed = remaining.shift()!;
      let changed = true;
      while (changed) {
        changed = false;
        for (let i = remaining.length - 1; i >= 0; i--) {
          if (bboxDistance(seed, remaining[i]) <= 28) {
            const other = remaining.splice(i, 1)[0];
            seed.minX = Math.min(seed.minX, other.minX);
            seed.minY = Math.min(seed.minY, other.minY);
            seed.maxX = Math.max(seed.maxX, other.maxX);
            seed.maxY = Math.max(seed.maxY, other.maxY);
            for (let p = 0; p < other.pixels.length; p++) {
              seed.pixels.push(other.pixels[p]);
            }
            changed = true;
          }
        }
      }
      groups.push(seed);
    }
    // 最多处理前 4 个最大独立区域，避免异常满屏碎点触发过多采样轮次
    groups.sort((a, b) => b.pixels.length - a.pixels.length);
    if (groups.length > 4) {
      groups = groups.slice(0, 4);
    }
  }

  const outExt = blendFeather > 0 ? Math.max(1, Math.round(blendFeather * 0.35)) : 0;
  const inExt = blendFeather > 0 ? Math.max(1, blendFeather - outExt) : 0;
  const totalMargin = maskDilation + outExt + 10;

  return groups.map((group, index) => {
    const effX1 = Math.max(0, group.minX - totalMargin);
    const effY1 = Math.max(0, group.minY - totalMargin);
    const effX2 = Math.min(srcW, group.maxX + 1 + totalMargin);
    const effY2 = Math.min(srcH, group.maxY + 1 + totalMargin);
    const effW = effX2 - effX1;
    const effH = effY2 - effY1;
    const maskSpanW = group.maxX - group.minX + 1 + maskDilation * 2;
    const maskSpanH = group.maxY - group.minY + 1 + maskDilation * 2;

    // 基于涂抹目标自身跨度乘以 cropFactor 计算上下文视野，并保持接近均衡纵横比（避免双眼细横条缺失眉弓与鼻梁纵向参照）
    const baseSide = Math.max(minCropSize, Math.round(Math.max(maskSpanW, maskSpanH) * cropFactor));
    const cropW = Math.min(
      srcW,
      Math.max(minCropSize, effW + 8, Math.round(maskSpanW * cropFactor), Math.round(baseSide * 0.78))
    );
    const cropH = Math.min(
      srcH,
      Math.max(minCropSize, effH + 8, Math.round(maskSpanH * cropFactor), Math.round(baseSide * 0.78))
    );

    const centerX = (group.minX + group.maxX + 1) / 2;
    const centerY = (group.minY + group.maxY + 1) / 2;
    let cropX = Math.round(centerX - cropW / 2);
    let cropY = Math.round(centerY - cropH / 2);
    cropX = Math.max(0, Math.min(srcW - cropW, cropX));
    cropY = Math.max(0, Math.min(srcH - cropH, cropY));

    // 1. 提取无缩放原图局部裁片 RGBA 与该区域局部二值遮罩
    const cropRgba = new Uint8Array(cropW * cropH * 4);
    const localRawMask = new Uint8Array(cropW * cropH);
    for (let y = 0; y < cropH; y++) {
      const srcRowStart = ((cropY + y) * srcW + cropX) * 4;
      const dstRowStart = y * cropW * 4;
      cropRgba.set(srcImg.data.subarray(srcRowStart, srcRowStart + cropW * 4), dstRowStart);
    }
    for (let p = 0; p < group.pixels.length; p++) {
      const gIdx = group.pixels[p];
      const gx = gIdx % srcW;
      const gy = (gIdx - gx) / srcW;
      const lx = gx - cropX;
      const ly = gy - cropY;
      if (lx >= 0 && lx < cropW && ly >= 0 && ly < cropH) {
        localRawMask[ly * cropW + lx] = 1;
      }
    }

    // 2. 通过精确 EDT 完成圆形平滑膨胀 (maskDilation)
    const distFromRaw = computeEuclideanDistanceTransform(localRawMask, cropW, cropH);
    const dilatedMask = new Uint8Array(cropW * cropH);
    const invDilatedMask = new Uint8Array(cropW * cropH);
    for (let i = 0; i < dilatedMask.length; i++) {
      const inside = distFromRaw[i] <= maskDilation ? 1 : 0;
      dilatedMask[i] = inside;
      invDilatedMask[i] = inside ? 0 : 1;
    }

    // 3. 计算有向距离场 sd（掩膜内部为正，外部为负，边界为 0）与本机零损混合权重 blendWeight
    const distOut = computeEuclideanDistanceTransform(dilatedMask, cropW, cropH);
    const distIn = computeEuclideanDistanceTransform(invDilatedMask, cropW, cropH);
    const blendWeight = new Float32Array(cropW * cropH);
    const coreRepaintMask = new Uint8Array(cropW * cropH);

    for (let i = 0; i < blendWeight.length; i++) {
      const sd = dilatedMask[i] ? distIn[i] - 0.5 : -(distOut[i] - 0.5);
      if (blendFeather <= 0) {
        blendWeight[i] = sd >= 0 ? 1 : 0;
        coreRepaintMask[i] = sd >= 0 ? 1 : 0;
      } else {
        const w = smoothstep(-outExt, inExt, sd);
        blendWeight[i] = w;
        // 送往 ComfyUI 的重绘核心完整包住所有 blendWeight > 0 的像素，杜绝把未重绘边界贴回原图
        coreRepaintMask[i] = w > 0 ? 1 : 0;
      }
    }

    // 4. 计算对齐 FaceDetailer (guide_size_for=false) 的 16 倍数放大推理尺寸
    const shortSide = Math.min(cropW, cropH);
    const longSide = Math.max(cropW, cropH);
    let scale = shortSide < guideSize ? guideSize / shortSide : 1.0;
    if (longSide * scale > maxSize) {
      scale = maxSize / longSide;
    }
    const upscaledW = Math.max(512, Math.min(maxSize, Math.round((cropW * scale) / 16) * 16));
    const upscaledH = Math.max(512, Math.min(maxSize, Math.round((cropH * scale) / 16) * 16));

    // 5. 在放大尺度 (upscaledW × upscaledH) 上构建连续羽化的潜空间噪声遮罩 PNG
    const upCore = new Uint8Array(upscaledW * upscaledH);
    for (let uy = 0; uy < upscaledH; uy++) {
      const cy = Math.min(cropH - 1, Math.floor((uy * cropH) / upscaledH));
      for (let ux = 0; ux < upscaledW; ux++) {
        const cx = Math.min(cropW - 1, Math.floor((ux * cropW) / upscaledW));
        upCore[uy * upscaledW + ux] = coreRepaintMask[cy * cropW + cx];
      }
    }
    const upDistOut = computeEuclideanDistanceTransform(upCore, upscaledW, upscaledH);
    const noiseMaskRgba = new Uint8Array(upscaledW * upscaledH * 4);
    for (let i = 0; i < upCore.length; i++) {
      let val = 0;
      if (upCore[i]) {
        val = 255;
      } else if (noiseMaskFeather > 0 && upDistOut[i] < noiseMaskFeather) {
        val = Math.round(255 * (1 - smoothstep(0, noiseMaskFeather, upDistOut[i])));
      }
      const p = i * 4;
      noiseMaskRgba[p] = val;
      noiseMaskRgba[p + 1] = val;
      noiseMaskRgba[p + 2] = val;
      noiseMaskRgba[p + 3] = 255;
    }

    return {
      index,
      cropX,
      cropY,
      cropW,
      cropH,
      upscaledW,
      upscaledH,
      cropImagePng: encodeRgbaToPng(cropW, cropH, cropRgba),
      upscaledNoiseMaskPng: encodeRgbaToPng(upscaledW, upscaledH, noiseMaskRgba),
      blendWeight
    };
  });
}

/**
 * 将重绘后的局部裁片按 blendWeight 像素级无损贴回原图画布（in-place 更新 canvas.data）
 * 严格保证所有 blendWeight === 0 的像素及裁片外像素 RGBA 差异为 0，消除全脸/全身 VAE 编解码色差
 */
export function compositeDetailerRegionInPlace(
  canvas: RgbaImage,
  region: Pick<PlannedDetailerRegion, "cropX" | "cropY" | "cropW" | "cropH" | "blendWeight">,
  redrawnCrop: RgbaImage
): void {
  const { cropX, cropY, cropW, cropH, blendWeight } = region;
  for (let y = 0; y < cropH; y++) {
    const dstY = cropY + y;
    if (dstY < 0 || dstY >= canvas.height) continue;
    const redrawnY =
      redrawnCrop.height === cropH
        ? y
        : Math.min(redrawnCrop.height - 1, Math.floor((y * redrawnCrop.height) / cropH));

    for (let x = 0; x < cropW; x++) {
      const w = blendWeight[y * cropW + x];
      if (w <= 0) continue;

      const dstX = cropX + x;
      if (dstX < 0 || dstX >= canvas.width) continue;
      const redrawnX =
        redrawnCrop.width === cropW
          ? x
          : Math.min(redrawnCrop.width - 1, Math.floor((x * redrawnCrop.width) / cropW));

      const dstIdx = (dstY * canvas.width + dstX) * 4;
      const srcIdx = (redrawnY * redrawnCrop.width + redrawnX) * 4;

      canvas.data[dstIdx] = Math.round(
        canvas.data[dstIdx] + (redrawnCrop.data[srcIdx] - canvas.data[dstIdx]) * w
      );
      canvas.data[dstIdx + 1] = Math.round(
        canvas.data[dstIdx + 1] + (redrawnCrop.data[srcIdx + 1] - canvas.data[dstIdx + 1]) * w
      );
      canvas.data[dstIdx + 2] = Math.round(
        canvas.data[dstIdx + 2] + (redrawnCrop.data[srcIdx + 2] - canvas.data[dstIdx + 2]) * w
      );
      // 严格保留原图 Alpha 通道不变
    }
  }
}

const HEAD_AND_FACE_TAG_RE =
  /\b(eye|eyes|iris|irises|pupil|pupils|eyelash|eyelashes|eyebrow|eyebrows|hair|bangs|twintails|ponytail|braid|smile|mouth|lips|teeth|blush|face|facial|looking at viewer|head tilt|tilted head|hair ornament|hat|headwear|earrings)\b/i;

/**
 * 基于原图提示词与挂载 LoRA，智能提炼适合局部放大精修 (修眼 / 修手 / 通用细节) 的正负向提示词
 * - 修手时自动剥离五官、发型、头饰等头部标签，防止高 denoise 下在手部生成头发或眼睛幻觉
 */
export function buildSuggestedDetailerPrompt(opts: {
  target: DetailerTarget;
  sourcePrompt?: string;
  loraNames?: string[];
}): { prompt: string; negativePrompt: string } {
  const preset = DETAILER_PRESETS[opts.target];
  const rawTokens = (opts.sourcePrompt || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  const ratingMatch = (opts.sourcePrompt || "").match(/\b(safe|sensitive|nsfw|explicit)\b/i);
  const ratingToken = ratingMatch ? ratingMatch[1].toLowerCase() : "safe";

  // 从挂载的 LoRA 文件名推断可能的角色触发词（如 lanhaiqing_anima_v1.safetensors -> lanhaiqing）
  const inferredTriggers = (opts.loraNames || [])
    .map((n) => n.replace(/\.safetensors$/i, "").split(/[_-]/)[0]?.toLowerCase())
    .filter((t): t is string => Boolean(t && t.length >= 3 && t !== "anima"));

  const subjectToken =
    rawTokens.find((t) => /^(1girl|1boy|2girls|multiple girls)$/i.test(t)) || "1girl";
  const presentTriggers = rawTokens.filter((t) =>
    inferredTriggers.some((trig) => t.toLowerCase() === trig)
  );
  const activeTriggers =
    presentTriggers.length > 0 ? presentTriggers : inferredTriggers.slice(0, 1);

  if (opts.target === "eyes") {
    // 保留原图中角色主体与面部朝向特征，注入高精细虹膜高光与睫毛描述（修眼局部一律使用 safe 头部词）
    const viewToken =
      rawTokens.find((t) => /\b(front view|profile|side view|head tilt|tilted head)\b/i.test(t)) ||
      "front view";
    const keptHeadTokens = rawTokens
      .filter(
        (t) =>
          !/^(masterpiece|best quality|score_\d+|safe|sensitive|nsfw|explicit|1girl|1boy|solo)$/i.test(
            t
          ) &&
          !activeTriggers.includes(t) &&
          /\b(hair|eyes|iris|pupil|eyelash|smile|looking at viewer|ornament)\b/i.test(t)
      )
      .slice(0, 5);

    const parts = [
      "masterpiece",
      "best quality",
      "score_7",
      "safe",
      ...activeTriggers,
      subjectToken,
      "solo",
      ...keptHeadTokens,
      "detailed eyes",
      "detailed irises",
      "clear pupils",
      "delicate eyelashes",
      "anime illustration",
      viewToken
    ];
    const deduped = Array.from(new Set(parts.map((p) => p.trim()).filter(Boolean)));
    return {
      prompt: deduped.join(", "),
      negativePrompt: preset.defaultNegative
    };
  }

  if (opts.target === "hands") {
    // 修手关键法则：剥离所有五官、发型、头饰词，仅保留角色触发词（维持画风肤色）、分级与手周围的服装材质词
    const contextGarmentTokens = rawTokens
      .filter(
        (t) =>
          !/^(masterpiece|best quality|score_\d+|safe|sensitive|nsfw|explicit|1girl|1boy|solo|anime illustration)$/i.test(
            t
          ) &&
          !activeTriggers.includes(t) &&
          !HEAD_AND_FACE_TAG_RE.test(t) &&
          /\b(sleeve|sleeves|dress|shirt|gloves|jacket|skirt|holding|hand|hands|arm|arms|wrist)\b/i.test(
            t
          )
      )
      .slice(0, 4);

    const parts = [
      "masterpiece",
      "best quality",
      "score_7",
      ratingToken,
      ...activeTriggers,
      subjectToken,
      "close-up of hand",
      "five fingers",
      "slender fingers",
      "natural hand pose",
      "delicate fingernails",
      ...contextGarmentTokens,
      "clean lineart",
      "anime illustration"
    ];
    const deduped = Array.from(new Set(parts.map((p) => p.trim()).filter(Boolean)));
    return {
      prompt: deduped.join(", "),
      negativePrompt: preset.defaultNegative
    };
  }

  // custom: 通用局部精修，保留非质量重复项并加上精细线条前缀
  const baseClean = rawTokens.filter(
    (t) => !/^(masterpiece|best quality|score_\d+|safe|sensitive|nsfw|explicit)$/i.test(t)
  );
  const parts = [
    "masterpiece",
    "best quality",
    "score_7",
    ratingToken,
    ...(baseClean.length > 0 ? baseClean : [...activeTriggers, subjectToken, "detailed anime illustration"])
  ];
  return {
    prompt: Array.from(new Set(parts)).join(", "),
    negativePrompt: preset.defaultNegative
  };
}
