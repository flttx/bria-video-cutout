import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, apiUrl, patchApi, serverEnabled, uploadImageFile } from "./api";
import PortraitVideo from "./PortraitVideo";
import TurntableCanvas, { type CanvasBox, type CanvasPoint } from "./TurntableCanvas";

type ViewRole = "front" | "side1" | "back" | "side2" | "extra";

interface TurntableHealth {
  protocolVersion: number;
  enabled: boolean;
  capabilities: { sam2PointBox: boolean; sam2AutoSegment: boolean; klingFlash720p: boolean; localMaskRepair?: boolean };
  limits: { maxViews: number; minViewsForGeneration: number; recommendedViews: number; maxPointsPerRequest: number };
}

interface CandidateView {
  candidateId: string;
  repaired?: boolean;
  source: "point_box" | "auto";
  kind: "primary" | "sub" | "variant" | "background" | "fragment";
  areaRatio: number;
  bbox: { x: number; y: number; width: number; height: number };
  subCandidateIds: string[];
  variantOf: string | null;
  maskUrl: string;
}

interface DraftViewItem {
  viewId: string;
  imageId: string;
  role: ViewRole;
  viewRevision: number;
  selectionVersion: number;
  meta: { width: number; height: number };
  sourceUrl: string;
  segmentState: "idle" | "queued" | "processing" | "ready" | "failed";
  activeOperationId: string | null;
  lastError: { code: string; message: string } | null;
  needsAttention: boolean;
  attentionReason: string | null;
  selectedCandidateId: string | null;
  selectionPrompts: { mode: string; prompts?: CanvasPoint[]; box?: CanvasBox } | null;
  candidates: CandidateView[];
  previewUrl: string | null;
}

interface TurntableDraft {
  id: string;
  name: string;
  revision: number;
  compositionVersion: number;
  primaryViewId: string;
  startViewId: string;
  createdAt: string;
  updatedAt: string;
  warnings: { code: string; message: string }[];
  readyForGeneration: boolean;
  unresolvedViewIds: string[];
  views: DraftViewItem[];
}

interface TurntableJob {
  id: string;
  draftId: string;
  draftRevision: number;
  state: string;
  stage: string;
  providerStatus: string | null;
  lastCheckedAt: string | null;
  canResume: boolean;
  error: { code: string; message: string } | null;
  meta: { width: number; height: number; duration: number; codec: string; hasAudio: boolean; bytes: number } | null;
  createdAt: string;
  updatedAt: string;
  videoUrl: string | null;
}

const ROLE_LABELS: Record<ViewRole, string> = {
  front: "正面",
  side1: "侧面 1",
  back: "背面",
  side2: "侧面 2",
  extra: "补充视角",
};

const ATTENTION_LABELS: Record<string, string> = {
  MULTIPLE_OBJECTS: "检测到多个独立商品，请点击或左右切换选择目标候选，或在画布上框选。",
  NO_VALID_MASK: "未检测到有效商品蒙版，请直接在画布上框选或点选商品。",
  ONLY_FRAGMENTS: "仅检测到零碎局部区域，请在画布上框选完整商品。",
  TRUNCATED: "商品边缘疑似被画面截断，请检查预览或补拍完整视图。",
  MASK_DEFECTIVE: "这个视角的选区未通过质检。请检查主体有无断裂、成排白孔，脚下是否带入倒影。可切换干净候选，或重新框选、点选商品。",
  APPEARANCE_MISMATCH: "自动识别到的区域与主图商品外观差异较大，请切换正确候选或在画布上框选商品。",
  SEGMENT_FAILED: "该视图分割失败，可单独重试自动分割或手动框选。",
};

const KIND_LABELS: Record<CandidateView["kind"], string> = {
  primary: "整物主候选",
  variant: "轮廓变体",
  sub: "局部区域",
  fragment: "碎片",
  background: "背景",
};

const JOB_STATE_LABELS: Record<string, string> = {
  queued: "任务已排队，准备开始处理",
  composing: "1/4 · 正在统一公共画幅与纯白底参考图",
  submitting: "2/4 · 正在提交可灵 4.0 Flash",
  processing: "2/4 · 可灵 4.0 Flash 正在生成 360° 转台视频",
  downloading: "3/4 · 正在下载原始视频",
  exporting: "4/4 · 正在去音轨并校验 720×1280 H.264 规格",
  completed: "转台视频已完成",
  failed: "转台视频生成未完成",
};

function isJobActive(job: TurntableJob | null): boolean {
  return !!job && !["completed", "failed"].includes(job.state);
}

