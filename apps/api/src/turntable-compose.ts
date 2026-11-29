import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { AppError } from "./errors.js";
import { command } from "./media.js";
import { analyzeBinaryMask, type NormalizedBox, type NormalizedPoint, type PixelBox } from "./turntable-filter.js";

export const TURNTABLE_COMPOSE_ALGO_VERSION = 5;

export const TURNTABLE_CANVAS = {
  width: 720,
  height: 1280,
  maxWidth: 518,
  maxHeight: 716,
  centerX: 360,
  groundY: 1000,
  thumbWidth: 360,
  thumbHeight: 640,
} as const;

export interface ViewPlacement {
  viewId: string;
  sourceBox: PixelBox;
  groupScale: number;
  width: number;
  height: number;
  x: number;
  y: number;
}

export interface ContactInterval {
  x0: number;
  x1: number;
}

const ffmpegRun = (args: string[]) =>
  command("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-threads", "2", "-filter_threads", "1", "-filter_complex_threads", "1", ...args], 120000);

export function solveGroupLayout(views: { viewId: string; pixelBox: PixelBox }[]): Map<string, ViewPlacement> {
  if (!views.length) return new Map();
  // Vertical-axis turntable rotation preserves apparent vertical height across angles while width varies naturally.
  // Normalize each view by its own height to a shared targetHeight bounded so no view exceeds maxWidth.
  let targetHeight: number = TURNTABLE_CANVAS.maxHeight;
  for (const view of views) {
    const bw = Math.max(1, view.pixelBox.width);
    const bh = Math.max(1, view.pixelBox.height);
    const maxHeightForWidth = (TURNTABLE_CANVAS.maxWidth * bh) / bw;
    if (maxHeightForWidth < targetHeight) targetHeight = maxHeightForWidth;
  }
  const normalizedHeight = Math.max(1, Math.round(targetHeight));
  const map = new Map<string, ViewPlacement>();
  for (const view of views) {
    const bh = Math.max(1, view.pixelBox.height);
    const scale = normalizedHeight / bh;
    const width = Math.max(1, Math.min(TURNTABLE_CANVAS.maxWidth, Math.round(view.pixelBox.width * scale)));
    const height = normalizedHeight;
    const x = Math.round(TURNTABLE_CANVAS.centerX - width / 2);
    const y = TURNTABLE_CANVAS.groundY - height;
    map.set(view.viewId, { viewId: view.viewId, sourceBox: view.pixelBox, groupScale: scale, width, height, x, y });
  }
  return map;
}

export function detectBottomContacts(scaledMask: Uint8Array, tw: number, th: number, threshold = 128): ContactInterval[] {
  if (tw < 1 || th < 1 || scaledMask.length !== tw * th) return [{ x0: 0, x1: Math.max(0, tw - 1) }];
  const bandH = Math.max(4, Math.round(th * 0.05));
  const yStart = Math.max(0, th - bandH);
  const cols = new Uint8Array(tw);

  for (let x = 0; x < tw; x++) {
    for (let y = yStart; y < th; y++) {
      if (scaledMask[y * tw + x]! >= threshold) {
        cols[x] = 1;
        break;
      }
    }
  }

  // 1D morphological closing: fill small sawtooth gaps <= max(3, round(tw * 0.02)).
  const maxGap = Math.max(3, Math.round(tw * 0.02));
  let lastOne = -1;
  for (let x = 0; x < tw; x++) {
    if (cols[x]) {
      if (lastOne >= 0 && x - lastOne - 1 <= maxGap) {
        for (let k = lastOne + 1; k < x; k++) cols[k] = 1;
      }
      lastOne = x;
    }
  }

  const minRunWidth = Math.max(2, Math.round(tw * 0.015));
  const intervals: ContactInterval[] = [];
  let start = -1;
  for (let x = 0; x <= tw; x++) {
    const active = x < tw ? cols[x] === 1 : false;
    if (active && start < 0) start = x;
    else if (!active && start >= 0) {
      const end = x - 1;
      if (end - start + 1 >= minRunWidth) intervals.push({ x0: start, x1: end });
      start = -1;
    }
  }

  return intervals.length ? intervals : [{ x0: 0, x1: tw - 1 }];
}

