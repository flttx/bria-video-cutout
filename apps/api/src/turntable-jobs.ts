import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AppError, object, publicError } from "./errors.js";
import { assertOwner, sendRangeFile } from "./http-media.js";
import {
  KLING_FLASH_MODEL,
  KlingHttpError,
  buildTurntablePrompt,
  type KlingGateway,
  type KlingRegion,
  type KlingTask,
} from "./kling.js";
import { command } from "./media.js";
import { validId } from "./model.js";
import type { Store } from "./store.js";
import type { TurntableAssetProvider } from "./turntable-assets.js";
import { TURNTABLE_CANVAS, composeTurntableView, solveGroupLayout } from "./turntable-compose.js";
import {
  RevisionConflictError,
  TURNTABLE_LIMITS,
  draftView,
  hashRequestPayload,
  readDefectiveMask,
  type MaskPixels,
  opStoreId,
  type TurntableDraftPipeline,
  type TurntableDraftRecord,
  type TurntableSegmentOpRecord,
  type TurntableViewRole,
} from "./turntable-drafts.js";
import type { PixelBox } from "./turntable-filter.js";
import {
  DEFAULT_TURNTABLE_LOOP_TRIM,
  detectTurntableLoopTrim,
  type TurntableLoopTrimConfig,
  type TurntableLoopTrimDecision,
} from "./turntable-loop-trim.js";
import type { TurntableMetrics } from "./turntable-metrics.js";

const MASK_QUALITY_VERSION = 2;

export interface TurntableJobSnapshotView {
  slotId: string;
  viewId: string;
  imageId: string;
  role: TurntableViewRole;
  selectedCandidateId: string;
  selectionVersion: number;
  sourceMeta: { width: number; height: number };
  pixelBox: PixelBox;
}

export interface TurntableJobRecord {
  id: string;
  owner: string;
  draftId: string;
  draftRevision: number;
  operationId: string;
  snapshotHash: string;
  snapshot: {
    views: TurntableJobSnapshotView[];
    prompt: string;
    settings: { resolution: "720p"; duration: 6; aspect_ratio: "9:16" };
  };
  state: "queued" | "composing" | "submitting" | "processing" | "downloading" | "exporting" | "completed" | "failed";
  region: KlingRegion;
  model: "kling-4.0-flash";
  externalTaskId: string;
  inputsComposed?: boolean;
  maskQualityVersion?: number;
  submissionAttempted?: boolean;
  requestId?: string;
  providerStatus?: KlingTask["status"];
  providerResultUrl?: string;
  providerRawReady?: boolean;
  providerUsage?: { outputDuration?: number; creditsUsed?: number };
  lastCheckedAt?: string;
  exportRoute?: "remux_strip_audio" | "transcode_h264" | "trim_loop_transcode_h264";
  loopTrim?: TurntableLoopTrimDecision;
  meta?: { width: number; height: number; duration: number; codec: string; hasAudio: boolean; bytes: number };
  canResume: boolean;
  error?: { code: string; message: string };
  createdAt: string;
  updatedAt: string;
}

export class UnresolvedViewsError extends AppError {
  constructor(
    readonly unresolvedViews: { viewId: string; reason: string }[],
    readonly latestDraft?: ReturnType<typeof draftView>,
    message = "存在尚未完成分割或待处理的视图，请先修正后再生成转台视频。",
  ) {
    super("UNRESOLVED_VIEWS", message, 422);
  }
}

function assignSlotIds(views: TurntableDraftRecord["views"], startViewId: string): { slotId: string; view: TurntableDraftRecord["views"][number] }[] {
  const startIndex = Math.max(0, views.findIndex(v => v.viewId === startViewId));
  const rotated = [...views.slice(startIndex), ...views.slice(0, startIndex)];
  const used = new Set<string>(["front"]);
  let extraCount = 1;
  return rotated.map((view, idx) => {
    if (idx === 0) return { slotId: "front", view };
    const preferred = view.role !== "front" && view.role !== "extra" ? view.role : undefined;
    if (preferred && !used.has(preferred)) {
      used.add(preferred);
      return { slotId: preferred, view };
    }
    const fallbacks = ["side1", "back", "side2"];
    const nextFallback = fallbacks.find(name => !used.has(name));
    if (nextFallback) {
      used.add(nextFallback);
      return { slotId: nextFallback, view };
    }
    while (used.has(`extra${extraCount}`)) extraCount++;
    const slotId = `extra${extraCount++}`;
    used.add(slotId);
    return { slotId, view };
  });
}

