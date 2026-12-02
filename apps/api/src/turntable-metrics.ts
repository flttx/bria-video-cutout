import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

export interface FalMetricEntry {
  owner: string;
  endpoint: "fal-ai/sam2/image" | "fal-ai/sam2/auto-segment";
  operationId: string;
  providerRequestId?: string;
  draftId: string;
  viewId: string;
  status: "succeeded" | "failed";
  elapsedMs: number;
  billingUnits?: number | null;
  costUsd?: number | null;
  notes?: string;
}

export interface KlingFlashMetricEntry {
  owner: string;
  endpoint: "/omni-video/kling-4.0-flash";
  operationId: string;
  jobId: string;
  draftId: string;
  providerRequestId?: string;
  externalTaskId: string;
  status: "succeeded" | "failed";
  elapsedMs: number;
  outputDuration?: number | null;
  creditsUsed?: number | null;
  exportRoute?: "remux_strip_audio" | "transcode_h264" | "trim_loop_transcode_h264";
  trimmedFrames?: number | null;
  trimmedMs?: number | null;
  trimReason?: string | null;
  notes?: string;
}

function sanitizeToken(value: string | undefined, max = 120): string | undefined {
  if (!value) return undefined;
  return value.replace(/[\r\n\0\t]/g, "").slice(0, max);
}

export class TurntableMetrics {
  private readonly dir: string;
  constructor(dataRoot: string) {
    this.dir = join(dataRoot, "turntable-metrics");
  }

  private async append(record: Record<string, unknown>): Promise<void> {
    try {
      const now = new Date();
      const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
      await mkdir(this.dir, { recursive: true });
      await appendFile(
        join(this.dir, `${month}.jsonl`),
        JSON.stringify({ ts: now.toISOString(), ...record }) + "\n",
        { mode: 0o600 },
      );
    } catch {
      // Metrics must never break paid pipelines or leak paths.
      console.warn("TURNTABLE_METRICS_WRITE_SKIPPED");
    }
  }

  async recordFal(entry: FalMetricEntry): Promise<void> {
    await this.append({
      owner: sanitizeToken(entry.owner, 64),
      provider: "fal",
      endpoint: entry.endpoint,
      operationId: sanitizeToken(entry.operationId, 64),
      providerRequestId: sanitizeToken(entry.providerRequestId, 128) ?? null,
      draftId: sanitizeToken(entry.draftId, 64),
      viewId: sanitizeToken(entry.viewId, 64),
      status: entry.status,
      elapsedMs: Math.max(0, Math.round(entry.elapsedMs)),
      billingUnits: entry.billingUnits ?? null,
      costUsd: entry.costUsd ?? null,
      notes: sanitizeToken(entry.notes, 80) ?? null,
    });
  }

  async recordKlingFlash(entry: KlingFlashMetricEntry): Promise<void> {
    await this.append({
      owner: sanitizeToken(entry.owner, 64),
      provider: "kling",
      endpoint: entry.endpoint,
      operationId: sanitizeToken(entry.operationId, 64),
      jobId: sanitizeToken(entry.jobId, 64),
      draftId: sanitizeToken(entry.draftId, 64),
      providerRequestId: sanitizeToken(entry.providerRequestId, 128) ?? null,
      externalTaskId: sanitizeToken(entry.externalTaskId, 80),
      status: entry.status,
      elapsedMs: Math.max(0, Math.round(entry.elapsedMs)),
      outputDuration: entry.outputDuration ?? null,
      creditsUsed: entry.creditsUsed ?? null,
      exportRoute: entry.exportRoute ?? null,
      trimmedFrames: entry.trimmedFrames ?? null,
      trimmedMs: entry.trimmedMs ?? null,
      trimReason: sanitizeToken(entry.trimReason ?? undefined, 40) ?? null,
      notes: sanitizeToken(entry.notes, 80) ?? null,
    });
  }
}