function drawSoftEllipse(
  buffer: Uint8Array,
  canvasW: number,
  canvasH: number,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  peakOpacity: number,
) {
  if (rx <= 0 || ry <= 0 || peakOpacity <= 0) return;
  const xMin = Math.max(0, Math.floor(cx - rx));
  const xMax = Math.min(canvasW - 1, Math.ceil(cx + rx));
  const yMin = Math.max(0, Math.floor(cy - ry));
  const yMax = Math.min(canvasH - 1, Math.ceil(cy + ry));
  for (let y = yMin; y <= yMax; y++) {
    const dy = (y - cy) / ry;
    const dy2 = dy * dy;
    const rowOffset = y * canvasW;
    for (let x = xMin; x <= xMax; x++) {
      const dx = (x - cx) / rx;
      const d2 = dx * dx + dy2;
      if (d2 >= 1) continue;
      const falloff = (1 - d2) * (1 - d2);
      const added = peakOpacity * falloff;
      const prev = buffer[rowOffset + x]! / 255;
      const merged = 1 - (1 - prev) * (1 - added);
      buffer[rowOffset + x] = Math.min(255, Math.round(merged * 255));
    }
  }
}

export function shadowCenterOffset(th: number): number {
  const gapY = Math.max(14, Math.min(24, Math.round(th * 0.032)));
  return gapY + Math.max(4, Math.round(th * 0.012));
}

function makeGaussianKernel(sigma: number): Float32Array {
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const kernel = new Float32Array(radius * 2 + 1);
  const inv2s2 = 1 / (2 * sigma * sigma);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) * inv2s2);
    kernel[i + radius] = v;
    sum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] = kernel[i]! / sum;
  return kernel;
}

function blurSeparable(
  src: Float32Array,
  width: number,
  height: number,
  sigmaX: number,
  sigmaY: number,
): Float32Array {
  const kx = makeGaussianKernel(sigmaX);
  const rx = (kx.length - 1) >> 1;
  const tmp = new Float32Array(width * height);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let k = -rx; k <= rx; k++) {
        const sx = Math.max(0, Math.min(width - 1, x + k));
        acc += src[row + sx]! * kx[k + rx]!;
      }
      tmp[row + x] = acc;
    }
  }

  const ky = makeGaussianKernel(sigmaY);
  const ry = (ky.length - 1) >> 1;
  const dst = new Float32Array(width * height);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let k = -ry; k <= ry; k++) {
        const sy = Math.max(0, Math.min(height - 1, y + k));
        acc += tmp[sy * width + x]! * ky[k + ry]!;
      }
      dst[row + x] = acc;
    }
  }
  return dst;
}