function stageOf(job: TurntableJobRecord): string {
  if (job.state === "processing") {
    return job.providerStatus === "submitted" ? "kling_submitted" : "kling_processing";
  }
  return job.state;
}

export function turntableJobView(job: TurntableJobRecord) {
  return {
    id: job.id,
    draftId: job.draftId,
    draftRevision: job.draftRevision,
    state: job.state,
    stage: stageOf(job),
    providerStatus: job.providerStatus ?? null,
    lastCheckedAt: job.lastCheckedAt ?? null,
    canResume: job.canResume,
    error: job.error ?? null,
    outputSpec: {
      width: TURNTABLE_CANVAS.width,
      height: TURNTABLE_CANVAS.height,
      duration: 6,
      fps: null,
      audio: false,
      codec: "h264",
    },
    meta: job.meta ?? null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    videoUrl: job.state === "completed" ? `/api/turntable-jobs/${job.id}/file` : null,
  };
}

interface ProbeVideoStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  sample_aspect_ratio?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  color_transfer?: string;
  duration?: string;
  side_data_list?: { rotation?: number }[];
}

interface ProbeOutput {
  streams?: ProbeVideoStream[];
  format?: { format_name?: string; duration?: string };
}

function parseRatio(value: string | undefined): number {
  if (!value) return 1;
  const [a, b] = value.split(":").map(Number);
  return a && b && Number.isFinite(a / b) ? a / b : 1;
}

function parseFrameRate(value: string | undefined): number {
  if (!value) return 0;
  const [a, b] = value.split("/").map(Number);
  if (!Number.isFinite(a) || a! <= 0) return 0;
  if (b === undefined) return a!;
  return Number.isFinite(b) && b > 0 ? a! / b : 0;
}

async function probeMedia(file: string): Promise<ProbeOutput> {
  const raw = await command("ffprobe", ["-v", "error", "-protocol_whitelist", "file,pipe", "-show_streams", "-show_format", "-of", "json", file], 30000);
  try {
    return JSON.parse(raw) as ProbeOutput;
  } catch {
    throw new AppError("TURNTABLE_VIDEO_INVALID", "无法解析转台视频元数据。", 422);
  }
}

const ffmpegExport = (args: string[]) =>
  command("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-threads", "2", "-filter_threads", "1", "-filter_complex_threads", "1", ...args], 300000);

export class TurntableJobPipeline {
  private queue: Promise<void> = Promise.resolve();
  private mutation: Promise<void> = Promise.resolve();
  private readonly active = new Set<string>();

  constructor(
    readonly store: Store,
    private readonly drafts: TurntableDraftPipeline,
    private readonly kling: KlingGateway | undefined,
    private readonly flashEnabled: boolean,
    private readonly assets: TurntableAssetProvider,
    private readonly metrics: TurntableMetrics,
    private readonly pollMs = 5000,
    private readonly timeoutMs = 1_800_000,
    private readonly loopTrim: TurntableLoopTrimConfig = DEFAULT_TURNTABLE_LOOP_TRIM,
  ) {}

  get available(): boolean {
    return this.flashEnabled && !!this.kling?.submitOmniFlash;
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.mutation;
    let release!: () => void;
    this.mutation = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private enqueue(jobId: string): void {
    if (this.active.has(jobId)) return;
    this.active.add(jobId);
    this.queue = this.queue
      .then(() => this.run(jobId))
      .catch(() => console.error("TURNTABLE_JOB_STORAGE_FAILURE"))
      .finally(() => this.active.delete(jobId));
  }

  async idle(): Promise<void> {
    await this.queue;
  }

  async initialize(): Promise<void> {
    const jobs = await this.store.list<TurntableJobRecord>("turntable-jobs");
    for (const job of jobs) {
      if (job.state !== "completed" && job.state !== "failed") {
        this.enqueue(job.id);
      }
    }
  }

  async list(principal: string): Promise<TurntableJobRecord[]> {
    const jobs = await this.store.list<TurntableJobRecord>("turntable-jobs");
    return jobs
      .filter(j => !j.owner || j.owner === principal)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 20);
  }

