import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { AppError } from "./errors.js";
import { command } from "./media.js";

export type TurntableLoopTrimMode = "auto" | "tail_only" | "off";

export type TurntableLoopTrimReason =
  | "none"
  | "head_flash"
  | "tail_stall"
  | "loop_seam"
  | "head_and_tail";

export interface TurntableLoopTrimConfig {
  mode: TurntableLoopTrimMode;
  /** Minimum preserved output duration in seconds (leaves margin above Android 5500ms floor). */
  minDurationSec: number;
  /** Maximum head frames eligible for flash/fade-in/ease-in trimming. */
  maxHeadTrimFrames: number;
  /** Maximum tail duration trimmed in milliseconds (also bounded by minDurationSec). */
  maxTailTrimMs: number;
}

export interface TurntableLoopTrimDecision {
  mode: TurntableLoopTrimMode;
  applied: boolean;
  rawFrames: number;
  /** Inclusive 0-based start frame index. */
  startFrame: number;
  /** Exclusive 0-based end frame index (keptFrames = endFrame - startFrame). */
  endFrame: number;
  keptFrames: number;
  headTrimFrames: number;
  tailTrimFrames: number;
  trimmedMs: number;
  reason: TurntableLoopTrimReason;
  baselineStepMad: number;
  tailMinRatio: number;
}

export const DEFAULT_TURNTABLE_LOOP_TRIM: TurntableLoopTrimConfig = {
  mode: "auto",
  minDurationSec: 5.58,
  maxHeadTrimFrames: 3,
  maxTailTrimMs: 450,
};

const ANALYSIS_WIDTH = 90;
const ANALYSIS_HEIGHT = 160;
const WHITE_PIXEL_CUTOFF = 245;
const STATIC_BASELINE_MAD = 0.35;
const BG_FLASH_DIFF = 10;
const BG_TAIL_STABLE_DIFF = 5;
const SHADOW_FADE_DIFF = 6;
const SHADOW_TAIL_STABLE_DIFF = 6;
const HEAD_EASE_IN_RATIO = 0.40;
const TAIL_STALL_SMOOTH_RATIO = 0.48;
const TAIL_STALL_DIRECT_RATIO = 0.42;
const TAIL_BLIP_RATIO = 0.62;

export function turntableLoopTrimSettings(env: NodeJS.ProcessEnv): TurntableLoopTrimConfig {
  const modeRaw = env.TURNTABLE_LOOP_TRIM_MODE?.trim().toLowerCase();
  let mode: TurntableLoopTrimMode = DEFAULT_TURNTABLE_LOOP_TRIM.mode;
  if (modeRaw) {
    if (modeRaw !== "auto" && modeRaw !== "tail_only" && modeRaw !== "off") {
      throw new AppError("TURNTABLE_CONFIG", "TURNTABLE_LOOP_TRIM_MODE 仅支持 auto、tail_only 或 off。");
    }
    mode = modeRaw;
  }

  let maxTailTrimMs = DEFAULT_TURNTABLE_LOOP_TRIM.maxTailTrimMs;
  const maxTailRaw = env.TURNTABLE_LOOP_TRIM_MAX_TAIL_MS?.trim();
  if (maxTailRaw) {
    const parsed = Number(maxTailRaw);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 500) {
      throw new AppError("TURNTABLE_CONFIG", "TURNTABLE_LOOP_TRIM_MAX_TAIL_MS 须为 0–500 的整数毫秒。");
    }
    maxTailTrimMs = parsed;
  }

  return {
    ...DEFAULT_TURNTABLE_LOOP_TRIM,
    mode,
    maxTailTrimMs,
  };
}

function foregroundMad(a: Uint8Array, b: Uint8Array): number {
  let sum = 0;
  let count = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    if (va > WHITE_PIXEL_CUTOFF && vb > WHITE_PIXEL_CUTOFF) continue;
    sum += Math.abs(va - vb);
    count++;
  }
  return count > 0 ? sum / count : 0;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function bgCornerMean(frame: Uint8Array, width: number, height: number): number {
  const topRows = Math.max(2, Math.round(height * 0.08));
  const sideCols = Math.max(2, Math.round(width * 0.14));
  let sum = 0;
  let count = 0;
  for (let y = 0; y < topRows; y++) {
    const row = y * width;
    for (let x = 0; x < sideCols; x++) {
      sum += frame[row + x]!;
      count++;
    }
    for (let x = Math.max(sideCols, width - sideCols); x < width; x++) {
      sum += frame[row + x]!;
      count++;
    }
  }
  return count > 0 ? sum / count : 255;
}

function shadowBandMean(frame: Uint8Array, width: number, height: number): number {
  // Ground contact shadow band around groundY = 1000 / 1280 = 0.781
  const y0 = Math.max(0, Math.round(height * 0.76));
  const y1 = Math.min(height - 1, Math.round(height * 0.87));
  const x0 = Math.max(0, Math.round(width * 0.16));
  const x1 = Math.min(width - 1, Math.round(width * 0.84));
  let sum = 0;
  let count = 0;
  for (let y = y0; y <= y1; y++) {
    const row = y * width;
    for (let x = x0; x <= x1; x++) {
      sum += frame[row + x]!;
      count++;
    }
  }
  return count > 0 ? sum / count : 255;
}