export function renderSilhouetteShadowBuffer(
  canvasW: number,
  canvasH: number,
  dx: number,
  tw: number,
  th: number,
  groundY: number,
  scaledMask: Uint8Array,
): Buffer {
  const buf = Buffer.alloc(canvasW * canvasH);
  if (tw < 1 || th < 1 || scaledMask.length !== tw * th) return buf;

  const gapY = Math.max(14, Math.min(24, Math.round(th * 0.032)));
  const stripTop = Math.max(0, groundY - 12);
  const stripBottom = Math.min(canvasH, groundY + gapY + Math.max(96, Math.round(th * 0.18)));
  const stripH = stripBottom - stripTop;
  if (stripH <= 0) return buf;

  const nearLayer = new Float32Array(canvasW * stripH);
  const farLayer = new Float32Array(canvasW * stripH);

  // Layer 1: Near-base silhouette projection (bottom 24% of product -> crisp contour shadow)
  const zMaxNear = Math.max(8, Math.round(th * 0.24));
  const nearBandH = Math.max(12, Math.min(22, Math.round(th * 0.030)));
  const centerX = dx + tw / 2;

  for (let y = Math.max(0, th - zMaxNear); y < th; y++) {
    const z = th - 1 - y; // 0 at bottom edge, increasing upward
    const t = z / Math.max(1, zMaxNear - 1);
    const weight = Math.pow(1 - t, 1.5);
    const projY = groundY + gapY + t * nearBandH;
    const py0 = Math.floor(projY) - stripTop;
    const fy = projY - Math.floor(projY);
    const spreadX = 1 + 0.035 * t;
    const maskRow = y * tw;

    for (let x = 0; x < tw; x++) {
      const a = scaledMask[maskRow + x]! / 255;
      if (a <= 0.02) continue;
      const val = a * weight;
      const px = Math.round(centerX + (x - tw / 2) * spreadX);
      if (px < 0 || px >= canvasW) continue;
      if (py0 >= 0 && py0 < stripH) {
        const idx = py0 * canvasW + px;
        const v0 = val * (1 - fy);
        if (v0 > nearLayer[idx]!) nearLayer[idx] = v0;
      }
      if (py0 + 1 >= 0 && py0 + 1 < stripH) {
        const idx = (py0 + 1) * canvasW + px;
        const v1 = val * fy;
        if (v1 > nearLayer[idx]!) nearLayer[idx] = v1;
      }
    }
  }

  // Layer 2: Full-body silhouette ambient penumbra (captures upper volume, handles, tabletops)
  const farBandH = Math.max(24, Math.min(46, Math.round(th * 0.064)));
  const farStartY = groundY + gapY + 4;
  for (let y = 0; y < th; y++) {
    const z = th - 1 - y;
    const t = z / Math.max(1, th - 1);
    const weight = 0.26 + 0.74 * Math.exp(-2.4 * t);
    const projY = farStartY + t * farBandH;
    const py = Math.round(projY) - stripTop;
    if (py < 0 || py >= stripH) continue;
    const spreadX = 1 + 0.07 * t;
    const maskRow = y * tw;
    const outRow = py * canvasW;

    for (let x = 0; x < tw; x++) {
      const a = scaledMask[maskRow + x]! / 255;
      if (a <= 0.02) continue;
      const val = a * weight;
      const px = Math.round(centerX + (x - tw / 2) * spreadX);
      if (px < 0 || px >= canvasW) continue;
      const idx = outRow + px;
      if (val > farLayer[idx]!) farLayer[idx] = val;
    }
  }

  const nearBlur = blurSeparable(nearLayer, canvasW, stripH, 7.5, 5.5);
  const farBlur = blurSeparable(farLayer, canvasW, stripH, 18.0, 12.0);

  // Merge dual-sigma optical penumbra and prevent any bleed above groundY + 4
  const fadeStartY = groundY + 4;
  const fadeEndY = groundY + Math.max(10, Math.round(gapY * 0.72));

  for (let sy = 0; sy < stripH; sy++) {
    const canvasY = stripTop + sy;
    if (canvasY <= fadeStartY) continue;
    const topFade = canvasY >= fadeEndY ? 1 : (canvasY - fadeStartY) / Math.max(1, fadeEndY - fadeStartY);
    const row = sy * canvasW;
    const outRow = canvasY * canvasW;
    for (let x = 0; x < canvasW; x++) {
      const a1 = Math.min(1, nearBlur[row + x]!) * 0.42;
      const a2 = Math.min(1, farBlur[row + x]!) * 0.16;
      const merged = (1 - (1 - a1) * (1 - a2)) * topFade;
      if (merged > 0.002) {
        buf[outRow + x] = Math.min(255, Math.round(merged * 255));
      }
    }
  }
  return buf;
}