  async get(principal: string, jobId: string): Promise<TurntableJobRecord> {
    const job = await this.store.get<TurntableJobRecord>("turntable-jobs", validId(jobId));
    assertOwner(job.owner, principal);
    return job;
  }

  private async indexJob(job: TurntableJobRecord, opId: string, requestHash: string): Promise<void> {
    const op: TurntableSegmentOpRecord = {
      id: opId,
      owner: job.owner,
      operationId: job.operationId,
      kind: "job",
      requestHash,
      draftId: job.draftId,
      jobId: job.id,
      state: "queued",
      createdAt: job.createdAt,
      updatedAt: job.createdAt,
    };
    await this.store.save("turntable-ops", op);
  }

  private async verifyFrozenMasks(owner: string, draftId: string, masksDir: string, views: TurntableJobSnapshotView[]): Promise<void> {
    const defective: (TurntableJobSnapshotView & { mask: MaskPixels })[] = [];
    for (const view of views) {
      const file = join(masksDir, `${view.slotId}.png`);
      const mask = await readDefectiveMask(file, view.sourceMeta);
      if (mask) defective.push({ ...view, mask });
    }
    if (defective.length) {
      await this.repairBeforeSubmission(owner, draftId, defective, defective.map(v => ({ viewId: v.viewId, reason: "MASK_DEFECTIVE" })));
    }
  }

  private async repairBeforeSubmission(
    owner: string, draftId: string,
    selections: { viewId: string; selectedCandidateId: string; selectionVersion: number; mask?: MaskPixels }[],
    unresolved: { viewId: string; reason: string }[],
  ): Promise<never> {
    const reviewed = await this.drafts.repairDefectiveMasks(owner, draftId, selections).catch(error => {
      if (error instanceof AppError && error.code === "NOT_FOUND") return undefined;
      throw error;
    });
    const fixed = new Set(reviewed?.repairedViewIds);
    throw new UnresolvedViewsError(
      unresolved.map(v => fixed.has(v.viewId) ? { viewId: v.viewId, reason: "MASK_REPAIRED_REVIEW" } : v),
      reviewed ? draftView(reviewed.draft) : undefined,
      fixed.size
        ? `已本地修复 ${fixed.size} 个视角并更新草稿预览。请核对选区后再次生成；本次未提交可灵。`
        : "选中蒙版未通过质检。请回到草稿切换候选或重新分割后再生成；本次未提交可灵。",
    );
  }