function noopDecision(mode: TurntableLoopTrimMode, rawFrames: number, baselineStepMad = 0, tailMinRatio = 1): TurntableLoopTrimDecision {
  return {
    mode,
    applied: false,
    rawFrames,
    startFrame: 0,
    endFrame: rawFrames,
    keptFrames: rawFrames,
    headTrimFrames: 0,
    tailTrimFrames: 0,
    trimmedMs: 0,
    reason: "none",
    baselineStepMad: Number(baselineStepMad.toFixed(3)),
    tailMinRatio: Number(tailMinRatio.toFixed(3)),
  };
}

export function analyzeLoopTrimFrames(
  frames: Uint8Array[],
  width: number,
  height: number,
  fps: number,
  config: TurntableLoopTrimConfig = DEFAULT_TURNTABLE_LOOP_TRIM,
): TurntableLoopTrimDecision {
  const n = frames.length;
  if (config.mode === "off" || n < 24 || !Number.isFinite(fps) || fps <= 0 || width < 8 || height < 8) {
    return noopDecision(config.mode, n);
  }
  const minKeepFrames = Math.ceil(config.minDurationSec * fps);
  if (n <= minKeepFrames) {
    return noopDecision(config.mode, n);
  }
  const totalBudget = n - minKeepFrames;

  const stepMad = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) {
    stepMad[i] = foregroundMad(frames[i]!, frames[i - 1]!);
  }

  const midStart = Math.floor(n * 0.2);
  const midEnd = Math.max(midStart + 1, Math.floor(n * 0.75));
  const baseMed = median(stepMad.slice(midStart, midEnd));
  if (baseMed < STATIC_BASELINE_MAD) {
    return noopDecision(config.mode, n, baseMed, 1);
  }

  // 1) Head trim: eliminate first-frame pure-white background flash, contact-shadow fade-in, or severe ease-in.
  let startFrame = 0;
  if (config.mode === "auto" && config.maxHeadTrimFrames > 0) {
    const refIdx = Math.min(4, Math.floor(n / 6));
    const maxHead = Math.min(config.maxHeadTrimFrames, totalBudget, refIdx);
    const bgRef = bgCornerMean(frames[refIdx]!, width, height);
    const bgTail = bgCornerMean(frames[n - 1]!, width, height);
    const shRef = shadowBandMean(frames[refIdx]!, width, height);
    const shTail = shadowBandMean(frames[n - 1]!, width, height);
    const bgTailStable = Math.abs(bgTail - bgRef) <= BG_TAIL_STABLE_DIFF;
    const shTailStable = Math.abs(shTail - shRef) <= SHADOW_TAIL_STABLE_DIFF;

    // 1a) Background tone pop-in (e.g. f0=#FFFFFF while f1..f144=studio gray)
    if (bgTailStable) {
      let idx = 0;
      while (idx < maxHead && Math.abs(bgCornerMean(frames[idx]!, width, height) - bgRef) >= BG_FLASH_DIFF) {
        idx++;
      }
      if (idx > startFrame) startFrame = idx;
    }

    // 1b) Contact shadow fade-in (f0 shadowless, stabilizing by f3/f4)
    if (shTailStable) {
      let idx = 0;
      while (idx < maxHead && shadowBandMean(frames[idx]!, width, height) - shRef >= SHADOW_FADE_DIFF) {
        idx++;
      }
      if (idx > startFrame) startFrame = idx;
    }

    // 1c) Severe ease-in at start (strictly accelerating out of near-stall)
    {
      let idx = 0;
      while (
        idx < maxHead &&
        stepMad[idx + 1]! < HEAD_EASE_IN_RATIO * baseMed &&
        idx + 2 < n &&
        stepMad[idx + 1]! < stepMad[idx + 2]!
      ) {
        idx++;
      }
      if (idx > startFrame) startFrame = idx;
    }
  }

  // 2) Tail trim: remove deceleration/freeze tail and exact loop-seam duplication/overshoot.
  const maxTailByDuration = Math.max(0, totalBudget - startFrame);
  const maxTailByConfig = Math.round((config.maxTailTrimMs / 1000) * fps);
  const tailBudget = Math.max(0, Math.min(maxTailByDuration, maxTailByConfig));
  const tailFloor = n - tailBudget;

  // Compute smoothed motion ratio for tail stability against single-frame codec fluctuations.
  const smoothRatio = (i: number): number => {
    if (i <= 0) return 1;
    if (i === n - 1) return ((stepMad[i - 1]! + stepMad[i]!) / 2) / baseMed;
    return ((stepMad[i - 1]! + stepMad[i]! + stepMad[i + 1]!) / 3) / baseMed;
  };

  let tailMinRatio = 1;
  for (let i = Math.max(1, tailFloor); i < n; i++) {
    const r = stepMad[i]! / baseMed;
    if (r < tailMinRatio) tailMinRatio = r;
  }

  let stallEnd = n;
  if (tailBudget > 0) {
    const lastDirectRatio = stepMad[n - 1]! / baseMed;
    const lastSmoothRatio = smoothRatio(n - 1);
    if (lastDirectRatio <= TAIL_STALL_DIRECT_RATIO || lastSmoothRatio <= TAIL_STALL_SMOOTH_RATIO) {
      let cut = n - 1;
      while (cut > tailFloor) {
        const prev = cut - 1;
        const prevDirect = stepMad[prev]! / baseMed;
        const prevSmooth = smoothRatio(prev);
        if (prevDirect <= TAIL_STALL_DIRECT_RATIO || prevSmooth <= TAIL_STALL_SMOOTH_RATIO) {
          cut = prev;
        } else if (
          prev > tailFloor &&
          prevDirect <= TAIL_BLIP_RATIO &&
          stepMad[prev - 1]! / baseMed <= TAIL_STALL_SMOOTH_RATIO
        ) {
          // Single-frame encoder pulse inside an otherwise decelerating tail.
          cut = prev;
        } else {
          break;
        }
      }
      stallEnd = cut;
    }
  }

  // Loop-seam / overshoot detection relative to the actual kept startFrame.
  let seamEnd = n;
  if (tailBudget > 0) {
    const anchor = frames[startFrame]!;
    let minIdx = n - 1;
    let minDist = Infinity;
    for (let i = Math.max(startFrame + 1, tailFloor); i < n; i++) {
      const d = foregroundMad(frames[i]!, anchor);
      if (d < minDist) {
        minDist = d;
        minIdx = i;
      }
    }
    const lastDist = foregroundMad(frames[n - 1]!, anchor);
    const localOvershoot =
      minIdx < n - 1 &&
      lastDist > minDist * 1.015 &&
      minDist <= Math.max(baseMed * 2.5, 6);
    const exactEndDuplicate = minIdx === n - 1 && minDist <= baseMed * 0.85;
    if (localOvershoot) {
      seamEnd = Math.max(tailFloor, minIdx);
    } else if (exactEndDuplicate) {
      seamEnd = Math.max(tailFloor, n - 1);
    }
  }

  const endFrame = Math.max(startFrame + minKeepFrames, Math.min(stallEnd, seamEnd));
  const headTrimFrames = startFrame;
  const tailTrimFrames = n - endFrame;
  const keptFrames = endFrame - startFrame;
  const applied = headTrimFrames > 0 || tailTrimFrames > 0;
  const trimmedMs = Math.round(((headTrimFrames + tailTrimFrames) / fps) * 1000);

  let reason: TurntableLoopTrimReason = "none";
  if (headTrimFrames > 0 && tailTrimFrames > 0) {
    reason = "head_and_tail";
  } else if (headTrimFrames > 0) {
    reason = "head_flash";
  } else if (tailTrimFrames > 0) {
    reason = stallEnd <= seamEnd ? "tail_stall" : "loop_seam";
  }

  return {
    mode: config.mode,
    applied,
    rawFrames: n,
    startFrame,
    endFrame,
    keptFrames,
    headTrimFrames,
    tailTrimFrames,
    trimmedMs,
    reason,
    baselineStepMad: Number(baseMed.toFixed(3)),
    tailMinRatio: Number(tailMinRatio.toFixed(3)),
  };
}