export function renderContactShadowBuffer(
  canvasW: number,
  canvasH: number,
  dx: number,
  th: number,
  groundY: number,
  contacts: ContactInterval[],
  tw = 0,
): Buffer {
  const buf = Buffer.alloc(canvasW * canvasH);
  const dropY = shadowCenterOffset(th);
  const shadowY = groundY + dropY;
  const ry1 = Math.max(5, Math.min(11, Math.round(th * 0.015)));
  const ry2 = Math.max(11, Math.min(20, Math.round(th * 0.028)));
  const ry3 = Math.max(17, Math.min(30, Math.round(th * 0.042)));

  if (contacts.length <= 1) {
    const c = contacts[0] ?? { x0: 0, x1: 10 };
    const contactSpan = Math.max(6, c.x1 - c.x0 + 1);
    const span = tw > 0 ? Math.max(contactSpan, Math.round(tw * 0.56)) : contactSpan;
    const cx = tw > 0 && contactSpan < tw * 0.56 ? dx + tw / 2 : dx + (c.x0 + c.x1) / 2;
    drawSoftEllipse(buf, canvasW, canvasH, cx, shadowY + 5, (span / 2) * 1.24, ry3, 0.09);
    drawSoftEllipse(buf, canvasW, canvasH, cx, shadowY + 2, (span / 2) * 1.06, ry2, 0.20);
    drawSoftEllipse(buf, canvasW, canvasH, cx, shadowY, (span / 2) * 0.88, ry1, 0.36);
    return buf;
  }

  const first = contacts[0]!;
  const last = contacts[contacts.length - 1]!;
  const fullSpan = Math.max(6, last.x1 - first.x0 + 1);
  drawSoftEllipse(buf, canvasW, canvasH, dx + (first.x0 + last.x1) / 2, shadowY + 4, (fullSpan / 2) * 1.08, ry3, 0.08);
  for (const c of contacts) {
    const span = Math.max(6, c.x1 - c.x0 + 1);
    const cx = dx + (c.x0 + c.x1) / 2;
    drawSoftEllipse(buf, canvasW, canvasH, cx, shadowY + 2, (span / 2) * 1.12, ry2, 0.20);
    drawSoftEllipse(buf, canvasW, canvasH, cx, shadowY, (span / 2) * 0.96, ry1, 0.38);
  }
  return buf;
}

export async function readMaskGrayBuffer(
  maskFile: string,
  width: number,
  height: number,
): Promise<{ data: Uint8Array; pixelBox: PixelBox | null; areaPixels: number; areaRatio: number }> {
  const raw = `${maskFile}.${randomUUID()}.raw`;
  try {
    await ffmpegRun([
      "-protocol_whitelist", "file,pipe",
      "-i", maskFile,
      "-frames:v", "1",
      "-vf", `scale=${width}:${height}:flags=bilinear,format=gray`,
      "-f", "rawvideo",
      "-pix_fmt", "gray",
      raw,
    ]);
    const buf = await readFile(raw);
    if (buf.length !== width * height) {
      throw new AppError("MASK_INVALID", "蒙版尺寸与原图不一致。", 422);
    }
    const stats = analyzeBinaryMask(buf, width, height);
    return { data: buf, pixelBox: stats.pixelBox, areaPixels: stats.areaPixels, areaRatio: stats.areaRatio };
  } finally {
    await rm(raw, { force: true });
  }
}

export async function writeGrayMaskPng(data: Uint8Array, width: number, height: number, outputMaskFile: string): Promise<void> {
  await mkdir(dirname(outputMaskFile), { recursive: true });
  const raw = `${outputMaskFile}.${randomUUID()}.raw`;
  const temp = `${outputMaskFile}.${randomUUID()}.part.png`;
  try {
    await writeFile(raw, data, { mode: 0o600 });
    await ffmpegRun([
      "-protocol_whitelist", "file,pipe",
      "-f", "rawvideo",
      "-pix_fmt", "gray",
      "-s", `${width}x${height}`,
      "-i", raw,
      "-frames:v", "1",
      "-c:v", "png",
      temp,
    ]);
    await rename(temp, outputMaskFile);
  } finally {
    await Promise.all([rm(raw, { force: true }), rm(temp, { force: true })]);
  }
}

export async function readDownsampledRgb(
  imageFile: string,
  width: number,
  height: number,
  maxSide = 256,
): Promise<{ rgb: Buffer; width: number; height: number }> {
  const scale = Math.min(1, maxSide / Math.max(1, width, height));
  const dw = Math.max(16, Math.round(width * scale));
  const dh = Math.max(16, Math.round(height * scale));
  return { rgb: await readRgbPixels(imageFile, dw, dh, true), width: dw, height: dh };
}

export async function readNativeRgb(imageFile: string, width: number, height: number): Promise<Buffer> {
  return readRgbPixels(imageFile, width, height, false);
}

async function readRgbPixels(imageFile: string, width: number, height: number, resize: boolean): Promise<Buffer> {
  const raw = `${imageFile}.${randomUUID()}.rgb`;
  try {
    await ffmpegRun([
      "-protocol_whitelist", "file,pipe",
      "-i", imageFile,
      "-frames:v", "1",
      "-vf", resize ? `scale=${width}:${height}:flags=bilinear,format=rgb24` : "format=rgb24",
      "-f", "rawvideo",
      "-pix_fmt", "rgb24",
      raw,
    ]);
    const rgb = await readFile(raw);
    if (rgb.length !== width * height * 3) {
      throw new AppError("MEDIA_FAILED", "无法读取指定尺寸的 RGB 像素。", 422);
    }
    return rgb;
  } finally {
    await rm(raw, { force: true });
  }
}