  async create(principal: string, body: unknown): Promise<{ job: TurntableJobRecord; reused: boolean }> {
    if (!this.available) {
      throw new AppError("TURNTABLE_FLASH_UNAVAILABLE", "服务端尚未启用可灵 4.0 Flash 转台视频能力。", 503);
    }
    const input = object(body);
    const draftId = validId(input.draftId);
    if (!Number.isInteger(input.revision) || (input.revision as number) < 1) {
      throw new AppError("INVALID_REVISION", "revision 须为正整数。");
    }
    const revision = input.revision as number;
    const operationId = validId(input.operationId);

    const requestHash = hashRequestPayload({ kind: "job", draftId, revision });
    const opId = opStoreId(principal, operationId);

    return this.exclusive(async () => {
      const existingOp = await this.store.get<TurntableSegmentOpRecord>("turntable-ops", opId).catch(error => {
        if (error instanceof AppError && error.code === "NOT_FOUND") return undefined;
        throw error;
      });
      if (existingOp) {
        if (existingOp.kind !== "job" || existingOp.requestHash !== requestHash || !existingOp.jobId) {
          throw new AppError("OPERATION_CONFLICT", "同一 operationId 已用于其他参数或操作。", 409);
        }
        const existingJob = await this.get(principal, existingOp.jobId);
        return { job: existingJob, reused: true };
      }

      // A crash can publish the checked job before its operation index is saved.
      // Its stable ID lets a retry find that exact job even if the draft has since changed.
      const jobId = opId;
      const published = await this.get(principal, jobId).catch(error => {
        if (error instanceof AppError && error.code === "NOT_FOUND") return undefined;
        throw error;
      });
      if (published) {
        if (published.operationId !== operationId || published.draftId !== draftId || published.draftRevision !== revision) {
          throw new AppError("OPERATION_CONFLICT", "同一 operationId 已用于其他参数或操作。", 409);
        }
        await this.indexJob(published, opId, requestHash);
        if (published.state !== "completed" && published.state !== "failed") this.enqueue(jobId);
        return { job: published, reused: true };
      }

      const draft = await this.drafts.get(principal, draftId);
      if (draft.revision !== revision) {
        throw new RevisionConflictError(
          "REVISION_CONFLICT",
          "草稿已发生变化，请加载最新版本确认后再提交生成。",
          draftView(draft),
        );
      }

      if (draft.views.length < TURNTABLE_LIMITS.minViewsForGeneration) {
        throw new AppError("TURNTABLE_MIN_VIEWS_REQUIRED", "生成转台视频至少需要 1 张视角图片，请先上传图片。", 422);
      }

      if (draft.views.some(v => v.segmentState === "queued" || v.segmentState === "processing")) {
        throw new AppError("SEGMENTATION_IN_PROGRESS", "仍有视图正在分割中，请等待完成后再提交生成。", 409);
      }

      const unresolved: { viewId: string; reason: string }[] = [];
      for (const v of draft.views) {
        if (v.needsAttention) {
          unresolved.push({ viewId: v.viewId, reason: v.attentionReason ?? "NEEDS_ATTENTION" });
        } else if (v.segmentState !== "ready" || !v.selectedCandidateId) {
          unresolved.push({ viewId: v.viewId, reason: "NOT_SEGMENTED" });
        }
      }
      if (unresolved.length) {
        const defective = draft.views.filter(v => v.attentionReason === "MASK_DEFECTIVE" && v.selectedCandidateId)
          .map(v => ({ viewId: v.viewId, selectedCandidateId: v.selectedCandidateId!, selectionVersion: v.selectionVersion }));
        if (defective.length) await this.repairBeforeSubmission(principal, draft.id, defective, unresolved);
        throw new UnresolvedViewsError(unresolved, draftView(draft));
      }

      const sourceMasks = new Map<string, string>();
      const snapshotViews = assignSlotIds(draft.views, draft.startViewId).map(({ slotId, view }) => {
        const cand = view.candidates.find(c => c.candidateId === view.selectedCandidateId);
        if (!cand) {
          throw new UnresolvedViewsError([{ viewId: view.viewId, reason: "MISSING_CANDIDATE_MASK" }]);
        }
        sourceMasks.set(slotId, this.store.path("turntable-drafts", draft.id, cand.maskFile));
        return {
          slotId,
          viewId: view.viewId,
          imageId: view.imageId,
          role: view.role,
          selectedCandidateId: cand.candidateId,
          selectionVersion: view.selectionVersion,
          sourceMeta: view.meta,
          pixelBox: cand.pixelBox,
        };
      });

      const referSlotIds = snapshotViews.slice(1).map(v => v.slotId);
      const prompt = buildTurntablePrompt(referSlotIds);
      const settings = { resolution: "720p" as const, duration: 6 as const, aspect_ratio: "9:16" as const };
      const snapshotHash = hashRequestPayload({
        views: snapshotViews.map(v => ({
          slotId: v.slotId,
          imageId: v.imageId,
          selectedCandidateId: v.selectedCandidateId,
          selectionVersion: v.selectionVersion,
        })),
        settings,
      });

      const now = new Date().toISOString();
      const job: TurntableJobRecord = {
        id: jobId,
        owner: principal,
        draftId: draft.id,
        draftRevision: draft.revision,
        operationId,
        snapshotHash,
        snapshot: { views: snapshotViews, prompt, settings },
        state: "queued",
        maskQualityVersion: MASK_QUALITY_VERSION,
        region: this.kling!.region,
        model: KLING_FLASH_MODEL,
        externalTaskId: `tt-${jobId}`,
        canResume: false,
        createdAt: now,
        updatedAt: now,
      };
      // Publish the complete, checked snapshot atomically so history and recovery never see a partial job.
      const jobDir = this.store.path("turntable-jobs", jobId, "");
      const stagingDir = `${jobDir}.${randomUUID()}.staging`;
      const masksDir = join(stagingDir, "masks");
      try {
        await mkdir(masksDir, { recursive: true });
        for (const [slotId, file] of sourceMasks) {
          await copyFile(file, join(masksDir, slotId + ".png"));
        }
        await this.verifyFrozenMasks(principal, draft.id, masksDir, snapshotViews);
        await writeFile(join(stagingDir, "record.json"), JSON.stringify(job), { mode: 0o600 });
        await rename(stagingDir, jobDir);
      } finally {
        await rm(stagingDir, { recursive: true, force: true });
      }

      await this.indexJob(job, opId, requestHash);

      this.enqueue(job.id);
      return { job, reused: false };
    });
  }