export async function detectTurntableLoopTrim(
  videoFile: string,
  fps: number,
  rawDuration: number,
  config: TurntableLoopTrimConfig = DEFAULT_TURNTABLE_LOOP_TRIM,
): Promise<TurntableLoopTrimDecision> {
  if (config.mode === "off" || !Number.isFinite(fps) || fps <= 0 || rawDuration <= config.minDurationSec) {
    const estFrames = Math.max(0, Math.round(rawDuration * (Number.isFinite(fps) && fps > 0 ? fps : 24)));
    return noopDecision(config.mode, estFrames);
  }

  const rawGray = `${videoFile}.${randomUUID()}.loop.raw`;
  try {
    await command(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-y",
        "-threads",
        "2",
        "-filter_threads",
        "1",
        "-protocol_whitelist",
        "file,pipe",
        "-i",
        videoFile,
        "-map",
        "0:v:0",
        "-vf",
        `scale=${ANALYSIS_WIDTH}:${ANALYSIS_HEIGHT}:flags=area,format=gray`,
        "-fps_mode",
        "passthrough",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "gray",
        rawGray,
      ],
      60000,
    );

    const buf = await readFile(rawGray);
    const frameSize = ANALYSIS_WIDTH * ANALYSIS_HEIGHT;
    const count = Math.floor(buf.length / frameSize);
    const frames: Uint8Array[] = [];
    for (let i = 0; i < count; i++) {
      frames.push(buf.subarray(i * frameSize, (i + 1) * frameSize));
    }
    return analyzeLoopTrimFrames(frames, ANALYSIS_WIDTH, ANALYSIS_HEIGHT, fps, config);
  } finally {
    await rm(rawGray, { force: true });
  }
}