function detectRoleFromFilename(name: string): ViewRole | undefined {
  const lower = name.toLowerCase();
  if (/(^|[^a-z])front([^a-z]|$)|正面/.test(lower)) return "front";
  if (/(^|[^a-z])side1([^a-z]|$)|侧面1|右侧/.test(lower)) return "side1";
  if (/(^|[^a-z])back([^a-z]|$)|背面/.test(lower)) return "back";
  if (/(^|[^a-z])side2([^a-z]|$)|侧面2|左侧/.test(lower)) return "side2";
  return undefined;
}

const ROLE_ORDER: Record<ViewRole, number> = { front: 0, side1: 1, back: 2, side2: 3, extra: 4 };

function sortFilesByDetectedRole(files: File[]): { file: File; role?: ViewRole }[] {
  const tagged = files.map((file, index) => ({ file, role: detectRoleFromFilename(file.name), index }));
  if (!tagged.some(t => t.role !== undefined)) return tagged.map(({ file }) => ({ file }));
  return tagged
    .sort((a, b) => (a.role ? ROLE_ORDER[a.role] : 99) - (b.role ? ROLE_ORDER[b.role] : 99) || a.index - b.index)
    .map(({ file, role }) => ({ file, role }));
}

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, "0");
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-a${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}

export default function TurntableWorkspace() {
  const [health, setHealth] = useState<TurntableHealth | null>(null);
  const [serviceMessage, setServiceMessage] = useState("正在检查转台服务状态…");
  const [draft, setDraft] = useState<TurntableDraft | null>(null);
  const [draftHistory, setDraftHistory] = useState<TurntableDraft[]>([]);
  const [job, setJob] = useState<TurntableJob | null>(null);
  const [jobHistory, setJobHistory] = useState<TurntableJob[]>([]);
  const [activeViewId, setActiveViewId] = useState<string>("");
  const [draftNameInput, setDraftNameInput] = useState("商品转台");
  const [tool, setTool] = useState<"point" | "box">("box");
  const [pointsByView, setPointsByView] = useState<Record<string, CanvasPoint[]>>({});
  const [boxByView, setBoxByView] = useState<Record<string, CanvasBox | null>>({});
  const [uploading, setUploading] = useState(false);
  const [patching, setPatching] = useState(false);
  const [submittingJob, setSubmittingJob] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [zoomPreviewUrl, setZoomPreviewUrl] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const replaceTargetViewId = useRef<string | null>(null);
  const pendingJobOpId = useRef<string | null>(null);
  const alive = useRef(true);

  const sam2Ready = !!health?.capabilities.sam2PointBox && !!health?.capabilities.sam2AutoSegment;
  const flashReady = !!health?.capabilities.klingFlash720p;
  const activeView = useMemo(
    () => draft?.views.find(v => v.viewId === activeViewId) ?? draft?.views[0] ?? null,
    [draft, activeViewId],
  );
  const anySegmenting = !!draft?.views.some(v => v.segmentState === "queued" || v.segmentState === "processing");

  useEffect(() => {
    alive.current = true;
    if (!serverEnabled) {
      setServiceMessage("360° 转台视频需要服务器处理模式。");
      return;
    }
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await api<{ turntable?: TurntableHealth }>(
          "/api/health",
          undefined,
          AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        );
        if (controller.signal.aborted) return;
        const t = res.turntable ?? null;
        setHealth(t);
        if (!t) {
          setServiceMessage("当前后端版本不支持 360° 转台接口，请升级服务端。");
          return;
        }
        if (!t.capabilities.sam2PointBox && !t.capabilities.klingFlash720p) {
          setServiceMessage("服务端尚未配置 FAL_API_KEY 与 KLING_FLASH_ENABLED，当前仅支持只读查看历史记录。");
        } else if (!t.capabilities.sam2PointBox) {
          setServiceMessage("服务端尚未配置 FAL_API_KEY，暂无法执行 SAM 2 分割。");
        } else if (!t.capabilities.klingFlash720p) {
          setServiceMessage("SAM 2 分割已就绪；服务端尚未开启 KLING_FLASH_ENABLED，可先预览白底效果。");
        } else {
          setServiceMessage("");
        }
        const [drafts, jobs] = await Promise.all([
          api<TurntableDraft[]>("/api/turntable-drafts", undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])),
          api<TurntableJob[]>("/api/turntable-jobs", undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])),
        ]);
        if (controller.signal.aborted) return;
        setDraftHistory(drafts);
        setJobHistory(jobs);
      } catch {
        if (!controller.signal.aborted) setServiceMessage("无法连接服务端转台接口，请检查网络或服务状态。");
      }
    })();
    return () => {
      alive.current = false;
      controller.abort();
    };
  }, []);

  // Poll draft while any view is queued/processing segmentation.
  useEffect(() => {
    if (!draft || !anySegmenting) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const latest = await api<TurntableDraft>(
          `/api/turntable-drafts/${draft!.id}`,
          undefined,
          AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        );
        if (controller.signal.aborted) return;
        setDraft(latest);
        setDraftHistory(prev => [latest, ...prev.filter(d => d.id !== latest.id)].slice(0, 20));
        if (!latest.views.some(v => v.segmentState === "queued" || v.segmentState === "processing")) return;
      } catch {
        // Retry quietly on transient network hiccup.
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 1200);
    }
    timer = setTimeout(() => void poll(), 900);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [draft?.id, anySegmenting]);

  // Poll active turntable video job.
  useEffect(() => {
    if (!isJobActive(job)) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const latest = await api<TurntableJob>(
          `/api/turntable-jobs/${job!.id}`,
          undefined,
          AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        );
        if (controller.signal.aborted) return;
        setJob(latest);
        setJobHistory(prev => [latest, ...prev.filter(j => j.id !== latest.id)].slice(0, 20));
        if (!isJobActive(latest)) return;
      } catch {
        if (!controller.signal.aborted) setError("转台视频状态查询中断，正在重连；服务端仍在后台处理。");
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 2000);
    }
    timer = setTimeout(() => void poll(), 1200);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [job?.id, job?.state]);

  function applyDraft(next: TurntableDraft, selectViewId?: string) {
    setDraft(next);
    setDraftNameInput(next.name);
    setDraftHistory(prev => [next, ...prev.filter(d => d.id !== next.id)].slice(0, 20));
    const targetId = selectViewId && next.views.some(v => v.viewId === selectViewId)
      ? selectViewId
      : next.views.some(v => v.viewId === activeViewId)
        ? activeViewId
        : next.views[0]?.viewId ?? "";
    setActiveViewId(targetId);
  }

  function handleConflict(err: unknown): boolean {
    if (err instanceof ApiError && err.status === 409 && err.data && typeof err.data === "object" && "latestDraft" in err.data) {
      const latest = (err.data as { latestDraft: TurntableDraft }).latestDraft;
      applyDraft(latest);
      setNotice("草稿已同步到最新版本，请确认后再次操作。");
      return true;
    }
    return false;
  }

  async function onUploadFiles(files: FileList | null) {
    if (!files?.length || uploading || !serverEnabled) return;
    setError("");
    setNotice("");
    const maxViews = health?.limits.maxViews ?? 8;
    const existingCount = draft?.views.length ?? 0;
    const list = Array.from(files);
    if (existingCount + list.length > maxViews) {
      setError(`单个转台草稿最多支持 ${maxViews} 张视图，当前已有 ${existingCount} 张。`);
      return;
    }
    for (const file of list) {
      if (!/\.(png|jpe?g)$/i.test(file.name) || !file.size || file.size > 20 * 1024 * 1024) {
        setError(`文件 ${file.name} 不符合要求：仅支持不超过 20 MiB 的 PNG 或 JPG 静态图。`);
        return;
      }
    }

    setUploading(true);
    try {
      const ordered = sortFilesByDetectedRole(list);
      const uploadedViews: { imageId: string; role?: ViewRole }[] = [];
      for (const item of ordered) {
        const res = await uploadImageFile<{ id: string }>(item.file);
        if (!alive.current) return;
        uploadedViews.push({ imageId: res.id, ...(item.role ? { role: item.role } : {}) });
      }
      if (!draft) {
        const created = await api<TurntableDraft>("/api/turntable-drafts", {
          name: draftNameInput.trim() || "商品转台",
          views: uploadedViews,
          primaryViewIndex: 0,
          startViewIndex: 0,
        });
        if (!alive.current) return;
        applyDraft(created, created.views[0]?.viewId);
        setNotice(`已创建草稿，共导入 ${created.views.length} 张视图。`);
      } else {
        const updated = await patchApi<TurntableDraft>(`/api/turntable-drafts/${draft.id}`, {
          expectedRevision: draft.revision,
          addViews: uploadedViews,
        });
        if (!alive.current) return;
        applyDraft(updated);
        setNotice(`已追加 ${uploadedViews.length} 张视图。`);
      }
    } catch (err) {
      if (!alive.current) return;
      if (!handleConflict(err)) setError(err instanceof Error ? err.message : "上传视图失败。");
    } finally {
      if (alive.current) setUploading(false);
    }
  }

  async function runPatch(payload: Record<string, unknown>, successMsg?: string) {
    if (!draft || patching) return;
    setPatching(true);
    setError("");
    setNotice("");
    try {
      const updated = await patchApi<TurntableDraft>(`/api/turntable-drafts/${draft.id}`, {
        expectedRevision: draft.revision,
        ...payload,
      });
      if (!alive.current) return;
      applyDraft(updated);
      if (successMsg) setNotice(successMsg);
      return updated;
    } catch (err) {
      if (!alive.current) return;
      if (!handleConflict(err)) setError(err instanceof Error ? err.message : "更新草稿失败。");
    } finally {
      if (alive.current) setPatching(false);
    }
  }

  async function repairSelectedMasks() {
    if (!draft) return;
    const selected = draft.views.filter(v => v.segmentState === "ready" && v.selectedCandidateId);
    if (!selected.length) return;
    const updated = await runPatch({ repairSelectedMasks: selected.map(v => v.viewId) });
    if (!updated) return;
    const changed = updated.views.filter(v => selected.some(old => old.viewId === v.viewId && old.selectedCandidateId !== v.selectedCandidateId)
      && v.candidates.some(c => c.candidateId === v.selectedCandidateId && c.repaired));
    const remaining = updated.views.filter(v => v.attentionReason === "MASK_DEFECTIVE");
    setNotice(changed.length ? `已修复 ${changed.length} 个视角，白底预览已更新。` : "检查完成，选区没有变化。");
    if (remaining.length) setError(`还有 ${remaining.length} 个视角需要重新选区或切换候选。`);
    const focus = remaining[0] ?? changed[0];
    if (focus) setActiveViewId(focus.viewId);
  }

  async function onReplaceFile(file: File | null) {
    const viewId = replaceTargetViewId.current;
    replaceTargetViewId.current = null;
    if (!file || !viewId || !draft) return;
    setUploading(true);
    setError("");
    try {
      const uploaded = await uploadImageFile<{ id: string }>(file);
      if (!alive.current) return;
      await runPatch({ replaceViews: [{ viewId, imageId: uploaded.id }] }, "已替换该视角图片，请重新分割。");
      setPointsByView(prev => ({ ...prev, [viewId]: [] }));
      setBoxByView(prev => ({ ...prev, [viewId]: null }));
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : "替换图片失败。");
    } finally {
      if (alive.current) setUploading(false);
    }
  }

  async function segmentActiveView() {
    if (!draft || !activeView || !sam2Ready) return;
    const pts = pointsByView[activeView.viewId] ?? [];
    const bx = boxByView[activeView.viewId] ?? null;
    const mode: "point" | "box" = pts.some(p => p.label === 1) ? "point" : "box";
    if (mode === "box" && !bx) {
      setError("请先在画布上框选商品，或点击商品主体。");
      return;
    }
    setError("");
    setNotice("");
    try {
      await api(`/api/turntable-drafts/${draft.id}/views/${activeView.viewId}/segment`, {
        mode,
        imageId: activeView.imageId,
        viewRevision: activeView.viewRevision,
        operationId: makeUuid(),
        ...(pts.length ? { prompts: pts } : {}),
        ...(bx ? { box: bx } : {}),
      });
      if (!alive.current) return;
      const refreshed = await api<TurntableDraft>(`/api/turntable-drafts/${draft.id}`);
      if (alive.current) {
        applyDraft(refreshed, activeView.viewId);
      }
    } catch (err) {
      if (!alive.current) return;
      if (!handleConflict(err)) setError(err instanceof Error ? err.message : "提交选区分割失败。");
    }
  }

  async function autoSegmentViews(targetViews: DraftViewItem[], guideFromPrimary = true) {
    if (!draft || !sam2Ready || !targetViews.length) return;
    setError("");
    setNotice("");
    try {
      await Promise.all(
        targetViews.map(v =>
          api(`/api/turntable-drafts/${draft.id}/views/${v.viewId}/segment`, {
            mode: "auto",
            guideFromPrimary,
            imageId: v.imageId,
            viewRevision: v.viewRevision,
            operationId: makeUuid(),
          }),
        ),
      );
      if (!alive.current) return;
      const refreshed = await api<TurntableDraft>(`/api/turntable-drafts/${draft.id}`);
      if (alive.current) {
        applyDraft(refreshed);
        setNotice(`已自动并行分割其余 ${targetViews.length} 张视角，正常无需逐张确认。`);
      }
    } catch (err) {
      if (!alive.current) return;
      if (!handleConflict(err)) setError(err instanceof Error ? err.message : "触发补图自动分割失败。");
    }
  }

  async function submitFlashJob() {
    if (!draft || !flashReady || !draft.readyForGeneration || submittingJob) return;
    setSubmittingJob(true);
    setError("");
    setNotice("");
    const opId = pendingJobOpId.current ?? makeUuid();
    pendingJobOpId.current = opId;
    try {
      const created = await api<TurntableJob>("/api/turntable-jobs", {
        draftId: draft.id,
        revision: draft.revision,
        operationId: opId,
      });
      if (!alive.current) return;
      pendingJobOpId.current = null;
      setJob(created);
      setJobHistory(prev => [created, ...prev.filter(j => j.id !== created.id)].slice(0, 20));
      setNotice("已冻结当前整组白底构图快照并提交转台视频任务。");
    } catch (err) {
      if (!alive.current) return;
      if (err instanceof ApiError && err.code === "UNRESOLVED_VIEWS") {
        const response = err.data as { latestDraft?: TurntableDraft; unresolvedViews?: { viewId: string; reason: string }[] } | null;
        const latest = response?.latestDraft;
        if (latest?.id === draft.id) {
          applyDraft(latest, latest.unresolvedViewIds[0] ?? response?.unresolvedViews?.[0]?.viewId);
          if (latest.readyForGeneration && response?.unresolvedViews?.some(v => v.reason === "MASK_REPAIRED_REVIEW")) {
            setNotice(err.message);
            pendingJobOpId.current = null;
            return;
          }
        }
      }
      if (!handleConflict(err)) setError(err instanceof Error ? err.message : "提交转台视频任务失败。");
      pendingJobOpId.current = null;
    } finally {
      if (alive.current) setSubmittingJob(false);
    }
  }

  async function resumeJob() {
    if (!job || !job.canResume || submittingJob) return;
    setSubmittingJob(true);
    setError("");
    try {
      const resumed = await api<TurntableJob>(`/api/turntable-jobs/${job.id}/resume`, {});
      if (!alive.current) return;
      setJob(resumed);
      setJobHistory(prev => [resumed, ...prev.filter(j => j.id !== resumed.id)].slice(0, 20));
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : "恢复转台视频任务失败。");
    } finally {
      if (alive.current) setSubmittingJob(false);
    }
  }

  const currentPoints = activeView ? (pointsByView[activeView.viewId] ?? []) : [];
  const currentBox = activeView ? (boxByView[activeView.viewId] ?? null) : null;
  const activeSelectedCandidate = activeView?.candidates.find(c => c.candidateId === activeView.selectedCandidateId) ?? null;
  const pendingAutoViews = draft ? draft.views.filter(v => v.viewId !== activeView?.viewId && (v.segmentState === "idle" || v.segmentState === "failed")) : [];

  const jobStatusText = job
    ? job.state === "processing"
      ? job.providerStatus === "submitted"
        ? "2/4 · 可灵平台排队中，等待开始生成"
        : JOB_STATE_LABELS.processing
      : JOB_STATE_LABELS[job.state] ?? job.state
    : "";

  return (
    <section className="turntable-workspace" aria-label="360° 转台视频工作台">
      <div className="image-white-heading">
        <div>
          <h2>360° 转台视频（SAM 2 + 可灵 4.0 Flash）</h2>
          <p className="helper">多角度商品图 → 逐张框选或点选商品主体（按需可选自动分割） → 统一纯白底参考图 → 720×1280 6 秒无音轨 MP4。</p>
        </div>
        <div className="turntable-top-actions">
          <button
            type="button"
            className="primary-button"
            disabled={!serverEnabled || uploading || (draft?.views.length ?? 0) >= (health?.limits.maxViews ?? 8)}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? "正在上传…" : draft ? "追加视角图" : "选择多角度商品图"}
          </button>
          {draft && (
            <button
              type="button"
              className="outline-button"
              disabled={uploading || patching}
              onClick={() => {
                setDraft(null);
                setActiveViewId("");
                setPointsByView({});
                setBoxByView({});
                setError("");
                setNotice("");
                setDraftNameInput("商品转台");
              }}
            >
              新建草稿
            </button>
          )}
        </div>
      </div>

      <input
        ref={fileInputRef}
        hidden
        type="file"
        multiple
        accept=".png,.jpg,.jpeg,image/png,image/jpeg"
        aria-label="选择多角度商品图片"
        onChange={e => {
          void onUploadFiles(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={replaceInputRef}
        hidden
        type="file"
        accept=".png,.jpg,.jpeg,image/png,image/jpeg"
        aria-label="替换单张视角图片"
        onChange={e => {
          const f = e.target.files?.[0] ?? null;
          e.target.value = "";
          void onReplaceFile(f);
        }}
      />

      {serviceMessage && <p className="helper" role="status">{serviceMessage}</p>}
      {error && <p className="error-text" role="alert">{error}</p>}
      {notice && <p className="helper turntable-notice" role="status">{notice}</p>}

      {!draft ? (
        <div className="turntable-empty-card">
          <button
            type="button"
            className="image-white-drop"
            disabled={!serverEnabled || uploading}
            onClick={() => fileInputRef.current?.click()}
          >
            <strong>选择 2–8 张不同角度商品图（推荐 4 张：正面、侧面 1、背面、侧面 2）</strong>
            <span>PNG / JPG · 单张不超过 20 MiB · 宽高 ≥ 300px · 支持单图先保存草稿</span>
          </button>
        </div>
      ) : (
        <div className="turntable-grid">
          <div className="turntable-left">
            <div className="turntable-card">
              <div className="turntable-card-head">
                <div className="turntable-name-row">
                  <input
                    aria-label="草稿名称"
                    type="text"
                    value={draftNameInput}
                    onChange={e => setDraftNameInput(e.target.value)}
                  />
                  <button
                    type="button"
                    className="outline-button"
                    disabled={patching || draftNameInput.trim() === draft.name}
                    onClick={() => void runPatch({ name: draftNameInput }, "草稿名称已更新。")}
                  >
                    保存名称
                  </button>
                </div>
                <span className="stage-pill">草稿 v{draft.revision} · {draft.views.length} 视角</span>
              </div>

              {draft.warnings.map(w => (
                <p key={w.code} className="helper turntable-warning" role="status">{w.message}</p>
              ))}

              <div className="turntable-view-strip" role="list" aria-label="视角列表">
                {draft.views.map((v, idx) => (
                  <div
                    key={v.viewId}
                    role="listitem"
                    className={`turntable-view-chip${v.viewId === activeView?.viewId ? " active" : ""}${v.needsAttention ? " needs-attention" : ""}`}
                  >
                    <button
                      type="button"
                      className="turntable-view-select"
                      onClick={() => setActiveViewId(v.viewId)}
                    >
                      <img src={apiUrl(v.sourceUrl)} alt={`${ROLE_LABELS[v.role]}缩略图`} />
                      <div className="turntable-view-meta">
                        <strong>
                          {idx + 1}. {ROLE_LABELS[v.role]}
                          {draft.startViewId === v.viewId ? " · 起始" : ""}
                        </strong>
                        <small>
                          {v.segmentState === "queued" || v.segmentState === "processing"
                            ? "分割中…"
                            : v.needsAttention
                              ? "待修正"
                              : v.segmentState === "ready" && v.selectedCandidateId
                                ? "已就绪"
                                : "待分割"}
                        </small>
                      </div>
                    </button>
                    <div className="turntable-view-ops">
                      <select
                        aria-label={`视角 ${idx + 1} 角色`}
                        value={v.role}
                        disabled={patching}
                        onChange={e => void runPatch({ viewRoles: [{ viewId: v.viewId, role: e.target.value }] })}
                      >
                        {(Object.keys(ROLE_LABELS) as ViewRole[]).map(r => (
                          <option key={r} value={r}>{ROLE_LABELS[r]}</option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="outline-button"
                        disabled={patching || idx === 0}
                        aria-label="左移视角"
                        onClick={() => {
                          const ids = draft.views.map(x => x.viewId);
                          [ids[idx - 1], ids[idx]] = [ids[idx]!, ids[idx - 1]!];
                          void runPatch({ order: ids });
                        }}
                      >
                        ←
                      </button>
                      <button
                        type="button"
                        className="outline-button"
                        disabled={patching || idx === draft.views.length - 1}
                        aria-label="右移视角"
                        onClick={() => {
                          const ids = draft.views.map(x => x.viewId);
                          [ids[idx], ids[idx + 1]] = [ids[idx + 1]!, ids[idx]!];
                          void runPatch({ order: ids });
                        }}
                      >
                        →
                      </button>
                      <button
                        type="button"
                        className="outline-button"
                        disabled={patching || draft.startViewId === v.viewId}
                        onClick={() => void runPatch({ startViewId: v.viewId }, "已设为转台起始正面。")}
                      >
                        设起始
                      </button>
                      <button
                        type="button"
                        className="outline-button"
                        disabled={uploading || patching}
                        onClick={() => {
                          replaceTargetViewId.current = v.viewId;
                          replaceInputRef.current?.click();
                        }}
                      >
                        替换
                      </button>
                      {draft.views.length > 1 && (
                        <button
                          type="button"
                          className="outline-button"
                          disabled={patching}
                          onClick={() => void runPatch({ removeViewIds: [v.viewId] }, "已移除该视角。")}
                        >
                          删除
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {activeView && (
              <div className="turntable-card">
                <div className="turntable-card-head">
                  <h3>选区分割 · {ROLE_LABELS[activeView.role]}</h3>
                  <div className="turntable-tool-bar">
                    <button
                      type="button"
                      className={`outline-button${tool === "box" ? " active-tool" : ""}`}
                      onClick={() => setTool("box")}
                    >
                      框选商品
                    </button>
                    <button
                      type="button"
                      className={`outline-button${tool === "point" ? " active-tool" : ""}`}
                      onClick={() => setTool("point")}
                    >
                      点选商品
                    </button>
                    <button
                      type="button"
                      className="outline-button"
                      disabled={!currentPoints.length && !currentBox}
                      onClick={() => {
                        if (currentPoints.length) {
                          setPointsByView(prev => ({ ...prev, [activeView.viewId]: currentPoints.slice(0, -1) }));
                        } else {
                          setBoxByView(prev => ({ ...prev, [activeView.viewId]: null }));
                        }
                      }}
                    >
                      撤销
                    </button>
                    <button
                      type="button"
                      className="outline-button"
                      disabled={!currentPoints.length && !currentBox}
                      onClick={() => {
                        setPointsByView(prev => ({ ...prev, [activeView.viewId]: [] }));
                        setBoxByView(prev => ({ ...prev, [activeView.viewId]: null }));
                      }}
                    >
                      清空
                    </button>
                  </div>
                </div>

                {activeView.needsAttention && (
                  <p className="error-text" role="alert">
                    {ATTENTION_LABELS[activeView.attentionReason ?? ""] ?? activeView.lastError?.message ?? "该视图需要人工确认选区。"}
                  </p>
                )}

                <TurntableCanvas
                  sourceUrl={activeView.sourceUrl}
                  maskUrl={activeSelectedCandidate?.maskUrl ?? null}
                  meta={activeView.meta}
                  tool={tool}
                  points={currentPoints}
                  box={currentBox}
                  disabled={!sam2Ready || activeView.segmentState === "queued" || activeView.segmentState === "processing"}
                  onAddPoint={pt => setPointsByView(prev => ({ ...prev, [activeView.viewId]: [...(prev[activeView.viewId] ?? []), pt] }))}
                  onChangeBox={bx => setBoxByView(prev => ({ ...prev, [activeView.viewId]: bx }))}
                />

                <div className="turntable-selection-summary">
                  <span className="helper">
                    {!currentBox && currentPoints.length === 0
                      ? "直接在画布上框选或点击商品主体即可"
                      : `当前标注：${currentBox ? "已框选外框" : ""}${currentBox && currentPoints.length ? " · " : ""}${currentPoints.length ? `已点选 ${currentPoints.length} 处` : ""}`}
                  </span>
                </div>

                <div className="turntable-action-row">
                  <button
                    type="button"
                    className="primary-button"
                    disabled={!sam2Ready || activeView.segmentState === "queued" || activeView.segmentState === "processing"}
                    onClick={() => void segmentActiveView()}
                  >
                    {activeView.segmentState === "queued" || activeView.segmentState === "processing"
                      ? "正在分割…"
                      : "确认选区并分割"}
                  </button>
                  <button
                    type="button"
                    className="outline-button"
                    disabled={!sam2Ready || activeView.segmentState === "queued" || activeView.segmentState === "processing"}
                    onClick={() => void autoSegmentViews([activeView], activeView.viewId !== draft.primaryViewId)}
                  >
                    本图自动分割
                  </button>
                  {pendingAutoViews.length > 0 && activeView.segmentState === "ready" && (
                    <button
                      type="button"
                      className="outline-button"
                      disabled={!sam2Ready}
                      onClick={() => void autoSegmentViews(pendingAutoViews, true)}
                    >
                      补分割其余 {pendingAutoViews.length} 张
                    </button>
                  )}
                </div>

                {activeView.candidates.length > 0 && (
                  <div className="turntable-candidates">
                    <span className="section-label">缓存候选蒙版（切换零额外费用）</span>
                    <div className="turntable-candidate-list">
                      {activeView.candidates
                        .filter(c => c.kind !== "background")
                        .map((cand, i) => (
                          <button
                            key={cand.candidateId}
                            type="button"
                            className={`outline-button${activeView.selectedCandidateId === cand.candidateId ? " active-tool" : ""}`}
                            disabled={patching}
                            onClick={() =>
                              void runPatch(
                                { selectCandidates: [{ viewId: activeView.viewId, candidateId: cand.candidateId }] },
                                "已切换本地缓存选区（未重新调用 SAM 2）。",
                              )
                            }
                          >
                            #{i + 1} {cand.repaired ? "已修复选区" : KIND_LABELS[cand.kind]} · {(cand.areaRatio * 100).toFixed(1)}%
                          </button>
                        ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="turntable-card">
              <div className="turntable-card-head">
                <h3>整组纯白底参考图预览（720 × 1280 公共画幅，地面投影由可灵生成）</h3>
                {health?.capabilities.localMaskRepair && draft.views.some(v => v.selectedCandidateId) && (
                  <button type="button" className="outline-button" disabled={patching || anySegmenting || submittingJob}
                    onClick={() => void repairSelectedMasks()}>修复整组选区</button>
                )}
              </div>
              <div className="turntable-preview-grid">
                {draft.views.map(v => (
                  <figure key={v.viewId} className="turntable-preview-tile">
                    <div className="turntable-preview-frame">
                      {v.previewUrl ? (
                        <button
                          type="button"
                          className="turntable-preview-button"
                          onClick={() => setZoomPreviewUrl(apiUrl(`${v.previewUrl}&size=full`))}
                        >
                          <img src={apiUrl(`${v.previewUrl}&size=thumb`)} alt={`${ROLE_LABELS[v.role]}白底预览`} />
                        </button>
                      ) : (
                        <span className="helper">{v.needsAttention ? "待修正选区" : "分割完成后生成"}</span>
                      )}
                    </div>
                    <figcaption>
                      {ROLE_LABELS[v.role]}
                      {draft.startViewId === v.viewId ? "（起始）" : ""}
                    </figcaption>
                  </figure>
                ))}
              </div>
            </div>
          </div>

          <aside className="turntable-right">
            <div className="turntable-card">
              <h3>转台视频结果</h3>
              {job?.videoUrl ? (
                <PortraitVideo
                  key={job.videoUrl}
                  src={apiUrl(job.videoUrl)}
                  downloadUrl={`${apiUrl(job.videoUrl)}?download=1`}
                  label="360° 转台视频"
                />
              ) : (
                <div className="portrait-video-stage">
                  <p>
                    {submittingJob
                      ? "正在提交转台任务…"
                      : job
                        ? jobStatusText
                        : "确认整组白底预览无误后，点击下方按钮生成 360° 转台视频"}
                  </p>
                </div>
              )}

              <div className="turntable-job-actions">
                <button
                  type="button"
                  className="primary-button"
                  disabled={!flashReady || !draft.readyForGeneration || submittingJob || isJobActive(job)}
                  onClick={() => void submitFlashJob()}
                >
                  {submittingJob
                    ? "正在提交…"
                    : isJobActive(job)
                      ? "转台视频处理中…"
                      : "确认并生成 360° 转台视频"}
                </button>
                {job?.state === "failed" && job.canResume && (
                  <button
                    type="button"
                    className="outline-button"
                    disabled={submittingJob}
                    onClick={() => void resumeJob()}
                  >
                    {job.error?.code === "KLING_HTTP_429" ? "重新提交原任务（可能产生费用）" : "恢复查询/导出原任务"}
                  </button>
                )}
              </div>

              {job && <p className="helper" role="status">{jobStatusText}</p>}
              {job?.lastCheckedAt && (
                <p className="helper">最近确认平台状态：{new Date(job.lastCheckedAt).toLocaleString("zh-CN", { hour12: false })}</p>
              )}
              {job?.error && <p className="error-text" role="alert">{job.error.message}</p>}
              {job?.meta && (
                <p className="helper">
                  {job.meta.width} × {job.meta.height} · {job.meta.duration} 秒 · {job.meta.codec.toUpperCase()} · 无音轨 ·{" "}
                  {(job.meta.bytes / 1024 / 1024).toFixed(2)} MiB
                </p>
              )}
              <p className="helper">
                规格：9:16 竖屏 · 720×1280 · 6 秒 · SDR · 无音轨 H.264 MP4。提交后自动冻结当前快照，修改草稿不影响进行中的任务。
              </p>
            </div>
          </aside>
        </div>
      )}

      {!!draftHistory.length && (
        <details className="image-white-history">
          <summary>最近转台草稿（{draftHistory.length}）</summary>
          <ul>
            {draftHistory.map(item => (
              <li key={item.id}>
                <button
                  type="button"
                  className="outline-button"
                  onClick={() => {
                    applyDraft(item, item.views[0]?.viewId);
                    setError("");
                    setNotice("已加载历史草稿（只读恢复，未发起计费请求）。");
                  }}
                >
                  <span>{item.name}（{item.views.length} 图 · v{item.revision}）</span>
                  <small>{item.readyForGeneration ? "可生成" : "待补图/选区"}</small>
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}

      {!!jobHistory.length && (
        <details className="image-white-history">
          <summary>最近转台视频（{jobHistory.length}）</summary>
          <ul>
            {jobHistory.map(item => (
              <li key={item.id}>
                <button
                  type="button"
                  className="outline-button"
                  onClick={() => {
                    setJob(item);
                    setError("");
                  }}
                >
                  <span>任务 {item.id.slice(0, 8)}</span>
                  <small>{JOB_STATE_LABELS[item.state] ?? item.state}</small>
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}

      {zoomPreviewUrl && (
        <div className="turntable-zoom-backdrop" role="dialog" aria-modal="true" aria-label="白底大图预览" onClick={() => setZoomPreviewUrl(null)}>
          <div className="turntable-zoom-dialog" onClick={e => e.stopPropagation()}>
            <div className="history-preview-heading">
              <h2>纯白底参考大图（720 × 1280）</h2>
              <button type="button" className="outline-button" onClick={() => setZoomPreviewUrl(null)}>关闭</button>
            </div>
            <img src={zoomPreviewUrl} alt="纯白底参考大图" />
          </div>
        </div>
      )}
    </section>
  );
}