  async resume(principal: string, jobId: string): Promise<TurntableJobRecord> {
    const id = validId(jobId);
    return this.exclusive(async () => {
      const job = await this.get(principal, id);
      if (this.active.has(id)) return job;
      if (job.state !== "failed" || !job.canResume) {
        throw new AppError("TURNTABLE_CANNOT_RESUME", "当前任务不支持恢复，请核对原任务结果或新建生成任务。", 409);
      }
      if (!this.available && !job.providerRawReady) {
        throw new AppError("TURNTABLE_FLASH_UNAVAILABLE", "请恢复服务端可灵 4.0 Flash 配置后再续作。", 503);
      }
      if (this.kling && job.region !== this.kling.region && !job.providerRawReady) {
        throw new AppError("KLING_REGION_CHANGED", "请恢复此任务原有的可灵区域配置后再续作。", 409);
      }
      job.state = "queued";
      job.canResume = false;
      delete job.error;
      job.updatedAt = new Date().toISOString();
      await this.store.save("turntable-jobs", job);
      this.enqueue(job.id);
      return job;
    });
  }

  private async save(job: TurntableJobRecord): Promise<void> {
    job.updatedAt = new Date().toISOString();
    await this.store.save("turntable-jobs", job);
  }

  private async exportAndVerify(job: TurntableJobRecord, rawFile: string): Promise<{
    exportRoute: "remux_strip_audio" | "transcode_h264" | "trim_loop_transcode_h264";
    loopTrim: TurntableLoopTrimDecision;
    meta: { width: number; height: number; duration: number; codec: string; hasAudio: boolean; bytes: number };
  }> {
    const probe = await probeMedia(rawFile);
    const streams = probe.streams ?? [];
    const video = streams.find(s => s.codec_type === "video");
    const rawDuration = Number(video?.duration ?? probe.format?.duration);
    if (!video?.width || !video.height || !Number.isFinite(rawDuration) || rawDuration <= 0) {
      throw new AppError("TURNTABLE_VIDEO_INVALID", "可灵返回的视频无法解析有效视频流。", 422);
    }

    const rotation = video.side_data_list?.find(x => x.rotation !== undefined)?.rotation ?? 0;
    const sar = parseRatio(video.sample_aspect_ratio);
    let dispW = Math.round(video.width * sar);
    let dispH = video.height;
    if (Math.abs(rotation) % 180 === 90) [dispW, dispH] = [dispH, dispW];
    const aspect = dispW / dispH;
    if (Math.abs(aspect - 9 / 16) > 0.05) {
      throw new AppError("TURNTABLE_VIDEO_ASPECT_INVALID", "可灵返回视频宽高比严重偏离 9:16，已拒绝交付。", 422);
    }

    const fps = parseFrameRate(video.avg_frame_rate) || parseFrameRate(video.r_frame_rate) || 24;
    const loopTrim = await detectTurntableLoopTrim(rawFile, fps, rawDuration, this.loopTrim);

    const transfer = (video.color_transfer ?? "").toLowerCase();
    const isHdr = transfer === "smpte2084" || transfer === "arib-std-b67";
    const compliant =
      video.codec_name === "h264" &&
      video.pix_fmt === "yuv420p" &&
      !isHdr &&
      rotation === 0 &&
      dispW === TURNTABLE_CANVAS.width &&
      dispH === TURNTABLE_CANVAS.height &&
      Math.abs(rawDuration - 6) <= 0.5;

    const exportRoute: "remux_strip_audio" | "transcode_h264" | "trim_loop_transcode_h264" = loopTrim.applied
      ? "trim_loop_transcode_h264"
      : compliant
        ? "remux_strip_audio"
        : "transcode_h264";
    const partFile = this.store.path("turntable-jobs", job.id, `result.${randomUUID()}.part.mp4`);
    const finalFile = this.store.path("turntable-jobs", job.id, "result.mp4");

    try {
      if (exportRoute === "remux_strip_audio") {
        await ffmpegExport([
          "-protocol_whitelist", "file,pipe",
          "-i", rawFile,
          "-map", "0:v:0",
          "-an",
          "-c:v", "copy",
          "-movflags", "+faststart",
          partFile,
        ]);
      } else {
        const trimPrefix = loopTrim.applied
          ? `trim=start_frame=${loopTrim.startFrame}:end_frame=${loopTrim.endFrame},setpts=PTS-STARTPTS,`
          : "";
        const vf = `${trimPrefix}scale=${TURNTABLE_CANVAS.width}:${TURNTABLE_CANVAS.height}:force_original_aspect_ratio=decrease,pad=${TURNTABLE_CANVAS.width}:${TURNTABLE_CANVAS.height}:(ow-iw)/2:(oh-ih)/2:color=white,setsar=1,scale=in_range=auto:out_range=tv,format=yuv420p`;
        await ffmpegExport([
          "-protocol_whitelist", "file,pipe",
          "-i", rawFile,
          "-map", "0:v:0",
          "-an",
          "-vf", vf,
          "-c:v", "libx264",
          "-preset", "fast",
          "-crf", "18",
          "-pix_fmt", "yuv420p",
          "-color_range", "tv",
          "-colorspace", "bt709",
          "-color_trc", "bt709",
          "-color_primaries", "bt709",
          "-movflags", "+faststart",
          partFile,
        ]);
      }

      const verified = await probeMedia(partFile);
      const outStreams = verified.streams ?? [];
      const outVideo = outStreams.find(s => s.codec_type === "video");
      const outDuration = Number(outVideo?.duration ?? verified.format?.duration);
      const outRotation = outVideo?.side_data_list?.find(x => x.rotation !== undefined)?.rotation ?? 0;
      const outTransfer = (outVideo?.color_transfer ?? "").toLowerCase();
      const outHdr = outTransfer === "smpte2084" || outTransfer === "arib-std-b67";

      if (
        !/mp4|mov/.test(verified.format?.format_name ?? "") ||
        outStreams.length !== 1 ||
        outVideo?.codec_type !== "video" ||
        outVideo.codec_name !== "h264" ||
        outVideo.pix_fmt !== "yuv420p" ||
        outHdr ||
        outRotation !== 0 ||
        outVideo.width !== TURNTABLE_CANVAS.width ||
        outVideo.height !== TURNTABLE_CANVAS.height ||
        !Number.isFinite(outDuration) ||
        Math.abs(outDuration - 6) > 0.5
      ) {
        throw new AppError("TURNTABLE_VIDEO_INVALID", "导出视频未通过 720×1280 无音轨 H.264 SDR 规格验收。", 422);
      }

      // Full-frame decode check for corrupted frames before atomic delivery.
      await command("ffmpeg", ["-v", "error", "-nostdin", "-xerror", "-protocol_whitelist", "file,pipe", "-i", partFile, "-map", "0:v:0", "-f", "null", "-"], 120000);

      const bytes = (await stat(partFile)).size;
      await rename(partFile, finalFile);
      return {
        exportRoute,
        loopTrim,
        meta: {
          width: outVideo.width,
          height: outVideo.height,
          duration: Number(outDuration.toFixed(3)),
          codec: "h264",
          hasAudio: false,
          bytes,
        },
      };
    } finally {
      await rm(partFile, { force: true });
    }
  }

