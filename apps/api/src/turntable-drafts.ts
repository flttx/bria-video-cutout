import type { FastifyInstance } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { AppError, object, publicError } from "./errors.js";
import { FalHttpError, mapNormalizedBox, mapNormalizedPoint, type FalConfig, type FalEndpoint } from "./fal.js";
import { assertOwner } from "./http-media.js";
import type { ImageRecord } from "./images.js";
import { validId } from "./model.js";
import type { Store } from "./store.js";
import type { TurntableAssetProvider } from "./turntable-assets.js";
import {
  TURNTABLE_COMPOSE_ALGO_VERSION,
  composeTurntableView,
  computeHsvHistogramFromMask,
  histogramSimilarity,
  isPatchDistinctFromBoxBackground,
  normalizeMaskToPng,
  readDownsampledRgb,
  readNativeRgb,
  readMaskGrayBuffer,
  solveGroupLayout,
  writeGrayMaskPng,
} from "./turntable-compose.js";
import {
  analyzeBinaryMask,
  DEFAULT_FILTER_CONFIG,
  filterCandidates,
  findAdjacentMergeCandidates,
  inspectMaskQuality,
  isBackgroundMask,
  maskIntersectionCount,
  measureOutsideBoxRatio,
  planBoxRepairPrompts,
  tryBuildBridgeUnionMask,
  type BinaryMaskInput,
  type MaskQualityMetrics,
  type NormalizedBox,
  type NormalizedPoint,
  type PixelBox,
  type TurntableAttentionReason,
  type TurntableCandidateKind,
} from "./turntable-filter.js";
import type { TurntableMetrics } from "./turntable-metrics.js";
import { repairTurntableMask } from "./turntable-mask-repair.js";
import { NATIVE_CONTOUR_VERSION, refineNativeContour } from "./turntable-native-contour.js";
import { repairFromDraftReference } from "./turntable-reference-repair.js";

export type TurntableViewRole = "front" | "side1" | "back" | "side2" | "extra";
export type TurntableSegmentMode = "point" | "box" | "auto";

export const TURNTABLE_LIMITS = {
  maxViews: 8,
  minViewsForGeneration: 1,
  recommendedViews: 4,
  maxPointsPerRequest: 64,
} as const;

const VALID_ROLES = new Set<TurntableViewRole>(["front", "side1", "back", "side2", "extra"]);
const DEFAULT_ROLES: TurntableViewRole[] = ["front", "side1", "back", "side2"];

export interface TurntableCandidateRecord {
  candidateId: string;
  source: "point_box" | "auto";
  maskFile: string;
  pixelBox: PixelBox;
  areaPixels: number;
  areaRatio: number;
  kind: TurntableCandidateKind;
  parentCandidateId?: string;
  variantOf?: string;
  subCandidateIds: string[];
  appearanceScore?: number;
  maskDefective?: boolean;
  locallyRepaired?: boolean;
  nativeContourVersion?: number;
  repairedFrom?: string;
  createdAt: string;
}

export type MaskPixels = Awaited<ReturnType<typeof readMaskGrayBuffer>>;
export async function readDefectiveMask(file: string, meta: { width: number; height: number }): Promise<MaskPixels | null> {
  const { width, height } = meta;
  const mask = await readMaskGrayBuffer(file, width, height);
  if (!mask.pixelBox) return mask;
  const bits = mask.data.map(v => Number(v >= DEFAULT_FILTER_CONFIG.maskThreshold));
  return inspectMaskQuality(bits, width, height, mask.pixelBox, mask.areaPixels).defective ? mask : null;
}

type RepairSource = Awaited<ReturnType<typeof readDownsampledRgb>>;

function hasForegroundNear(data: Uint8Array, width: number, height: number, x: number, y: number, radius: number): boolean {
  for (let row = Math.max(0, y - radius); row <= Math.min(height - 1, y + radius); row++) {
    const halfWidth = Math.floor(Math.sqrt(radius * radius - (row - y) ** 2));
    for (let col = Math.max(0, x - halfWidth); col <= Math.min(width - 1, x + halfWidth); col++) {
      if (data[row * width + col]! >= DEFAULT_FILTER_CONFIG.maskThreshold) return true;
    }
  }
  return false;
}

export async function repairMaskPixels(
  store: Store, draft: TurntableDraftRecord, view: TurntableViewRecord, mask: MaskPixels,
  loadSource: () => Promise<RepairSource>, allowReference: boolean, knownDefective = false,
  options: { loadNative?: () => Promise<Uint8Array>; upgradeContour?: boolean } = {},
) {
  if (!mask.pixelBox) return null;
  const { width, height } = view.meta;
  const bits = mask.data.map(v => Number(v >= DEFAULT_FILTER_CONFIG.maskThreshold));
  const quality = inspectMaskQuality(bits, width, height, mask.pixelBox, mask.areaPixels);
  if (!quality.defective && !knownDefective && !options.upgradeContour) return null;
  let native: Promise<Uint8Array> | undefined;
  const refine = async (data: Uint8Array | null, prior?: Uint8Array) => {
    if (!data) return null;
    native ??= options.loadNative?.() ?? readNativeRgb(store.path("images", view.imageId, "source.png"), width, height);
    return refineNativeContour(data, await native, width, height, prior);
  };
  const validate = (data: Uint8Array | null) => {
    if (!data || data.length !== mask.data.length) return null;
    // Allow contour movement of roughly one analysis pixel, capped in original-image coordinates.
    const radius = Math.min(6, Math.max(2, Math.ceil(Math.max(width, height) / 512)));
    for (const point of view.selectionPrompts?.prompts ?? []) {
      const { x, y } = mapNormalizedPoint(point, width, height);
      const i = y * width + x;
      const retained = data[i]! >= DEFAULT_FILTER_CONFIG.maskThreshold;
      if (point.label === 0 && retained) return null;
      if (point.label === 1 && bits[i] && !retained && !hasForegroundNear(data, width, height, x, y, radius)) return null;
    }
    const stats = analyzeBinaryMask(data, width, height);
    if (!stats.pixelBox || inspectMaskQuality(stats.bits, width, height, stats.pixelBox, stats.areaPixels).defective) return null;
    if (isBackgroundMask({ areaRatio: stats.areaRatio, edgeCoverage: stats.edgeCoverage, pixelBox: stats.pixelBox }, width, height)) return null;
    const box = view.selectionPrompts?.box;
    if (box && measureOutsideBoxRatio(stats.bits, width, height, box) > 0.20) return null;
    return { data, pixelBox: stats.pixelBox, areaPixels: stats.areaPixels, areaRatio: stats.areaRatio };
  };
  if (options.upgradeContour && !quality.defective && !knownDefective) return validate(await refine(mask.data));
  const source = await loadSource();
  const reasons = quality.defectReasons;
  const fragmented = reasons.includes("LOW_FILL") || (reasons.includes("HIGH_ROUGHNESS") && reasons.includes("DISCONNECTED_COMPONENTS"));
  const fromReference = async () => validate(await refine(await repairFromDraftReference(store, draft, view, mask.data, source), mask.data));
  // A previous RGB check may have rejected a single large missing part that binary geometry cannot judge.
  if (!quality.defective || fragmented) return allowReference ? fromReference() : null;
  const local = validate(await refine(repairTurntableMask(mask.data, width, height, source), mask.data));
  if (local || !allowReference) return local;
  return fromReference();
}

export interface TurntableViewRecord {
  viewId: string;
  imageId: string;
  role: TurntableViewRole;
  meta: { width: number; height: number };
  viewRevision: number;
  selectionVersion: number;
  segmentState: "idle" | "queued" | "processing" | "ready" | "failed";
  activeOperationId?: string;
  selectedCandidateId?: string;
  selectionPrompts?: { mode: TurntableSegmentMode; prompts?: NormalizedPoint[]; box?: NormalizedBox };
  needsAttention: boolean;
  attentionReason?: TurntableAttentionReason;
  lastError?: { code: string; message: string };
  candidates: TurntableCandidateRecord[];
  previewCompositionVersion?: number;
  previewSelectionVersion?: number;
  previewAlgoVersion?: number;
}