export function computeHsvHistogramFromMask(
  rgb: Uint8Array,
  rgbW: number,
  rgbH: number,
  mask: Uint8Array,
  maskW: number,
  maskH: number,
  threshold = 128,
): Float32Array {
  // 12 Hue x 4 Saturation x 4 Value = 192 bins
  const hist = new Float32Array(192);
  let total = 0;
  for (let y = 0; y < rgbH; y++) {
    const my = Math.min(maskH - 1, Math.floor((y * maskH) / rgbH));
    const maskRow = my * maskW;
    const rgbRow = y * rgbW;
    for (let x = 0; x < rgbW; x++) {
      const mx = Math.min(maskW - 1, Math.floor((x * maskW) / rgbW));
      if (mask[maskRow + mx]! < threshold) continue;
      const p = (rgbRow + x) * 3;
      const r = rgb[p]! / 255;
      const g = rgb[p + 1]! / 255;
      const b = rgb[p + 2]! / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const d = max - min;
      let h = 0;
      if (d > 1e-5) {
        if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
        else if (max === g) h = ((b - r) / d + 2) / 6;
        else h = ((r - g) / d + 4) / 6;
      }
      const s = max > 1e-5 ? d / max : 0;
      const hb = Math.min(11, Math.floor(h * 12));
      const sb = Math.min(3, Math.floor(s * 4));
      const vb = Math.min(3, Math.floor(max * 4));
      hist[(hb * 4 + sb) * 4 + vb]! += 1;
      total++;
    }
  }
  if (total > 0) {
    for (let i = 0; i < hist.length; i++) hist[i] = hist[i]! / total;
  }
  return hist;
}

export function histogramSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += Math.sqrt(Math.max(0, a[i]!) * Math.max(0, b[i]!));
  }
  return Math.max(0, Math.min(1, sum));
}

/**
 * Checks whether the RGB patch around a candidate repair point looks visually distinct from
 * the background ring immediately outside `box`, preventing positive repair points on true
 * background-filled hollow rings/frames.
 */
export function isPatchDistinctFromBoxBackground(
  rgb: Uint8Array,
  rgbW: number,
  rgbH: number,
  point: Pick<NormalizedPoint, "x" | "y">,
  box: NormalizedBox,
  similarityThreshold = 0.55,
): boolean {
  const patchMask = new Uint8Array(rgbW * rgbH);
  const cx = Math.max(0, Math.min(rgbW - 1, Math.round(point.x * (rgbW - 1))));
  const cy = Math.max(0, Math.min(rgbH - 1, Math.round(point.y * (rgbH - 1))));
  const rad = Math.max(3, Math.round(Math.min(rgbW, rgbH) * 0.03));
  let patchPixels = 0;
  for (let y = Math.max(0, cy - rad); y <= Math.min(rgbH - 1, cy + rad); y++) {
    const row = y * rgbW;
    for (let x = Math.max(0, cx - rad); x <= Math.min(rgbW - 1, cx + rad); x++) {
      patchMask[row + x] = 255;
      patchPixels++;
    }
  }
  if (!patchPixels) return false;

  const bx0 = Math.min(box.xMin, box.xMax);
  const bx1 = Math.max(box.xMin, box.xMax);
  const by0 = Math.min(box.yMin, box.yMax);
  const by1 = Math.max(box.yMin, box.yMax);
  const bw = Math.max(0.01, bx1 - bx0);
  const bh = Math.max(0.01, by1 - by0);

  const inX0 = Math.floor(Math.max(0, bx0 - bw * 0.03) * rgbW);
  const inX1 = Math.ceil(Math.min(1, bx1 + bw * 0.03) * rgbW) - 1;
  const inY0 = Math.floor(Math.max(0, by0 - bh * 0.03) * rgbH);
  const inY1 = Math.ceil(Math.min(1, by1 + bh * 0.03) * rgbH) - 1;
  const outX0 = Math.floor(Math.max(0, bx0 - bw * 0.16) * rgbW);
  const outX1 = Math.ceil(Math.min(1, bx1 + bw * 0.16) * rgbW) - 1;
  const outY0 = Math.floor(Math.max(0, by0 - bh * 0.16) * rgbH);
  const outY1 = Math.ceil(Math.min(1, by1 + bh * 0.16) * rgbH) - 1;

  const ringMask = new Uint8Array(rgbW * rgbH);
  let ringPixels = 0;
  for (let y = outY0; y <= outY1; y++) {
    const row = y * rgbW;
    for (let x = outX0; x <= outX1; x++) {
      const insideInner = x >= inX0 && x <= inX1 && y >= inY0 && y <= inY1;
      if (!insideInner) {
        ringMask[row + x] = 255;
        ringPixels++;
      }
    }
  }

  // If the box touches all edges leaving too few exterior pixels, fall back to outer 4% border band.
  if (ringPixels < 24) {
    const border = Math.max(2, Math.round(Math.min(rgbW, rgbH) * 0.04));
    for (let y = 0; y < rgbH; y++) {
      const row = y * rgbW;
      for (let x = 0; x < rgbW; x++) {
        if (x < border || x >= rgbW - border || y < border || y >= rgbH - border) {
          ringMask[row + x] = 255;
          ringPixels++;
        }
      }
    }
  }
  if (!ringPixels) return false;

  const patchHist = computeHsvHistogramFromMask(rgb, rgbW, rgbH, patchMask, rgbW, rgbH);
  const ringHist = computeHsvHistogramFromMask(rgb, rgbW, rgbH, ringMask, rgbW, rgbH);
  return histogramSimilarity(patchHist, ringHist) < similarityThreshold;
}