  private async run(jobId: string): Promise<void> {
    const started = Date.now();
    const job = await this.store.get<TurntableJobRecord>("turntable-jobs", jobId);
    if (job.state === "completed" || job.state === "failed") return;

    try {
      const rawFile = this.store.path("turntable-jobs", job.id, "provider-raw.mp4");

      if (!job.providerRawReady) {
        const kling = this.kling;
        if (!kling?.submitOmniFlash || !this.flashEnabled || kling.region !== job.region) {
          throw new AppError("TURNTABLE_FLASH_UNAVAILABLE", "请恢复此任务原有的可灵 4.0 Flash 服务及区域配置。", 503);
        }

        const needsSubmission = !job.submissionAttempted && !job.requestId && !job.providerResultUrl;
        if (needsSubmission && job.maskQualityVersion !== MASK_QUALITY_VERSION) {
          await this.verifyFrozenMasks(job.owner, job.draftId, this.store.path("turntable-jobs", job.id, "masks"), job.snapshot.views);
          job.maskQualityVersion = MASK_QUALITY_VERSION;
        }
        if (needsSubmission && !job.inputsComposed) {
          job.state = "composing";
          await this.save(job);
          const layout = solveGroupLayout(job.snapshot.views.map(v => ({ viewId: v.slotId, pixelBox: v.pixelBox })));
          for (const view of job.snapshot.views) {
            const sourceFile = this.store.path("images", view.imageId, "source.png");
            const maskFile = this.store.path("turntable-jobs", job.id, `masks/${view.slotId}.png`);
            const inputFile = this.store.path("turntable-jobs", job.id, `inputs/${view.slotId}.png`);
            await composeTurntableView({
              sourceFile,
              maskFile,
              placement: layout.get(view.slotId)!,
              outputFull: inputFile,
            });
          }
          job.inputsComposed = true;
          await this.save(job);
        }

        if (needsSubmission) {
          const assetViews = await Promise.all(
            job.snapshot.views.map(async v => ({
              slotId: v.slotId,
              assetUrl: await this.assets.assetForKlingFlash({
                owner: job.owner,
                jobId: job.id,
                slotId: v.slotId,
                localPath: this.store.path("turntable-jobs", job.id, `inputs/${v.slotId}.png`),
              }),
            })),
          );

          // Persist submission intent BEFORE networking so lost responses reconcile via externalTaskId only.
          job.state = "submitting";
          job.submissionAttempted = true;
          await this.save(job);

          job.requestId = await kling.submitOmniFlash({
            views: assetViews,
            prompt: job.snapshot.prompt,
            externalId: job.externalTaskId,
            resolution: job.snapshot.settings.resolution,
            duration: job.snapshot.settings.duration,
            aspectRatio: job.snapshot.settings.aspect_ratio,
          });
          await this.save(job);
        }

        if (!job.providerResultUrl) {
          job.state = "processing";
          await this.save(job);
          const until = Date.now() + this.timeoutMs;
          for (;;) {
            if (Date.now() > until) {
              throw new AppError("KLING_TIMEOUT", "可灵转台视频等待超时，可恢复继续查询原任务。", 504);
            }
            const res = await kling.query(job.requestId ?? job.externalTaskId, !job.requestId);
            if (!res) {
              throw new AppError("KLING_SUBMISSION_UNCERTAIN", "尚未查到原可灵任务，可稍后恢复查询；不会再次提交或计费。", 409);
            }
            job.requestId ??= res.id;
            job.providerStatus = res.status;
            if (res.usage) job.providerUsage = res.usage;
            job.lastCheckedAt = new Date().toISOString();
            await this.save(job);

            if (res.status === "failed") {
              throw new AppError("KLING_TASK_FAILED", "可灵转台视频生成失败，请核对素材后新建任务。", 422);
            }
            if (res.status === "succeeded") {
              if (!res.url) {
                throw new AppError("KLING_RESULT_MISSING", "可灵结果缺少视频地址，可恢复查询。", 502);
              }
              job.providerResultUrl = res.url;
              await this.save(job);
              break;
            }
            await delay(this.pollMs);
          }
        }

        job.state = "downloading";
        await this.save(job);
        try {
          await kling.download(job.providerResultUrl!, rawFile, 250 * 1024 * 1024);
        } catch (error) {
          // If download URL expired and we have requestId, refresh URL once without re-submitting.
          if (job.requestId) {
            const refreshed = await kling.query(job.requestId, false).catch(() => undefined);
            if (refreshed?.status === "succeeded" && refreshed.url && refreshed.url !== job.providerResultUrl) {
              job.providerResultUrl = refreshed.url;
              await this.save(job);
              await kling.download(job.providerResultUrl, rawFile, 250 * 1024 * 1024);
            } else {
              throw error;
            }
          } else {
            throw error;
          }
        }
        job.providerRawReady = true;
        await this.save(job);
      }

      job.state = "exporting";
      await this.save(job);
      const exported = await this.exportAndVerify(job, rawFile);
      job.exportRoute = exported.exportRoute;
      job.loopTrim = exported.loopTrim;
      job.meta = exported.meta;
      job.state = "completed";
      job.canResume = false;
      delete job.error;
      await this.save(job);

      await this.metrics.recordKlingFlash({
        owner: job.owner,
        endpoint: "/omni-video/kling-4.0-flash",
        operationId: job.operationId,
        jobId: job.id,
        draftId: job.draftId,
        providerRequestId: job.requestId,
        externalTaskId: job.externalTaskId,
        status: "succeeded",
        elapsedMs: Date.now() - started,
        outputDuration: job.providerUsage?.outputDuration ?? exported.meta.duration,
        creditsUsed: job.providerUsage?.creditsUsed ?? 3.6,
        exportRoute: exported.exportRoute,
        trimmedFrames: exported.loopTrim.headTrimFrames + exported.loopTrim.tailTrimFrames,
        trimmedMs: exported.loopTrim.trimmedMs,
        trimReason: exported.loopTrim.reason,
      });
    } catch (error) {
      const rejected429 =
        job.state === "submitting" &&
        !job.requestId &&
        error instanceof KlingHttpError &&
        error.httpStatus === 429;
      if (rejected429) {
        job.submissionAttempted = false;
      }
      job.state = "failed";
      job.error = rejected429
        ? { code: "KLING_HTTP_429", message: "可灵拒绝创建任务（HTTP 429），请检查额度或限流；恢复时会重新提交，可能产生费用。" }
        : publicError(error);
      job.canResume = !["UNRESOLVED_VIEWS", "KLING_TASK_FAILED", "TURNTABLE_VIDEO_ASPECT_INVALID", "TURNTABLE_VIDEO_INVALID", "KLING_IMAGE_SIZE"].includes(
        job.error.code,
      );
      await this.save(job);

      if (error instanceof UnresolvedViewsError) return;
      await this.metrics.recordKlingFlash({
        owner: job.owner,
        endpoint: "/omni-video/kling-4.0-flash",
        operationId: job.operationId,
        jobId: job.id,
        draftId: job.draftId,
        providerRequestId: job.requestId,
        externalTaskId: job.externalTaskId,
        status: "failed",
        elapsedMs: Date.now() - started,
        notes: job.error.code,
      });
    }
  }
}