export interface TurntableDraftRecord {
  id: string;
  owner: string;
  name: string;
  revision: number;
  compositionVersion: number;
  primaryViewId: string;
  startViewId: string;
  views: TurntableViewRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface TurntableSegmentOpRecord {
  id: string;
  owner: string;
  operationId: string;
  kind: "segment" | "job";
  requestHash: string;
  draftId: string;
  viewId?: string;
  imageId?: string;
  jobId?: string;
  mode?: TurntableSegmentMode;
  guideFromPrimary?: boolean;
  prompts?: NormalizedPoint[];
  box?: NormalizedBox;
  inputViewRevision?: number;
  state: "queued" | "submitting" | "processing" | "completed" | "failed";
  submissionAttempted?: boolean;
  falEndpoint?: FalEndpoint;
  falRequestId?: string;
  falStatusUrl?: string;
  falResponseUrl?: string;
  repairAttempted?: boolean;
  repairPrompts?: NormalizedPoint[];
  repairFalRequestId?: string;
  repairFalStatusUrl?: string;
  repairFalResponseUrl?: string;
  error?: { code: string; message: string };
  createdAt: string;
  updatedAt: string;
}

export class RevisionConflictError extends AppError {
  constructor(
    code: "REVISION_CONFLICT" | "VIEW_REVISION_STALE",
    message: string,
    readonly latestDraft: ReturnType<typeof draftView>,
  ) {
    super(code, message, 409);
  }
}

export function opStoreId(owner: string, operationId: string): string {
  const hex = createHash("sha256").update(`${owner}:${operationId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function hashRequestPayload(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function parseRole(value: unknown, fallbackIndex: number): TurntableViewRole {
  if (value === undefined) return DEFAULT_ROLES[fallbackIndex] ?? "extra";
  if (typeof value === "string" && VALID_ROLES.has(value as TurntableViewRole)) {
    return value as TurntableViewRole;
  }
  throw new AppError("INVALID_VIEW_ROLE", "视图角色仅支持 front、side1、back、side2 或 extra。");
}

function parseName(value: unknown, fallback = "未命名转台草稿"): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string") throw new AppError("INVALID_NAME", "草稿名称须为字符串。");
  const cleaned = value.replace(/[\0-\x1f\x7f]/g, "").trim().slice(0, 120);
  return cleaned || fallback;
}

function parsePoints(value: unknown): NormalizedPoint[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new AppError("INVALID_PROMPTS", "点选标注须为数组。");
  if (value.length > TURNTABLE_LIMITS.maxPointsPerRequest) {
    throw new AppError("TOO_MANY_POINTS", `单次分割最多允许 ${TURNTABLE_LIMITS.maxPointsPerRequest} 个标注点。`, 422);
  }
  return value.map(item => {
    const p = object(item);
    if (typeof p.x !== "number" || typeof p.y !== "number" || !Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      throw new AppError("INVALID_PROMPTS", "标注点坐标须为有效数字。");
    }
    if (p.label !== 0 && p.label !== 1) {
      throw new AppError("INVALID_PROMPTS", "标注点 label 仅支持 1（保留）或 0（排除）。");
    }
    return {
      x: Math.max(0, Math.min(1, p.x)),
      y: Math.max(0, Math.min(1, p.y)),
      label: p.label,
    };
  });
}

function parseBox(value: unknown): NormalizedBox | undefined {
  if (value === undefined || value === null) return undefined;
  const b = object(value);
  for (const key of ["xMin", "yMin", "xMax", "yMax"] as const) {
    if (typeof b[key] !== "number" || !Number.isFinite(b[key])) {
      throw new AppError("INVALID_BOX", "框选坐标须为有效数字。");
    }
  }
  const xMin = Math.max(0, Math.min(1, Math.min(b.xMin as number, b.xMax as number)));
  const xMax = Math.max(0, Math.min(1, Math.max(b.xMin as number, b.xMax as number)));
  const yMin = Math.max(0, Math.min(1, Math.min(b.yMin as number, b.yMax as number)));
  const yMax = Math.max(0, Math.min(1, Math.max(b.yMin as number, b.yMax as number)));
  return { xMin, yMin, xMax, yMax };
}

export function draftView(draft: TurntableDraftRecord) {
  const warnings: { code: string; message: string }[] = [];
  if (draft.views.length === 1) {
    warnings.push({
      code: "SINGLE_VIEW_DRAFT",
      message: "当前为单视角图，可直接生成 360° 视频；补拍并上传背面/侧面图可进一步提高多视角一致性。",
    });
  } else if (!draft.views.some(v => v.role === "back")) {
    warnings.push({
      code: "MISSING_BACK_VIEW",
      message: "缺少背面视图，建议补拍背面以提高 360° 一致性。",
    });
  }

  const unresolvedViewIds = draft.views
    .filter(v => v.segmentState !== "ready" || !v.selectedCandidateId || v.needsAttention)
    .map(v => v.viewId);

  return {
    id: draft.id,
    name: draft.name,
    revision: draft.revision,
    compositionVersion: draft.compositionVersion,
    primaryViewId: draft.primaryViewId,
    startViewId: draft.startViewId,
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
    warnings,
    readyForGeneration: draft.views.length >= TURNTABLE_LIMITS.minViewsForGeneration && unresolvedViewIds.length === 0,
    unresolvedViewIds,
    views: draft.views.map(v => ({
      viewId: v.viewId,
      imageId: v.imageId,
      role: v.role,
      viewRevision: v.viewRevision,
      selectionVersion: v.selectionVersion,
      meta: v.meta,
      sourceUrl: `/api/images/${v.imageId}/source`,
      segmentState: v.segmentState,
      activeOperationId: v.activeOperationId ?? null,
      lastError: v.lastError ?? null,
      needsAttention: v.needsAttention,
      attentionReason: v.attentionReason ?? null,
      selectedCandidateId: v.selectedCandidateId ?? null,
      selectionPrompts: v.selectionPrompts ?? null,
      candidates: v.candidates.map(c => ({
        candidateId: c.candidateId,
        source: c.source,
        repaired: c.locallyRepaired === true,
        kind: c.kind,
        areaRatio: Number(c.areaRatio.toFixed(4)),
        bbox: {
          x: Number((c.pixelBox.x / v.meta.width).toFixed(4)),
          y: Number((c.pixelBox.y / v.meta.height).toFixed(4)),
          width: Number((c.pixelBox.width / v.meta.width).toFixed(4)),
          height: Number((c.pixelBox.height / v.meta.height).toFixed(4)),
        },
        subCandidateIds: c.subCandidateIds,
        variantOf: c.variantOf ?? null,
        appearanceScore: c.appearanceScore ?? null,
        maskUrl: `/api/turntable-drafts/${draft.id}/views/${v.viewId}/candidates/${c.candidateId}/mask`,
      })),
      previewUrl: v.selectedCandidateId
        ? `/api/turntable-drafts/${draft.id}/views/${v.viewId}/preview?cv=${draft.compositionVersion}&sv=${v.selectionVersion}&av=${TURNTABLE_COMPOSE_ALGO_VERSION}`
        : null,
    })),
  };
}

export class TurntableDraftPipeline {
  private readonly draftLocks = new Map<string, Promise<void>>();
  private opMutation: Promise<void> = Promise.resolve();
  private readonly activeOps = new Map<string, Promise<void>>();
  private runningSlots = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(
    readonly store: Store,
    private readonly fal: FalConfig | undefined,
    private readonly assets: TurntableAssetProvider,
    private readonly metrics: TurntableMetrics,
  ) {}

  get available(): boolean {
    return !!this.fal;
  }

  private async withDraftLock<T>(draftId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.draftLocks.get(draftId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    this.draftLocks.set(draftId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.draftLocks.get(draftId) === tail) this.draftLocks.delete(draftId);
    }
  }

  private async withOpLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.opMutation;
    let release!: () => void;
    this.opMutation = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async acquireSlot(): Promise<void> {
    const limit = this.fal?.concurrency ?? 3;
    if (this.runningSlots < limit) {
      this.runningSlots++;
      return;
    }
    await new Promise<void>(resolve => this.waiters.push(resolve));
    this.runningSlots++;
  }

  private releaseSlot(): void {
    this.runningSlots = Math.max(0, this.runningSlots - 1);
    const next = this.waiters.shift();
    if (next) next();
  }

  private enqueueOp(opId: string): void {
    if (this.activeOps.has(opId)) return;
    const task = (async () => {
      await this.acquireSlot();
      try {
        await this.runSegmentOp(opId);
      } catch {
        console.error("TURNTABLE_SEGMENT_STORAGE_FAILURE");
      } finally {
        this.releaseSlot();
        this.activeOps.delete(opId);
      }
    })();
    this.activeOps.set(opId, task);
  }

  async idle(): Promise<void> {
    while (this.activeOps.size > 0) {
      await Promise.allSettled([...this.activeOps.values()]);
    }
  }

  async initialize(): Promise<void> {
    const ops = await this.store.list<TurntableSegmentOpRecord>("turntable-ops");
    for (const op of ops) {
      if (op.kind === "segment" && ["queued", "submitting", "processing"].includes(op.state)) {
        this.enqueueOp(op.id);
      }
    }
  }

  private async loadValidatedImage(principal: string, imageId: string): Promise<ImageRecord> {
    const item = await this.store.get<ImageRecord>("image-jobs", validId(imageId));
    assertOwner(item.owner, principal);
    const { width, height } = item.meta;
    if (
      width < 300 ||
      height < 300 ||
      width > 8192 ||
      height > 8192 ||
      width * height > 24_000_000 ||
      width / height < 0.4 ||
      width / height > 2.5
    ) {
      throw new AppError(
        "TURNTABLE_IMAGE_DIMENSIONS",
        "转台图片要求宽高至少 300px、单边不超过 8192px、总像素不超过 2400 万，且宽高比在 0.4 至 2.5 之间。",
        422,
      );
    }
    return item;
  }

  async create(principal: string, body: unknown): Promise<TurntableDraftRecord> {
    const input = object(body);
    if (!Array.isArray(input.views) || input.views.length < 1 || input.views.length > TURNTABLE_LIMITS.maxViews) {
      throw new AppError("INVALID_VIEWS", `视图数量须在 1 至 ${TURNTABLE_LIMITS.maxViews} 张之间。`, 422);
    }
    const views: TurntableViewRecord[] = [];
    for (let i = 0; i < input.views.length; i++) {
      const entry = object(input.views[i]);
      const img = await this.loadValidatedImage(principal, validId(entry.imageId));
      const role = parseRole(entry.role, i);
      views.push({
        viewId: randomUUID(),
        imageId: img.sourceId ?? img.id,
        role,
        meta: { width: img.meta.width, height: img.meta.height },
        viewRevision: 1,
        selectionVersion: 0,
        segmentState: "idle",
        needsAttention: false,
        candidates: [],
      });
    }

    const primaryIndex = input.primaryViewIndex === undefined ? 0 : Number(input.primaryViewIndex);
    const startIndex = input.startViewIndex === undefined ? 0 : Number(input.startViewIndex);
    if (!Number.isInteger(primaryIndex) || primaryIndex < 0 || primaryIndex >= views.length) {
      throw new AppError("INVALID_PRIMARY_VIEW", "primaryViewIndex 超出视图范围。");
    }
    if (!Number.isInteger(startIndex) || startIndex < 0 || startIndex >= views.length) {
      throw new AppError("INVALID_START_VIEW", "startViewIndex 超出视图范围。");
    }

    const now = new Date().toISOString();
    const draft: TurntableDraftRecord = {
      id: randomUUID(),
      owner: principal,
      name: parseName(input.name),
      revision: 1,
      compositionVersion: 1,
      primaryViewId: views[primaryIndex]!.viewId,
      startViewId: views[startIndex]!.viewId,
      views,
      createdAt: now,
      updatedAt: now,
    };
    await this.store.save("turntable-drafts", draft);
    return draft;
  }

  async list(principal: string): Promise<TurntableDraftRecord[]> {
    const all = await this.store.list<TurntableDraftRecord>("turntable-drafts");
    return all
      .filter(d => !d.owner || d.owner === principal)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 20);
  }

  async get(principal: string, draftId: string): Promise<TurntableDraftRecord> {
    const draft = await this.store.get<TurntableDraftRecord>("turntable-drafts", validId(draftId));
    assertOwner(draft.owner, principal);
    // Older drafts stored the defect only on the selected view, including RGB-confirmed missing parts.
    for (const view of draft.views) {
      const candidate = view.candidates.find(c => c.candidateId === view.selectedCandidateId);
      if (!candidate) continue;
      if (view.attentionReason === "MASK_DEFECTIVE") candidate.maskDefective = true;
      if (candidate.maskDefective && view.segmentState === "ready") {
        view.needsAttention = true;
        view.attentionReason = "MASK_DEFECTIVE";
      }
    }
    return draft;
  }

  private async repairSelectedCandidate(draft: TurntableDraftRecord, view: TurntableViewRecord, original: TurntableCandidateRecord, decodedMask?: MaskPixels): Promise<boolean> {
    let replacement = view.candidates.find(c => c.repairedFrom === original.candidateId && !c.maskDefective &&
      c.nativeContourVersion === NATIVE_CONTOUR_VERSION);
    if (replacement && await readDefectiveMask(this.store.path("turntable-drafts", draft.id, replacement.maskFile), view.meta)) {
      replacement.maskDefective = true;
      replacement = undefined;
    }
    if (!replacement) {
      const { width, height } = view.meta;
      const mask = decodedMask ?? await readMaskGrayBuffer(this.store.path("turntable-drafts", draft.id, original.maskFile), width, height);
      const sourceFile = this.store.path("images", view.imageId, "source.png");
      const upgrade = original.locallyRepaired && original.nativeContourVersion !== NATIVE_CONTOUR_VERSION;
      const repaired = await repairMaskPixels(this.store, draft, view, mask, () => readDownsampledRgb(sourceFile, width, height, 512), true,
        original.maskDefective, { upgradeContour: upgrade });
      if (!repaired) return false;
      if (upgrade && !original.maskDefective && repaired.data.every((alpha, i) => alpha === mask.data[i])) {
        original.nativeContourVersion = NATIVE_CONTOUR_VERSION;
        return false;
      }
      const candidateId = `cand-${randomUUID().slice(0, 8)}`;
      const maskFile = `views/${view.viewId}/candidates/${candidateId}.png`;
      await writeGrayMaskPng(repaired.data, width, height, this.store.path("turntable-drafts", draft.id, maskFile));
      replacement = {
        candidateId, maskFile, source: original.source, kind: "primary", subCandidateIds: [],
        repairedFrom: original.candidateId, locallyRepaired: true, nativeContourVersion: NATIVE_CONTOUR_VERSION, pixelBox: repaired.pixelBox,
        areaPixels: repaired.areaPixels, areaRatio: repaired.areaRatio, createdAt: new Date().toISOString(),
      };
      view.candidates = [replacement, original, ...view.candidates.filter(c => c.candidateId !== original.candidateId)].slice(0, 48);
    }
    if (decodedMask || !original.locallyRepaired || original.nativeContourVersion === NATIVE_CONTOUR_VERSION) original.maskDefective = true;
    view.selectedCandidateId = replacement.candidateId;
    view.selectionVersion++;
    view.viewRevision++;
    view.needsAttention = false;
    delete view.attentionReason;
    delete view.lastError;
    return true;
  }

  async repairDefectiveMasks(principal: string, draftId: string, selections: { viewId: string; selectedCandidateId: string; selectionVersion: number; mask?: MaskPixels }[]) {
    return this.withDraftLock(draftId, async () => {
      const draft = await this.get(principal, draftId);
      // A correction produced in this batch is not independent evidence for the next view.
      const referenceDraft = structuredClone(draft);
      let changed = false;
      const repairedViewIds: string[] = [];
      for (const selection of selections) {
        const view = draft.views.find(v => v.viewId === selection.viewId);
        const candidate = view?.candidates.find(c => c.candidateId === selection.selectedCandidateId);
        if (!view || !candidate) continue;
        if (!candidate.maskDefective) {
          candidate.maskDefective = true;
          changed = true;
        }
        if (view.selectedCandidateId === candidate.candidateId && view.selectionVersion === selection.selectionVersion && view.segmentState === "ready") {
          if (await this.repairSelectedCandidate(referenceDraft, view, candidate, selection.mask)) {
            repairedViewIds.push(view.viewId);
            changed = true;
          } else if (view.attentionReason !== "MASK_DEFECTIVE") {
            view.needsAttention = true;
            view.attentionReason = "MASK_DEFECTIVE";
            changed = true;
          }
        }
      }
      if (changed) {
        draft.revision++;
        if (repairedViewIds.length) draft.compositionVersion++;
        draft.updatedAt = new Date().toISOString();
        await this.store.save("turntable-drafts", draft);
      }
      return { draft, repairedViewIds };
    });
  }

  async patch(principal: string, draftId: string, body: unknown): Promise<TurntableDraftRecord> {
    const id = validId(draftId);
    const input = object(body);
    if (!Number.isInteger(input.expectedRevision) || (input.expectedRevision as number) < 1) {
      throw new AppError("INVALID_REVISION", "更新草稿必须提供有效的 expectedRevision。");
    }
    const expectedRevision = input.expectedRevision as number;

    return this.withDraftLock(id, async () => {
      const draft = await this.get(principal, id);
      if (draft.revision !== expectedRevision) {
        throw new RevisionConflictError(
          "REVISION_CONFLICT",
          "草稿已被其他更新修改，请加载最新版本后重试。",
          draftView(draft),
        );
      }

      let compositionDirty = false;

      if (input.name !== undefined) {
        draft.name = parseName(input.name, draft.name);
      }

      if (input.removeViewIds !== undefined) {
        if (!Array.isArray(input.removeViewIds)) throw new AppError("INVALID_INPUT", "removeViewIds 须为数组。");
        const removeSet = new Set(input.removeViewIds.map(v => validId(v)));
        const remaining = draft.views.filter(v => !removeSet.has(v.viewId));
        if (remaining.length < 1) {
          throw new AppError("MIN_ONE_VIEW", "草稿至少须保留 1 张视图。", 422);
        }
        if (remaining.length !== draft.views.length) {
          draft.views = remaining;
          compositionDirty = true;
        }
      }

      if (input.addViews !== undefined) {
        if (!Array.isArray(input.addViews)) throw new AppError("INVALID_INPUT", "addViews 须为数组。");
        if (draft.views.length + input.addViews.length > TURNTABLE_LIMITS.maxViews) {
          throw new AppError("MAX_VIEWS_EXCEEDED", `草稿最多支持 ${TURNTABLE_LIMITS.maxViews} 张视图。`, 422);
        }
        for (const rawAdd of input.addViews) {
          const entry = object(rawAdd);
          const img = await this.loadValidatedImage(principal, validId(entry.imageId));
          const newView: TurntableViewRecord = {
            viewId: randomUUID(),
            imageId: img.sourceId ?? img.id,
            role: parseRole(entry.role, draft.views.length),
            meta: { width: img.meta.width, height: img.meta.height },
            viewRevision: 1,
            selectionVersion: 0,
            segmentState: "idle",
            needsAttention: false,
            candidates: [],
          };
          if (entry.insertAfterViewId !== undefined) {
            const afterId = validId(entry.insertAfterViewId);
            const idx = draft.views.findIndex(v => v.viewId === afterId);
            if (idx >= 0) draft.views.splice(idx + 1, 0, newView);
            else draft.views.push(newView);
          } else {
            draft.views.push(newView);
          }
          compositionDirty = true;
        }
      }

      if (input.replaceViews !== undefined) {
        if (!Array.isArray(input.replaceViews)) throw new AppError("INVALID_INPUT", "replaceViews 须为数组。");
        for (const rawRep of input.replaceViews) {
          const entry = object(rawRep);
          const viewId = validId(entry.viewId);
          const target = draft.views.find(v => v.viewId === viewId);
          if (!target) throw new AppError("VIEW_NOT_FOUND", "未找到要替换的视图。", 404);
          const img = await this.loadValidatedImage(principal, validId(entry.imageId));
          target.imageId = img.sourceId ?? img.id;
          target.meta = { width: img.meta.width, height: img.meta.height };
          target.viewRevision += 1;
          target.selectionVersion = 0;
          target.segmentState = "idle";
          delete target.activeOperationId;
          delete target.selectedCandidateId;
          delete target.selectionPrompts;
          target.needsAttention = false;
          delete target.attentionReason;
          delete target.lastError;
          target.candidates = [];
          delete target.previewCompositionVersion;
          delete target.previewSelectionVersion;
          compositionDirty = true;
        }
      }

      if (input.viewRoles !== undefined) {
        if (!Array.isArray(input.viewRoles)) throw new AppError("INVALID_INPUT", "viewRoles 须为数组。");
        for (const rawRole of input.viewRoles) {
          const entry = object(rawRole);
          const target = draft.views.find(v => v.viewId === validId(entry.viewId));
          if (!target) throw new AppError("VIEW_NOT_FOUND", "未找到指定视图。", 404);
          target.role = parseRole(entry.role, 0);
        }
      }

      if (input.order !== undefined) {
        if (!Array.isArray(input.order) || input.order.length !== draft.views.length) {
          throw new AppError("INVALID_ORDER", "order 必须包含草稿的全部视图标识。");
        }
        const byId = new Map(draft.views.map(v => [v.viewId, v]));
        const reordered: TurntableViewRecord[] = [];
        const seen = new Set<string>();
        for (const rawId of input.order) {
          const vid = validId(rawId);
          const v = byId.get(vid);
          if (!v || seen.has(vid)) throw new AppError("INVALID_ORDER", "order 视图标识重复或不存在。");
          seen.add(vid);
          reordered.push(v);
        }
        draft.views = reordered;
      }

      if (input.selectCandidates !== undefined) {
        if (!Array.isArray(input.selectCandidates)) throw new AppError("INVALID_INPUT", "selectCandidates 须为数组。");
        for (const rawSel of input.selectCandidates) {
          const entry = object(rawSel);
          const viewId = validId(entry.viewId);
          const candidateId = typeof entry.candidateId === "string" ? entry.candidateId.trim() : "";
          const target = draft.views.find(v => v.viewId === viewId);
          if (!target) throw new AppError("VIEW_NOT_FOUND", "未找到指定视图。", 404);
          const cand = target.candidates.find(c => c.candidateId === candidateId);
          if (!cand) throw new AppError("CANDIDATE_NOT_FOUND", "所选候选蒙版不存在于该视图缓存中。", 404);
          target.selectedCandidateId = cand.candidateId;
          target.viewRevision += 1;
          target.selectionVersion += 1;
          target.segmentState = "ready";
          target.needsAttention = cand.maskDefective === true || !!await readDefectiveMask(
            this.store.path("turntable-drafts", draft.id, cand.maskFile), target.meta,
          );
          if (target.needsAttention) {
            cand.maskDefective = true;
            target.attentionReason = "MASK_DEFECTIVE";
          } else {
            delete target.attentionReason;
          }
          delete target.lastError;
          compositionDirty = true;
        }
      }

      if (input.repairSelectedMasks !== undefined) {
        if (!Array.isArray(input.repairSelectedMasks) || !input.repairSelectedMasks.length || input.repairSelectedMasks.length > TURNTABLE_LIMITS.maxViews) {
          throw new AppError("INVALID_INPUT", "repairSelectedMasks 须包含要修复的视图标识。");
        }
        const referenceDraft = structuredClone(draft);
        for (const viewId of new Set(input.repairSelectedMasks.map(validId))) {
          const view = draft.views.find(v => v.viewId === viewId);
          if (!view) throw new AppError("VIEW_NOT_FOUND", "未找到要修复的视图。", 404);
          const selected = view.candidates.find(c => c.candidateId === view.selectedCandidateId);
          if (!selected || view.segmentState !== "ready") throw new AppError("MASK_NOT_READY", "请先完成该视图的分割，再修复选区。", 409);
          const decoded = selected.maskDefective ? null : await readDefectiveMask(this.store.path("turntable-drafts", draft.id, selected.maskFile), view.meta);
          const upgrade = selected.locallyRepaired && selected.nativeContourVersion !== NATIVE_CONTOUR_VERSION;
          if (!selected.maskDefective && !decoded && !upgrade) continue;
          if (await this.repairSelectedCandidate(referenceDraft, view, selected, decoded ?? undefined)) {
            compositionDirty = true;
          } else if (!upgrade || decoded || selected.maskDefective) {
            selected.maskDefective = true;
            view.needsAttention = true;
            view.attentionReason = "MASK_DEFECTIVE";
          }
        }
      }

      if (input.primaryViewId !== undefined) {
        const pid = validId(input.primaryViewId);
        if (!draft.views.some(v => v.viewId === pid)) throw new AppError("VIEW_NOT_FOUND", "主图视图不存在。", 404);
        draft.primaryViewId = pid;
      } else if (!draft.views.some(v => v.viewId === draft.primaryViewId)) {
        draft.primaryViewId = draft.views[0]!.viewId;
      }

      if (input.startViewId !== undefined) {
        const sid = validId(input.startViewId);
        if (!draft.views.some(v => v.viewId === sid)) throw new AppError("VIEW_NOT_FOUND", "起始视角视图不存在。", 404);
        draft.startViewId = sid;
      } else if (!draft.views.some(v => v.viewId === draft.startViewId)) {
        draft.startViewId = draft.views[0]!.viewId;
      }

      draft.revision += 1;
      if (compositionDirty) draft.compositionVersion += 1;
      draft.updatedAt = new Date().toISOString();
      await this.store.save("turntable-drafts", draft);
      return draft;
    });
  }

  async segment(
    principal: string,
    draftId: string,
    viewId: string,
    body: unknown,
  ): Promise<{ op: TurntableSegmentOpRecord; reused: boolean }> {
    if (!this.fal) {
      throw new AppError("TURNTABLE_SAM2_UNAVAILABLE", "服务端尚未配置 FAL_API_KEY，无法执行 SAM 2 分割。", 503);
    }
    const dId = validId(draftId);
    const vId = validId(viewId);
    const input = object(body);

    const mode = input.mode;
    if (mode !== "point" && mode !== "box" && mode !== "auto") {
      throw new AppError("INVALID_SEGMENT_MODE", "mode 仅支持 point、box 或 auto。");
    }
    const imageId = validId(input.imageId);
    if (!Number.isInteger(input.viewRevision) || (input.viewRevision as number) < 1) {
      throw new AppError("INVALID_VIEW_REVISION", "viewRevision 须为正整数。");
    }
    const viewRevision = input.viewRevision as number;
    const operationId = validId(input.operationId);

    const prompts = mode === "auto" ? undefined : parsePoints(input.prompts);
    const box = mode === "auto" ? undefined : parseBox(input.box);
    const guideFromPrimary = mode === "auto" && input.guideFromPrimary === true;

    if (mode === "point") {
      if (!prompts?.length || !prompts.some(p => p.label === 1)) {
        throw new AppError("POSITIVE_POINT_REQUIRED", "点选分割至少需要 1 个保留点（label=1）。", 422);
      }
    }
    if (mode === "box" && !box) {
      throw new AppError("BOX_REQUIRED", "框选分割必须提供 box 坐标。", 422);
    }

    const requestHash = hashRequestPayload({
      kind: "segment",
      draftId: dId,
      viewId: vId,
      imageId,
      mode,
      guideFromPrimary,
      prompts: prompts ?? null,
      box: box ?? null,
    });
    const id = opStoreId(principal, operationId);

    return this.withOpLock(async () => {
      try {
        const existing = await this.store.get<TurntableSegmentOpRecord>("turntable-ops", id);
        if (existing.requestHash !== requestHash) {
          throw new AppError("OPERATION_CONFLICT", "同一 operationId 已绑定不同的分割参数。", 409);
        }
        return { op: existing, reused: true };
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== "NOT_FOUND") throw error;
      }

      return this.withDraftLock(dId, async () => {
        const draft = await this.get(principal, dId);
        const view = draft.views.find(v => v.viewId === vId);
        if (!view) throw new AppError("VIEW_NOT_FOUND", "未找到指定视图。", 404);
        if (view.imageId !== imageId) {
          throw new AppError("VIEW_IMAGE_MISMATCH", "视图图片已更换，请刷新最新草稿后重试。", 409);
        }
        if (viewRevision < view.viewRevision) {
          throw new RevisionConflictError(
            "VIEW_REVISION_STALE",
            "该视图已有更新版本，请刷新后重试。",
            draftView(draft),
          );
        }

        // Validate box pixel dimensions early before creating any operation or billing.
        if (box) {
          mapNormalizedBox(box, view.meta.width, view.meta.height);
        }

        const now = new Date().toISOString();
        const op: TurntableSegmentOpRecord = {
          id,
          owner: principal,
          operationId,
          kind: "segment",
          requestHash,
          draftId: dId,
          viewId: vId,
          imageId,
          mode,
          ...(guideFromPrimary ? { guideFromPrimary: true } : {}),
          ...(prompts ? { prompts } : {}),
          ...(box ? { box } : {}),
          inputViewRevision: view.viewRevision,
          state: "queued",
          createdAt: now,
          updatedAt: now,
        };
        await this.store.save("turntable-ops", op);

        view.segmentState = "queued";
        view.activeOperationId = operationId;
        delete view.lastError;
        draft.revision += 1;
        draft.updatedAt = now;
        await this.store.save("turntable-drafts", draft);

        this.enqueueOp(op.id);
        return { op, reused: false };
      });
    });
  }

  private buildPrimaryGuideBox(draft: TurntableDraftRecord, targetViewId: string): { box: NormalizedBox; primaryHeightRatio: number; primaryAreaRatio: number } | null {
    const primary = draft.views.find(v => v.viewId === draft.primaryViewId);
    if (!primary || primary.viewId === targetViewId || !primary.selectedCandidateId) return null;
    const cand = primary.candidates.find(c => c.candidateId === primary.selectedCandidateId);
    if (!cand) return null;
    const nxMin = cand.pixelBox.x / primary.meta.width;
    const nyMin = cand.pixelBox.y / primary.meta.height;
    const nw = cand.pixelBox.width / primary.meta.width;
    const nh = cand.pixelBox.height / primary.meta.height;
    // Pad horizontally more than vertically to accommodate rotating silhouettes (e.g. wide front vs handle side).
    const padX = Math.max(0.08, nw * 0.22);
    const padY = Math.max(0.05, nh * 0.10);
    return {
      box: {
        xMin: Math.max(0, nxMin - padX),
        yMin: Math.max(0, nyMin - padY),
        xMax: Math.min(1, nxMin + nw + padX),
        yMax: Math.min(1, nyMin + nh + padY),
      },
      primaryHeightRatio: nh,
      primaryAreaRatio: cand.areaRatio,
    };
  }

  private async loadPrimaryAppearanceRef(
    draft: TurntableDraftRecord,
    targetViewId: string,
  ): Promise<{ hist: Float32Array; heightRatio: number; areaRatio: number } | undefined> {
    const primary = draft.views.find(v => v.viewId === draft.primaryViewId);
    if (!primary || primary.viewId === targetViewId || !primary.selectedCandidateId) return undefined;
    const cand = primary.candidates.find(c => c.candidateId === primary.selectedCandidateId);
    if (!cand) return undefined;
    try {
      const srcPath = this.store.path("images", primary.imageId, "source.png");
      const maskPath = this.store.path("turntable-drafts", draft.id, cand.maskFile);
      const [{ rgb, width: rw, height: rh }, maskBuf] = await Promise.all([
        readDownsampledRgb(srcPath, primary.meta.width, primary.meta.height, 256),
        readMaskGrayBuffer(maskPath, primary.meta.width, primary.meta.height),
      ]);
      const hist = computeHsvHistogramFromMask(rgb, rw, rh, maskBuf.data, primary.meta.width, primary.meta.height);
      return {
        hist,
        heightRatio: cand.pixelBox.height / primary.meta.height,
        areaRatio: cand.areaRatio,
      };
    } catch {
      return undefined;
    }
  }

  private async runSegmentOp(opId: string): Promise<void> {
    const started = Date.now();
    const op = await this.store.get<TurntableSegmentOpRecord>("turntable-ops", opId);
    let endpoint: FalEndpoint = op.mode === "auto" ? "fal-ai/sam2/auto-segment" : "fal-ai/sam2/image";

    try {
      if (!this.fal) {
        throw new AppError("TURNTABLE_SAM2_UNAVAILABLE", "服务端尚未配置 FAL_API_KEY。", 503);
      }
      const draft = await this.store.get<TurntableDraftRecord>("turntable-drafts", op.draftId);
      const view = draft.views.find(v => v.viewId === op.viewId);
      if (!view) throw new AppError("VIEW_NOT_FOUND", "草稿中已不存在该视图。", 404);

      const { width, height } = view.meta;
      const primaryGuide = op.mode === "auto" && op.guideFromPrimary ? this.buildPrimaryGuideBox(draft, view.viewId) : null;
      const usePrimaryGuidedBox = !!primaryGuide && op.falEndpoint !== "fal-ai/sam2/auto-segment";
      if (usePrimaryGuidedBox) endpoint = "fal-ai/sam2/image";

      const sourcePath = this.store.path("images", op.imageId ?? view.imageId, "source.png");
      let cachedImageUrl: string | undefined;
      const getImageUrl = async () => {
        if (!cachedImageUrl) {
          cachedImageUrl = await this.assets.assetForFal({
            owner: op.owner,
            imageId: op.imageId ?? view.imageId,
            localPath: sourcePath,
          });
        }
        return cachedImageUrl;
      };

      const pollAndFetch = async (statusUrl: string, responseUrl: string) => {
        const deadline = Date.now() + this.fal!.timeoutMs;
        for (;;) {
          if (Date.now() > deadline) {
            throw new AppError("FAL_TIMEOUT", "SAM 2 分割等待超时，请稍后重试。", 504);
          }
          const st = await this.fal!.client.status(statusUrl);
          if (st.status === "FAILED") {
            throw new AppError("FAL_TASK_FAILED", "SAM 2 分割任务执行失败，请调整点选或框选后重试。", 422);
          }
          if (st.status === "COMPLETED") break;
          await delay(this.fal!.pollMs);
        }
        return this.fal!.client.result(responseUrl);
      };

      let repairSource: Promise<RepairSource> | undefined;
      const loadRepairSource = () => repairSource ??= readDownsampledRgb(sourcePath, width, height, 512);
      let nativeSource: Promise<Uint8Array> | undefined;
      const loadNative = () => nativeSource ??= readNativeRgb(sourcePath, width, height);
      const promptedView = { ...view, selectionPrompts: { mode: op.mode!, prompts: op.prompts, box: op.box } };
      const downloadAndAnalyze = async (maskUrls: string[]) => {
        const candDir = this.store.path("turntable-drafts", op.draftId, `views/${op.viewId}/candidates`);
        await mkdir(candDir, { recursive: true });
        const masks: { id: string; maskFile: string; maskInput: BinaryMaskInput; areaPixels: number; areaRatio: number; pixelBox: PixelBox; locallyRepaired?: boolean }[] = [];
        for (const maskUrl of maskUrls) {
          const candId = `cand-${randomUUID().slice(0, 8)}`;
          const rawDownload = this.store.path("turntable-drafts", op.draftId, `views/${op.viewId}/candidates/${candId}.dl`);
          const relFile = `views/${op.viewId}/candidates/${candId}.png`;
          const absFile = this.store.path("turntable-drafts", op.draftId, relFile);
          try {
            await this.fal!.client.downloadMask(maskUrl, rawDownload);
            await normalizeMaskToPng(rawDownload, absFile, width, height);
            const original = await readMaskGrayBuffer(absFile, width, height);
            // Unselected masks in a multi-object auto result must keep their own identity.
            const repaired = await repairMaskPixels(this.store, draft, promptedView, original, loadRepairSource, maskUrls.length === 1, false, { loadNative });
            if (repaired) await writeGrayMaskPng(repaired.data, width, height, absFile);
            const analyzed = repaired ?? original;
            if (analyzed.pixelBox && analyzed.areaPixels > 0) {
              masks.push({
                id: candId,
                maskFile: relFile,
                ...(repaired ? { locallyRepaired: true } : {}),
                maskInput: { id: candId, width, height, data: analyzed.data },
                areaPixels: analyzed.areaPixels,
                areaRatio: analyzed.areaRatio,
                pixelBox: analyzed.pixelBox,
              });
            } else {
              await rm(absFile, { force: true });
            }
          } finally {
            await rm(rawDownload, { force: true });
          }
        }
        return masks;
      };

      if (!op.falRequestId) {
        if (op.submissionAttempted) {
          throw new AppError("FAL_SUBMISSION_UNCERTAIN", "上次 SAM 2 分割提交响应未确认，已暂停自动重试；请重新发起一次分割。", 409);
        }
        const imageUrl = await getImageUrl();

        op.state = "submitting";
        op.submissionAttempted = true;
        op.falEndpoint = endpoint;
        op.updatedAt = new Date().toISOString();
        await this.store.save("turntable-ops", op);

        await this.withDraftLock(op.draftId, async () => {
          const latest = await this.store.get<TurntableDraftRecord>("turntable-drafts", op.draftId);
          const latestView = latest.views.find(v => v.viewId === op.viewId);
          if (latestView && latestView.viewRevision === op.inputViewRevision && latestView.activeOperationId === op.operationId) {
            latestView.segmentState = "processing";
            latest.updatedAt = new Date().toISOString();
            await this.store.save("turntable-drafts", latest);
          }
        });

        const submission = usePrimaryGuidedBox
          ? await this.fal.client.submitPointBox({
              imageUrl,
              box: mapNormalizedBox(primaryGuide.box, width, height),
            })
          : op.mode === "auto"
            ? await this.fal.client.submitAutoSegment({ imageUrl })
            : await this.fal.client.submitPointBox({
                imageUrl,
                prompts: op.prompts?.map(p => mapNormalizedPoint(p, width, height)),
                box: op.box ? mapNormalizedBox(op.box, width, height) : undefined,
              });

        op.falRequestId = submission.requestId;
        op.falStatusUrl = submission.statusUrl;
        op.falResponseUrl = submission.responseUrl;
        op.state = "processing";
        op.updatedAt = new Date().toISOString();
        await this.store.save("turntable-ops", op);
      }

      let result = await pollAndFetch(op.falStatusUrl!, op.falResponseUrl!);
      let downloadedMasks = await downloadAndAnalyze(result.maskUrls);
      let finalMetricRecorded = false;
      let initialMetricRecorded = false;

      const primaryRef = op.mode === "auto" ? await this.loadPrimaryAppearanceRef(draft, view.viewId) : undefined;
      let cachedTargetRgb: { rgb: Buffer; width: number; height: number } | null | undefined;
      const getTargetRgb = async () => {
        if (cachedTargetRgb === undefined) {
          try {
            cachedTargetRgb = await readDownsampledRgb(sourcePath, width, height, 256);
          } catch {
            cachedTargetRgb = null;
          }
        }
        return cachedTargetRgb;
      };

      const recordInitialFalMetric = async (notes: string) => {
        if (initialMetricRecorded) return;
        initialMetricRecorded = true;
        await this.metrics.recordFal({
          owner: op.owner,
          endpoint,
          operationId: op.operationId,
          providerRequestId: op.falRequestId,
          draftId: op.draftId,
          viewId: op.viewId ?? "",
          status: "succeeded",
          elapsedMs: Date.now() - started,
          billingUnits: result.billingUnits ?? null,
          costUsd: result.costUsd ?? null,
          notes,
        });
      };

      const emptyQuality = (): MaskQualityMetrics => ({
        fillRatio: 0,
        roughness: 99,
        holeCount: 0,
        significantComponents: 0,
        mainComponentRatio: 0,
        centerFillRatio: 0,
        largestInteriorHoleRatio: 0,
        defectReasons: ["LOW_FILL"],
        defective: true,
      });

      const attemptBoxFractureRepair = async (
        initial: (typeof downloadedMasks)[number],
        promptBox: NormalizedBox,
        allowRetry: boolean,
      ): Promise<{ mask: (typeof downloadedMasks)[number]; quality: MaskQualityMetrics; repaired: boolean }> => {
        const stats = analyzeBinaryMask(initial.maskInput.data, width, height);
        let quality = stats.pixelBox
          ? inspectMaskQuality(stats.bits, width, height, stats.pixelBox, stats.areaPixels)
          : emptyQuality();

        const hasFracture = quality.defectReasons.includes("DISCONNECTED_COMPONENTS");
        const hasSuspectEnclosedHole =
          !hasFracture &&
          !quality.defective &&
          quality.significantComponents === 1 &&
          quality.largestInteriorHoleRatio >= 0.18 &&
          quality.fillRatio < 0.48;

        if (!hasFracture && !hasSuspectEnclosedHole) {
          return { mask: initial, quality, repaired: false };
        }

        const plan = planBoxRepairPrompts(stats.bits, width, height, promptBox, quality);
        if (!plan) {
          return { mask: initial, quality, repaired: false };
        }

        // For single-component enclosed giant holes (e.g. closed-loop headphones/ring vs missed center label),
        // only escalate to LARGE_CENTER_VOID if the interior patch is visually distinct from the exterior background.
        if (hasSuspectEnclosedHole) {
          const targetRgb = await getTargetRgb();
          if (
            !targetRgb ||
            !isPatchDistinctFromBoxBackground(targetRgb.rgb, targetRgb.width, targetRgb.height, plan.gapPoint, promptBox)
          ) {
            return { mask: initial, quality, repaired: false };
          }
          quality = {
            ...quality,
            defectReasons: [...quality.defectReasons, "LARGE_CENTER_VOID"],
            defective: true,
          };
        }

        if (!allowRetry) {
          return { mask: initial, quality, repaired: false };
        }

        // Crash-recovery / anti-double-charge guard: if a prior repair attempt was persisted without
        // a confirmed requestId, never re-POST a second paid submission automatically.
        if (op.repairAttempted && !op.repairFalRequestId) {
          return { mask: initial, quality, repaired: false };
        }

        await recordInitialFalMetric("box_initial_fractured");
        const repairStarted = Date.now();
        try {
          if (!op.repairFalRequestId) {
            const imageUrl = await getImageUrl();
            op.repairAttempted = true;
            op.repairPrompts = plan.prompts;
            op.updatedAt = new Date().toISOString();
            await this.store.save("turntable-ops", op);

            const repairSub = await this.fal!.client.submitPointBox({
              imageUrl,
              box: mapNormalizedBox(promptBox, width, height),
              prompts: plan.prompts.map(p => mapNormalizedPoint(p, width, height)),
            });
            op.repairFalRequestId = repairSub.requestId;
            op.repairFalStatusUrl = repairSub.statusUrl;
            op.repairFalResponseUrl = repairSub.responseUrl;
            op.updatedAt = new Date().toISOString();
            await this.store.save("turntable-ops", op);
          }

          const repairResult = await pollAndFetch(op.repairFalStatusUrl!, op.repairFalResponseUrl!);
          const repairMasks = await downloadAndAnalyze(repairResult.maskUrls);
          const repaired = repairMasks[0];
          for (const extra of repairMasks.slice(1)) {
            await rm(this.store.path("turntable-drafts", op.draftId, extra.maskFile), { force: true });
          }

          if (!repaired) {
            await this.metrics.recordFal({
              owner: op.owner,
              endpoint: "fal-ai/sam2/image",
              operationId: op.operationId,
              providerRequestId: op.repairFalRequestId,
              draftId: op.draftId,
              viewId: op.viewId ?? "",
              status: "succeeded",
              elapsedMs: Date.now() - repairStarted,
              billingUnits: repairResult.billingUnits ?? null,
              costUsd: repairResult.costUsd ?? null,
              notes: "box_auto_repair_empty",
            });
            return { mask: initial, quality, repaired: false };
          }

          const repStats = analyzeBinaryMask(repaired.maskInput.data, width, height);
          const repQuality = repStats.pixelBox
            ? inspectMaskQuality(repStats.bits, width, height, repStats.pixelBox, repStats.areaPixels)
            : emptyQuality();
          const repIsBg = repStats.pixelBox
            ? isBackgroundMask(
                { areaRatio: repStats.areaRatio, edgeCoverage: repStats.edgeCoverage, pixelBox: repStats.pixelBox },
                width,
                height,
              )
            : true;
          const repOutsideRatio = measureOutsideBoxRatio(repStats.bits, width, height, promptBox, 0.08);
          const overlapRatio = maskIntersectionCount(stats.bits, repStats.bits) / Math.max(1, stats.areaPixels);

          // Gate 1: Direct full repair succeeded cleanly inside box without background leak.
          if (!repIsBg && repOutsideRatio <= 0.20 && !repQuality.defective && overlapRatio >= 0.70) {
            await rm(this.store.path("turntable-drafts", op.draftId, initial.maskFile), { force: true });
            await this.metrics.recordFal({
              owner: op.owner,
              endpoint: "fal-ai/sam2/image",
              operationId: op.operationId,
              providerRequestId: op.repairFalRequestId,
              draftId: op.draftId,
              viewId: op.viewId ?? "",
              status: "succeeded",
              elapsedMs: Date.now() - repairStarted,
              billingUnits: repairResult.billingUnits ?? null,
              costUsd: repairResult.costUsd ?? null,
              notes: "box_auto_repair",
            });
            return { mask: repaired, quality: repQuality, repaired: true };
          }

          // Gate 2: Zero-extra-cost deterministic bridge union when SAM 2 flipped to segment only the missing part.
          if (!repIsBg && repOutsideRatio <= 0.20) {
            const bridged = tryBuildBridgeUnionMask(stats.bits, repStats.bits, width, height, promptBox, quality);
            if (bridged) {
              const bridgeId = `cand-${randomUUID().slice(0, 8)}`;
              const bridgeRel = `views/${op.viewId}/candidates/${bridgeId}.png`;
              const bridgeAbs = this.store.path("turntable-drafts", op.draftId, bridgeRel);
              await writeGrayMaskPng(bridged.data, width, height, bridgeAbs);
              await Promise.all([
                rm(this.store.path("turntable-drafts", op.draftId, initial.maskFile), { force: true }),
                rm(this.store.path("turntable-drafts", op.draftId, repaired.maskFile), { force: true }),
              ]);
              await this.metrics.recordFal({
                owner: op.owner,
                endpoint: "fal-ai/sam2/image",
                operationId: op.operationId,
                providerRequestId: op.repairFalRequestId,
                draftId: op.draftId,
                viewId: op.viewId ?? "",
                status: "succeeded",
                elapsedMs: Date.now() - repairStarted,
                billingUnits: repairResult.billingUnits ?? null,
                costUsd: repairResult.costUsd ?? null,
                notes: "box_auto_repair_bridge",
              });
              return {
                mask: {
                  id: bridgeId,
                  maskFile: bridgeRel,
                  maskInput: { id: bridgeId, width, height, data: bridged.data },
                  areaPixels: bridged.areaPixels,
                  areaRatio: bridged.areaRatio,
                  pixelBox: bridged.pixelBox,
                },
                quality: bridged.quality,
                repaired: true,
              };
            }
          }

          // Gate 3: Repair leaked background or remained defective — discard repair and fall back safely.
          await rm(this.store.path("turntable-drafts", op.draftId, repaired.maskFile), { force: true });
          await this.metrics.recordFal({
            owner: op.owner,
            endpoint: "fal-ai/sam2/image",
            operationId: op.operationId,
            providerRequestId: op.repairFalRequestId,
            draftId: op.draftId,
            viewId: op.viewId ?? "",
            status: "succeeded",
            elapsedMs: Date.now() - repairStarted,
            billingUnits: repairResult.billingUnits ?? null,
            costUsd: repairResult.costUsd ?? null,
            notes: "box_auto_repair_rejected",
          });
          return { mask: initial, quality, repaired: false };
        } catch (repairErr) {
          // Keep initial mask intact if the optional auto-repair request fails.
          if (
            !op.repairFalRequestId &&
            repairErr instanceof FalHttpError &&
            repairErr.httpStatus >= 400 &&
            repairErr.httpStatus < 500 &&
            repairErr.httpStatus !== 408
          ) {
            op.repairAttempted = false;
            op.updatedAt = new Date().toISOString();
            await this.store.save("turntable-ops", op);
          }
          await this.metrics.recordFal({
            owner: op.owner,
            endpoint: "fal-ai/sam2/image",
            operationId: op.operationId,
            providerRequestId: op.repairFalRequestId,
            draftId: op.draftId,
            viewId: op.viewId ?? "",
            status: "failed",
            elapsedMs: Date.now() - repairStarted,
            notes: `box_auto_repair_${publicError(repairErr).code}`,
          });
          return { mask: initial, quality, repaired: false };
        }
      };

      // Primary-guided auto check: verify the guided mask is clean, non-defective, non-background,
      // geometrically plausible, AND visually consistent with the primary product before approving.
      // Plan A: if guided pure-box hits fracture/center-void on a plausible silhouette, attempt 1 fast
      // box+point repair before falling back to auto-segment.
      let guidedSucceeded = false;
      let guidedAppearanceScore: number | undefined;
      if (usePrimaryGuidedBox && downloadedMasks.length === 1) {
        let guided = downloadedMasks[0]!;
        let stats = analyzeBinaryMask(guided.maskInput.data, width, height);
        let quality = stats.pixelBox
          ? inspectMaskQuality(stats.bits, width, height, stats.pixelBox, stats.areaPixels)
          : emptyQuality();

        const initialHeightRatio = guided.pixelBox.height / height;
        const roughlyPlausibleForRepair =
          initialHeightRatio >= primaryGuide.primaryHeightRatio * 0.35 &&
          initialHeightRatio <= primaryGuide.primaryHeightRatio * 1.80;

        if (quality.defective && roughlyPlausibleForRepair) {
          const outcome = await attemptBoxFractureRepair(guided, primaryGuide.box, true);
          guided = outcome.mask;
          quality = outcome.quality;
          downloadedMasks[0] = guided;
          stats = analyzeBinaryMask(guided.maskInput.data, width, height);
        }

        const decision = filterCandidates([guided.maskInput], {
          width,
          height,
          primaryHeightRatio: primaryGuide.primaryHeightRatio,
          primaryAreaRatio: primaryGuide.primaryAreaRatio,
        });
        const heightRatio = guided.pixelBox.height / height;
        const heightPlausible =
          heightRatio >= primaryGuide.primaryHeightRatio * 0.45 &&
          heightRatio <= primaryGuide.primaryHeightRatio * 1.65;
        const areaPlausible =
          guided.areaRatio >= primaryGuide.primaryAreaRatio * 0.30 &&
          guided.areaRatio <= primaryGuide.primaryAreaRatio * 3.0;
        let colorPlausible = true;
        if (primaryRef) {
          const targetRgb = await getTargetRgb();
          if (targetRgb) {
            const hist = computeHsvHistogramFromMask(targetRgb.rgb, targetRgb.width, targetRgb.height, guided.maskInput.data, width, height);
            guidedAppearanceScore = Number(histogramSimilarity(primaryRef.hist, hist).toFixed(3));
            colorPlausible = guidedAppearanceScore >= 0.42;
          }
        }
        if (
          !quality.defective &&
          decision.selectedCandidateId === guided.id &&
          !decision.needsAttention &&
          heightPlausible &&
          areaPlausible &&
          colorPlausible
        ) {
          guidedSucceeded = true;
          if (initialMetricRecorded) finalMetricRecorded = true;
        } else {
          // Clean up failed guided mask and fall back to full auto-segment once.
          await recordInitialFalMetric("guided_box_fallback");
          await rm(this.store.path("turntable-drafts", op.draftId, guided.maskFile), { force: true });
          const imageUrl = await getImageUrl();
          endpoint = "fal-ai/sam2/auto-segment";
          const fallbackSub = await this.fal.client.submitAutoSegment({ imageUrl });
          op.falEndpoint = endpoint;
          op.falRequestId = fallbackSub.requestId;
          op.falStatusUrl = fallbackSub.statusUrl;
          op.falResponseUrl = fallbackSub.responseUrl;
          op.updatedAt = new Date().toISOString();
          await this.store.save("turntable-ops", op);
          result = await pollAndFetch(fallbackSub.statusUrl, fallbackSub.responseUrl);
          downloadedMasks = await downloadAndAnalyze(result.maskUrls);
        }
      }

      // Direct point/box mode: evaluate mask quality, and for pure box mode with fracture/center-void
      // run at most 1 automatic positive-point repair + safe bridge union fallback.
      let pointBoxQuality: MaskQualityMetrics | undefined;
      if (op.mode !== "auto" && downloadedMasks[0]) {
        const isPureBox = op.mode === "box" && (!op.prompts || op.prompts.length === 0) && !!op.box;
        if (op.box) {
          const outcome = await attemptBoxFractureRepair(downloadedMasks[0], op.box, isPureBox);
          downloadedMasks[0] = outcome.mask;
          pointBoxQuality = outcome.quality;
          if (initialMetricRecorded) finalMetricRecorded = true;
        } else {
          const stats = analyzeBinaryMask(downloadedMasks[0].maskInput.data, width, height);
          pointBoxQuality = stats.pixelBox
            ? inspectMaskQuality(stats.bits, width, height, stats.pixelBox, stats.areaPixels)
            : emptyQuality();
        }
      }

      // In auto-segment mode, propose merged whole-object candidates when SAM 2 splits a multi-tone product into touching parts.
      if (!guidedSucceeded && op.mode === "auto" && downloadedMasks.length >= 2) {
        const mergedProposals = findAdjacentMergeCandidates(
          downloadedMasks.map(m => m.maskInput),
          { width, height, primaryHeightRatio: primaryRef?.heightRatio },
        );
        for (const proposal of mergedProposals) {
          const candId = `cand-${randomUUID().slice(0, 8)}`;
          const relFile = `views/${op.viewId}/candidates/${candId}.png`;
          const absFile = this.store.path("turntable-drafts", op.draftId, relFile);
          await writeGrayMaskPng(proposal.data, width, height, absFile);
          const analyzed = analyzeBinaryMask(proposal.data, width, height);
          if (analyzed.pixelBox && analyzed.areaPixels > 0) {
            downloadedMasks.push({
              id: candId,
              maskFile: relFile,
              maskInput: { id: candId, width, height, data: proposal.data },
              areaPixels: analyzed.areaPixels,
              areaRatio: analyzed.areaRatio,
              pixelBox: analyzed.pixelBox,
            });
          } else {
            await rm(absFile, { force: true });
          }
        }
      }

      // Precompute appearance similarity against primary product for ranking & mismatch detection in auto mode.
      let autoAppearanceScores: Map<string, number> | undefined;
      if (!guidedSucceeded && op.mode === "auto" && primaryRef && downloadedMasks.length > 0) {
        const targetRgb = await getTargetRgb();
        if (targetRgb) {
          autoAppearanceScores = new Map<string, number>();
          for (const m of downloadedMasks) {
            const hist = computeHsvHistogramFromMask(targetRgb.rgb, targetRgb.width, targetRgb.height, m.maskInput.data, width, height);
            autoAppearanceScores.set(m.id, histogramSimilarity(primaryRef.hist, hist));
          }
        }
      }

      const now = new Date().toISOString();

      await this.withDraftLock(op.draftId, async () => {
        const latest = await this.get(op.owner, op.draftId);
        const latestView = latest.views.find(v => v.viewId === op.viewId);
        if (!latestView) return;

        // Compute primary reference height ratio if available for auto-segment fragment checks.
        let primaryHeightRatio: number | undefined;
        let primaryAreaRatio: number | undefined;
        const primaryView = latest.views.find(v => v.viewId === latest.primaryViewId);
        if (primaryView && primaryView.viewId !== latestView.viewId && primaryView.selectedCandidateId) {
          const pc = primaryView.candidates.find(c => c.candidateId === primaryView.selectedCandidateId);
          if (pc) {
            primaryHeightRatio = pc.pixelBox.height / primaryView.meta.height;
            primaryAreaRatio = pc.areaRatio;
          }
        }

        let newCandidates: TurntableCandidateRecord[] = [];
        let selectedCandidateId: string | undefined;
        let needsAttention = false;
        let attentionReason: TurntableAttentionReason | undefined;

        if (guidedSucceeded && downloadedMasks[0]) {
          const first = downloadedMasks[0];
          newCandidates = [
            {
              candidateId: first.id,
              source: "auto",
              maskFile: first.maskFile,
              ...(first.locallyRepaired ? { locallyRepaired: true, nativeContourVersion: NATIVE_CONTOUR_VERSION } : {}),
              pixelBox: first.pixelBox,
              areaPixels: first.areaPixels,
              areaRatio: first.areaRatio,
              kind: "primary",
              subCandidateIds: [],
              ...(guidedAppearanceScore !== undefined ? { appearanceScore: guidedAppearanceScore } : {}),
              createdAt: now,
            },
          ];
          selectedCandidateId = first.id;
          needsAttention = false;
        } else if (op.mode === "auto") {
          const decision = filterCandidates(
            downloadedMasks.map(m => m.maskInput),
            { width, height, primaryHeightRatio, primaryAreaRatio, appearanceScores: autoAppearanceScores },
          );
          const maskMap = new Map(downloadedMasks.map(m => [m.id, m]));
          newCandidates = decision.candidates.map(c => ({
            candidateId: c.id,
            source: "auto" as const,
            maskFile: maskMap.get(c.id)!.maskFile,
            ...(maskMap.get(c.id)!.locallyRepaired ? { locallyRepaired: true, nativeContourVersion: NATIVE_CONTOUR_VERSION } : {}),
            pixelBox: c.pixelBox,
            areaPixels: c.areaPixels,
            areaRatio: c.areaRatio,
            kind: c.kind,
            ...(c.parentCandidateId ? { parentCandidateId: c.parentCandidateId } : {}),
            ...(c.variantOf ? { variantOf: c.variantOf } : {}),
            ...(c.appearanceScore !== undefined ? { appearanceScore: c.appearanceScore } : {}),
            subCandidateIds: c.subCandidateIds,
            createdAt: now,
          }));
          // Clean up collapsed duplicate mask files on disk.
          const keptIds = new Set(decision.candidates.map(c => c.id));
          for (const m of downloadedMasks) {
            if (!keptIds.has(m.id)) {
              await rm(this.store.path("turntable-drafts", op.draftId, m.maskFile), { force: true });
            }
          }
          selectedCandidateId = decision.selectedCandidateId;
          needsAttention = decision.needsAttention;
          attentionReason = decision.attentionReason;
        } else {
          const first = downloadedMasks[0];
          if (first) {
            const quality = pointBoxQuality ?? emptyQuality();
            newCandidates = [
              {
                candidateId: first.id,
                source: "point_box",
                maskFile: first.maskFile,
                ...(first.locallyRepaired ? { locallyRepaired: true, nativeContourVersion: NATIVE_CONTOUR_VERSION } : {}),
                ...(quality.defective ? { maskDefective: true } : {}),
                pixelBox: first.pixelBox,
                areaPixels: first.areaPixels,
                areaRatio: first.areaRatio,
                kind: "primary",
                subCandidateIds: [],
                createdAt: now,
              },
            ];
            selectedCandidateId = first.id;
            if (quality.defective) {
              needsAttention = true;
              attentionReason = "MASK_DEFECTIVE";
            } else {
              needsAttention = false;
            }
          } else {
            needsAttention = true;
            attentionReason = "NO_VALID_MASK";
          }
        }

        // Always cache valid candidates so paid results are never wasted.
        const shouldApplySelection =
          latestView.viewRevision === op.inputViewRevision && latestView.imageId === op.imageId;

        if (shouldApplySelection) {
          // Replace previous auto candidates if this is an auto run; keep previous point_box history + new ones capped.
          if (op.mode === "auto") {
            const nonAuto = latestView.candidates.filter(c => c.source !== "auto");
            latestView.candidates = [...newCandidates, ...nonAuto].slice(0, 48);
          } else {
            latestView.candidates = [...newCandidates, ...latestView.candidates].slice(0, 48);
          }
          latestView.selectedCandidateId = selectedCandidateId;
          latestView.needsAttention = needsAttention;
          if (attentionReason) latestView.attentionReason = attentionReason;
          else delete latestView.attentionReason;
          if (op.mode !== "auto") {
            latestView.selectionPrompts = {
              mode: op.mode!,
              ...(op.prompts ? { prompts: op.prompts } : {}),
              ...(op.box ? { box: op.box } : {}),
            };
          }
          latestView.selectionVersion += 1;
          latestView.segmentState = "ready";
          delete latestView.activeOperationId;
          delete latestView.lastError;
          latest.revision += 1;
          latest.compositionVersion += 1;
          latest.updatedAt = now;
        } else if (newCandidates.length && latestView.imageId === op.imageId) {
          // Stale viewRevision: append to cache without overwriting user's newer selection.
          latestView.candidates = [...latestView.candidates, ...newCandidates].slice(0, 48);
          latest.updatedAt = now;
        }

        await this.store.save("turntable-drafts", latest);
      });

      op.state = "completed";
      delete op.error;
      op.updatedAt = now;
      await this.store.save("turntable-ops", op);

      if (!finalMetricRecorded) {
        await this.metrics.recordFal({
          owner: op.owner,
          endpoint,
          operationId: op.operationId,
          providerRequestId: op.falRequestId,
          draftId: op.draftId,
          viewId: op.viewId ?? "",
          status: "succeeded",
          elapsedMs: Date.now() - started,
          billingUnits: result.billingUnits ?? null,
          costUsd: result.costUsd ?? null,
          notes: result.notes,
        });
      }
    } catch (error) {
      if (
        op.state === "submitting" &&
        !op.falRequestId &&
        error instanceof FalHttpError &&
        error.httpStatus >= 400 &&
        error.httpStatus < 500 &&
        error.httpStatus !== 408
      ) {
        op.submissionAttempted = false;
      }
      const pubErr = publicError(error);
      const now = new Date().toISOString();
      op.state = "failed";
      op.error = pubErr;
      op.updatedAt = now;
      await this.store.save("turntable-ops", op);

      await this.withDraftLock(op.draftId, async () => {
        try {
          const latest = await this.store.get<TurntableDraftRecord>("turntable-drafts", op.draftId);
          const latestView = latest.views.find(v => v.viewId === op.viewId);
          if (latestView && latestView.viewRevision === op.inputViewRevision && latestView.activeOperationId === op.operationId) {
            latestView.segmentState = "failed";
            latestView.needsAttention = true;
            latestView.attentionReason = "SEGMENT_FAILED";
            latestView.lastError = pubErr;
            delete latestView.activeOperationId;
            latest.revision += 1;
            latest.updatedAt = now;
            await this.store.save("turntable-drafts", latest);
          }
        } catch {
          // Draft may no longer exist.
        }
      });

      await this.metrics.recordFal({
        owner: op.owner,
        endpoint,
        operationId: op.operationId,
        providerRequestId: op.falRequestId,
        draftId: op.draftId,
        viewId: op.viewId ?? "",
        status: "failed",
        elapsedMs: Date.now() - started,
        notes: pubErr.code,
      });
    }
  }

  async getCandidateMaskFile(principal: string, draftId: string, viewId: string, candidateId: string): Promise<string> {
    const draft = await this.get(principal, draftId);
    const view = draft.views.find(v => v.viewId === validId(viewId));
    if (!view) throw new AppError("VIEW_NOT_FOUND", "未找到指定视图。", 404);
    const cand = view.candidates.find(c => c.candidateId === candidateId);
    if (!cand) throw new AppError("CANDIDATE_NOT_FOUND", "未找到指定候选蒙版。", 404);
    return this.store.path("turntable-drafts", draft.id, cand.maskFile);
  }

  async ensureViewPreview(
    principal: string,
    draftId: string,
    viewId: string,
    size: "full" | "thumb" = "full",
  ): Promise<string> {
    const dId = validId(draftId);
    const vId = validId(viewId);
    return this.withDraftLock(dId, async () => {
      const draft = await this.get(principal, dId);
      const view = draft.views.find(v => v.viewId === vId);
      if (!view) throw new AppError("VIEW_NOT_FOUND", "未找到指定视图。", 404);
      if (!view.selectedCandidateId) {
        throw new AppError("PREVIEW_NOT_READY", "该视图尚未确定选区蒙版，无法生成白底预览。", 409);
      }
      const selected = view.candidates.find(c => c.candidateId === view.selectedCandidateId);
      if (!selected) {
        throw new AppError("PREVIEW_NOT_READY", "选定的蒙版缓存不存在。", 409);
      }

      const fullFile = this.store.path("turntable-drafts", draft.id, `views/${view.viewId}/preview-full.png`);
      const thumbFile = this.store.path("turntable-drafts", draft.id, `views/${view.viewId}/preview-thumb.png`);
      const targetFile = size === "thumb" ? thumbFile : fullFile;

      const cacheFresh =
        view.previewCompositionVersion === draft.compositionVersion &&
        view.previewSelectionVersion === view.selectionVersion &&
        view.previewAlgoVersion === TURNTABLE_COMPOSE_ALGO_VERSION;
      if (cacheFresh) {
        try {
          await stat(targetFile);
          return targetFile;
        } catch {
          // Regenerate missing file.
        }
      }

      const groupInputs = draft.views
        .map(v => {
          const cand = v.selectedCandidateId ? v.candidates.find(c => c.candidateId === v.selectedCandidateId) : undefined;
          return cand ? { viewId: v.viewId, pixelBox: cand.pixelBox } : null;
        })
        .filter((x): x is { viewId: string; pixelBox: PixelBox } => !!x);

      const layout = solveGroupLayout(groupInputs.length ? groupInputs : [{ viewId: view.viewId, pixelBox: selected.pixelBox }]);
      const placement = layout.get(view.viewId)!;
      const sourceFile = this.store.path("images", view.imageId, "source.png");
      const maskFile = this.store.path("turntable-drafts", draft.id, selected.maskFile);

      await composeTurntableView({
        sourceFile,
        maskFile,
        placement,
        outputFull: fullFile,
        outputThumb: thumbFile,
      });

      view.previewCompositionVersion = draft.compositionVersion;
      view.previewSelectionVersion = view.selectionVersion;
      view.previewAlgoVersion = TURNTABLE_COMPOSE_ALGO_VERSION;
      await this.store.save("turntable-drafts", draft);
      return targetFile;
    });
  }
}

export function registerTurntableDraftRoutes(app: FastifyInstance, engine: TurntableDraftPipeline): void {
  app.post("/api/turntable-drafts", async (request, reply) => {
    const draft = await engine.create(request.principal, request.body);
    return reply.code(201).send(draftView(draft));
  });

  app.get("/api/turntable-drafts", async request => {
    const drafts = await engine.list(request.principal);
    return drafts.map(draftView);
  });

  app.get<{ Params: { id: string } }>("/api/turntable-drafts/:id", async request => {
    const draft = await engine.get(request.principal, request.params.id);
    return draftView(draft);
  });

  const handlePatch = async (
    request: { principal: string; params: { id: string }; body: unknown },
    reply: { code: (status: number) => { send: (payload: unknown) => unknown } },
  ) => {
    try {
      const updated = await engine.patch(request.principal, request.params.id, request.body);
      return reply.code(200).send(draftView(updated));
    } catch (error) {
      if (error instanceof RevisionConflictError) {
        return reply.code(409).send({ code: error.code, message: error.message, latestDraft: error.latestDraft });
      }
      throw error;
    }
  };

  app.patch<{ Params: { id: string } }>("/api/turntable-drafts/:id", async (request, reply) => handlePatch(request, reply));
  // Android minSdk 21 HttpURLConnection compatibility: POST + X-HTTP-Method-Override: PATCH
  app.post<{ Params: { id: string } }>("/api/turntable-drafts/:id", async (request, reply) => {
    const override = String(request.headers["x-http-method-override"] ?? "").trim().toUpperCase();
    if (override !== "PATCH") {
      throw new AppError("METHOD_NOT_ALLOWED", "此接口仅支持 PATCH 或携带 X-HTTP-Method-Override: PATCH 的 POST。", 405);
    }
    return handlePatch(request, reply);
  });

  app.post<{ Params: { id: string; viewId: string } }>("/api/turntable-drafts/:id/views/:viewId/segment", async (request, reply) => {
    try {
      const { op, reused } = await engine.segment(request.principal, request.params.id, request.params.viewId, request.body);
      const statusCode = reused && (op.state === "completed" || op.state === "failed") ? 200 : 202;
      return reply.code(statusCode).send({
        operationId: op.operationId,
        draftId: op.draftId,
        viewId: op.viewId,
        mode: op.mode,
        inputViewRevision: op.inputViewRevision,
        state: op.state,
        error: op.error ?? null,
        createdAt: op.createdAt,
      });
    } catch (error) {
      if (error instanceof RevisionConflictError) {
        return reply.code(409).send({ code: error.code, message: error.message, latestDraft: error.latestDraft });
      }
      throw error;
    }
  });

  app.get<{ Params: { id: string; viewId: string; candidateId: string } }>(
    "/api/turntable-drafts/:id/views/:viewId/candidates/:candidateId/mask",
    async (request, reply) => {
      const file = await engine.getCandidateMaskFile(
        request.principal,
        request.params.id,
        request.params.viewId,
        request.params.candidateId,
      );
      const size = (await stat(file)).size;
      return reply.type("image/png").header("Content-Length", size).send(createReadStream(file));
    },
  );

  app.get<{ Params: { id: string; viewId: string }; Querystring: { size?: string } }>(
    "/api/turntable-drafts/:id/views/:viewId/preview",
    async (request, reply) => {
      const size = request.query.size === "thumb" ? "thumb" : "full";
      const file = await engine.ensureViewPreview(request.principal, request.params.id, request.params.viewId, size);
      const bytes = (await stat(file)).size;
      return reply.type("image/png").header("Content-Length", bytes).send(createReadStream(file));
    },
  );
}