export async function normalizeMaskToPng(inputMaskFile: string, outputMaskFile: string, width: number, height: number): Promise<void> {
  await mkdir(dirname(outputMaskFile), { recursive: true });
  const temp = `${outputMaskFile}.${randomUUID()}.part.png`;
  try {
    // Handle masks with alpha channel (e.g. transparent background with opaque foreground) or grayscale masks.
    const probeRaw = await command("ffprobe", ["-v", "error", "-protocol_whitelist", "file,pipe", "-select_streams", "v:0", "-show_entries", "stream=pix_fmt", "-of", "json", inputMaskFile], 30000);
    const info = JSON.parse(probeRaw) as { streams?: { pix_fmt?: string }[] };
    const pixFmt = info.streams?.[0]?.pix_fmt ?? "";
    const hasAlpha = /^(rgba|bgra|argb|abgr|gbrap|ya)/.test(pixFmt);
    const vf = hasAlpha
      ? `alphaextract,scale=${width}:${height}:flags=bilinear,format=gray`
      : `format=gray,scale=${width}:${height}:flags=bilinear,format=gray`;
    await ffmpegRun([
      "-protocol_whitelist", "file,pipe",
      "-i", inputMaskFile,
      "-frames:v", "1",
      "-vf", vf,
      "-c:v", "png",
      temp,
    ]);
    await rename(temp, outputMaskFile);
  } finally {
    await rm(temp, { force: true });
  }
}

export type TurntableShadowMode = "none" | "silhouette";