export function registerTurntableJobRoutes(app: FastifyInstance, engine: TurntableJobPipeline): void {
  app.post("/api/turntable-jobs", async (request, reply) => {
    try {
      const { job, reused } = await engine.create(request.principal, request.body);
      return reply.code(reused ? 200 : 202).send(turntableJobView(job));
    } catch (error) {
      if (error instanceof RevisionConflictError) {
        return reply.code(409).send({ code: error.code, message: error.message, latestDraft: error.latestDraft });
      }
      if (error instanceof UnresolvedViewsError) {
        return reply.code(422).send({ code: error.code, message: error.message, unresolvedViews: error.unresolvedViews, latestDraft: error.latestDraft });
      }
      throw error;
    }
  });

  app.get("/api/turntable-jobs", async request => {
    const jobs = await engine.list(request.principal);
    return jobs.map(turntableJobView);
  });

  app.get<{ Params: { id: string } }>("/api/turntable-jobs/:id", async request => {
    const job = await engine.get(request.principal, request.params.id);
    return turntableJobView(job);
  });

  app.post<{ Params: { id: string } }>("/api/turntable-jobs/:id/resume", async (request, reply) => {
    const job = await engine.resume(request.principal, request.params.id);
    return reply.code(202).send(turntableJobView(job));
  });

  app.get<{ Params: { id: string }; Querystring: { download?: string } }>("/api/turntable-jobs/:id/file", async (request, reply) => {
    const job = await engine.get(request.principal, request.params.id);
    if (job.state !== "completed") {
      throw new AppError("TURNTABLE_VIDEO_NOT_READY", "转台视频尚未生成完成。", 409);
    }
    const file = engine.store.path("turntable-jobs", job.id, "result.mp4");
    return sendRangeFile(
      request,
      reply,
      file,
      "video/mp4",
      `${request.query.download === "1" ? "attachment" : "inline"}; filename="turntable-${job.id.slice(0, 8)}.mp4"`,
    );
  });
}