export async function composeTurntableView(options: {
  sourceFile: string;
  maskFile: string;
  placement: ViewPlacement;
  outputFull: string;
  outputThumb?: string;
  shadowMode?: TurntableShadowMode;
}): Promise<{ contacts: ContactInterval[]; placement: ViewPlacement }> {
  const { sourceFile, maskFile, placement, outputFull, outputThumb, shadowMode = "none" } = options;
  const { sourceBox: box, width: tw, height: th, x: dx, y: dy } = placement;
  const { width: canvasW, height: canvasH, groundY, thumbWidth, thumbHeight } = TURNTABLE_CANVAS;

  await mkdir(dirname(outputFull), { recursive: true });
  const scratch = `${outputFull}.${randomUUID()}`;
  const scaledMaskRaw = `${scratch}.mask.raw`;
  const shadowRaw = `${scratch}.shadow.raw`;
  const fullPart = `${scratch}.full.png`;
  const thumbPart = `${scratch}.thumb.png`;

  try {
    await ffmpegRun([
      "-protocol_whitelist", "file,pipe",
      "-i", maskFile,
      "-frames:v", "1",
      "-vf", `crop=${box.width}:${box.height}:${box.x}:${box.y},scale=${tw}:${th}:flags=bilinear,format=gray`,
      "-f", "rawvideo",
      "-pix_fmt", "gray",
      scaledMaskRaw,
    ]);
    const scaledMask = await readFile(scaledMaskRaw);
    const contacts = detectBottomContacts(scaledMask, tw, th);

    if (shadowMode === "silhouette") {
      const shadowBuffer = renderSilhouetteShadowBuffer(canvasW, canvasH, dx, tw, th, groundY, scaledMask);
      await writeFile(shadowRaw, shadowBuffer, { mode: 0o600 });

      const filterComplex = [
        `color=c=white:s=${canvasW}x${canvasH},format=rgb24[white]`,
        `color=c=black:s=${canvasW}x${canvasH},format=rgb24[black]`,
        `[2:v]format=gray[sh_a]`,
        `[black][sh_a]alphamerge[shadow]`,
        `[white][shadow]overlay=0:0:format=rgb:shortest=1[bg]`,
        `[0:v]format=rgb24,crop=${box.width}:${box.height}:${box.x}:${box.y}[fg_rgb]`,
        `[1:v]format=gray,crop=${box.width}:${box.height}:${box.x}:${box.y},gblur=sigma=0.5[fg_a]`,
        `[fg_rgb][fg_a]alphamerge,scale=${tw}:${th}:flags=lanczos,setsar=1[fg]`,
        `[bg][fg]overlay=x=${dx}:y=${dy}:format=rgb:shortest=1,format=rgb24[out]`,
      ].join(";");

      await ffmpegRun([
        "-protocol_whitelist", "file,pipe",
        "-i", sourceFile,
        "-protocol_whitelist", "file,pipe",
        "-i", maskFile,
        "-protocol_whitelist", "file,pipe",
        "-f", "rawvideo",
        "-pix_fmt", "gray",
        "-s", `${canvasW}x${canvasH}`,
        "-i", shadowRaw,
        "-filter_complex", filterComplex,
        "-map", "[out]",
        "-frames:v", "1",
        "-c:v", "png",
        fullPart,
      ]);
    } else {
      // Pure #FFFFFF studio background: leave physical ground shadow generation to Kling 4.0 Flash.
      const filterComplex = [
        `color=c=white:s=${canvasW}x${canvasH},format=rgb24[bg]`,
        `[0:v]format=rgb24,crop=${box.width}:${box.height}:${box.x}:${box.y}[fg_rgb]`,
        `[1:v]format=gray,crop=${box.width}:${box.height}:${box.x}:${box.y},gblur=sigma=0.5[fg_a]`,
        `[fg_rgb][fg_a]alphamerge,scale=${tw}:${th}:flags=lanczos,setsar=1[fg]`,
        `[bg][fg]overlay=x=${dx}:y=${dy}:format=rgb:shortest=1,format=rgb24[out]`,
      ].join(";");

      await ffmpegRun([
        "-protocol_whitelist", "file,pipe",
        "-i", sourceFile,
        "-protocol_whitelist", "file,pipe",
        "-i", maskFile,
        "-filter_complex", filterComplex,
        "-map", "[out]",
        "-frames:v", "1",
        "-c:v", "png",
        fullPart,
      ]);
    }
    await rename(fullPart, outputFull);

    if (outputThumb) {
      await mkdir(dirname(outputThumb), { recursive: true });
      await ffmpegRun([
        "-protocol_whitelist", "file,pipe",
        "-i", outputFull,
        "-frames:v", "1",
        "-vf", `scale=${thumbWidth}:${thumbHeight}:flags=lanczos,format=rgb24`,
        "-c:v", "png",
        thumbPart,
      ]);
      await rename(thumbPart, outputThumb);
    }

    return { contacts, placement };
  } finally {
    await Promise.all([
      rm(scaledMaskRaw, { force: true }),
      rm(shadowRaw, { force: true }),
      rm(fullPart, { force: true }),
      rm(thumbPart, { force: true }),
    ]);
  }
}
