import { downloadFile } from "./bria/client.js";
import { AppError } from "./errors.js";
import type { NormalizedBox, NormalizedPoint } from "./turntable-filter.js";

export type FalEndpoint = "fal-ai/sam2/image" | "fal-ai/sam2/auto-segment";

export interface FalPixelPoint {
  x: number;
  y: number;
  label: 0 | 1;
}

export interface FalPixelBox {
  x_min: number;
  y_min: number;
  x_max: number;
  y_max: number;
}

export interface FalQueueSubmission {
  requestId: string;
  statusUrl: string;
  responseUrl: string;
}

export interface FalQueueStatus {
  status: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED" | "FAILED";
}

export interface FalSegmentResult {
  maskUrls: string[];
  billingUnits?: number;
  costUsd?: number;
  notes?: string;
}

export interface FalGateway {
  submitPointBox(input: {
    imageUrl: string;
    prompts?: FalPixelPoint[];
    box?: FalPixelBox;
  }): Promise<FalQueueSubmission>;
  submitAutoSegment(input: { imageUrl: string }): Promise<FalQueueSubmission>;
  status(statusUrl: string): Promise<FalQueueStatus>;
  result(responseUrl: string): Promise<FalSegmentResult>;
  downloadMask(url: string, destFile: string): Promise<void>;
}

export interface FalConfig {
  client: FalGateway;
  concurrency: number;
  pollMs: number;
  timeoutMs: number;
}

const FAL_QUEUE_ORIGIN = "https://queue.fal.run";
const MAX_AUTO_MASKS = 32;
const MASK_MAX_BYTES = 50 * 1024 * 1024;

export class FalHttpError extends AppError {
  constructor(readonly httpStatus: number) {
    super(
      `FAL_HTTP_${httpStatus}`,
      `SAM 2 分割服务请求失败（HTTP ${httpStatus}），请检查服务端配置或稍后重试。`,
      502,
    );
  }
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function mapNormalizedPoint(point: NormalizedPoint, width: number, height: number): FalPixelPoint {
  return {
    x: Math.max(0, Math.min(width - 1, Math.round(clamp01(point.x) * (width - 1)))),
    y: Math.max(0, Math.min(height - 1, Math.round(clamp01(point.y) * (height - 1)))),
    label: point.label,
  };
}

export function mapNormalizedBox(box: NormalizedBox, width: number, height: number): FalPixelBox {
  const nx1 = clamp01(Math.min(box.xMin, box.xMax));
  const nx2 = clamp01(Math.max(box.xMin, box.xMax));
  const ny1 = clamp01(Math.min(box.yMin, box.yMax));
  const ny2 = clamp01(Math.max(box.yMin, box.yMax));

  const x_min = Math.max(0, Math.min(width - 1, Math.round(nx1 * (width - 1))));
  const x_max = Math.max(0, Math.min(width - 1, Math.round(nx2 * (width - 1))));
  const y_min = Math.max(0, Math.min(height - 1, Math.round(ny1 * (height - 1))));
  const y_max = Math.max(0, Math.min(height - 1, Math.round(ny2 * (height - 1))));

  if (x_max - x_min < 4 || y_max - y_min < 4) {
    throw new AppError("EMPTY_BOX", "框选区域过小（宽高须至少 4 像素），请重新框选商品。", 422);
  }
  return { x_min, y_min, x_max, y_max };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError("FAL_RESPONSE", "SAM 2 返回格式无法解析，请稍后重试。", 502);
  }
  return value as Record<string, unknown>;
}

function trustedFalQueueUrl(value: unknown, fallback: string): string {
  const raw = typeof value === "string" && value.trim() ? value.trim() : fallback;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AppError("FAL_RESPONSE", "SAM 2 队列状态地址无效。", 502);
  }
  if (parsed.origin !== FAL_QUEUE_ORIGIN) {
    throw new AppError("FAL_RESPONSE", "SAM 2 队列状态地址不在受信任域名内。", 502);
  }
  return parsed.href;
}

function parseOptionalNumber(value: string | null): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export class FalClient implements FalGateway {
  constructor(
    private readonly apiKey: string,
    private readonly transport: typeof fetch = fetch,
  ) {}

  private async requestJson(
    url: string,
    method: "GET" | "POST",
    body?: Record<string, unknown>,
  ): Promise<{ json: Record<string, unknown>; headers: Headers }> {
    try {
      const response = await this.transport(url, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(120000),
        headers: {
          Authorization: `Key ${this.apiKey}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) throw new FalHttpError(response.status);
      const json = asRecord(await response.json());
      return { json, headers: response.headers };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("FAL_CONNECTION", "SAM 2 分割服务连接中断，请稍后重试。", 502);
    }
  }

  private async submitQueue(endpoint: FalEndpoint, payload: Record<string, unknown>): Promise<FalQueueSubmission> {
    const { json } = await this.requestJson(`${FAL_QUEUE_ORIGIN}/${endpoint}`, "POST", payload);
    const requestId = typeof json.request_id === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(json.request_id)
      ? json.request_id
      : undefined;
    if (!requestId) {
      throw new AppError("FAL_RESPONSE", "SAM 2 未返回有效的队列请求编号。", 502);
    }
    // Note: fal queue status/response URLs use the top-level model path (fal-ai/sam2) or full endpoint path returned by fal.
    const fallbackStatus = `${FAL_QUEUE_ORIGIN}/${endpoint}/requests/${requestId}/status`;
    const fallbackResponse = `${FAL_QUEUE_ORIGIN}/${endpoint}/requests/${requestId}`;
    return {
      requestId,
      statusUrl: trustedFalQueueUrl(json.status_url, fallbackStatus),
      responseUrl: trustedFalQueueUrl(json.response_url, fallbackResponse),
    };
  }

  async submitPointBox(input: {
    imageUrl: string;
    prompts?: FalPixelPoint[];
    box?: FalPixelBox;
  }): Promise<FalQueueSubmission> {
    const payload: Record<string, unknown> = {
      image_url: input.imageUrl,
      apply_mask: false,
      output_format: "png",
    };
    if (input.prompts?.length) payload.prompts = input.prompts;
    if (input.box) payload.box_prompts = [input.box];
    return this.submitQueue("fal-ai/sam2/image", payload);
  }

  async submitAutoSegment(input: { imageUrl: string }): Promise<FalQueueSubmission> {
    return this.submitQueue("fal-ai/sam2/auto-segment", {
      image_url: input.imageUrl,
      output_format: "png",
    });
  }

  async status(statusUrl: string): Promise<FalQueueStatus> {
    const safeUrl = trustedFalQueueUrl(statusUrl, "");
    const { json } = await this.requestJson(safeUrl, "GET");
    const raw = String(json.status ?? "").toUpperCase();
    if (raw === "IN_QUEUE" || raw === "IN_PROGRESS" || raw === "COMPLETED") {
      return { status: raw };
    }
    if (raw === "FAILED" || raw === "ERROR") {
      return { status: "FAILED" };
    }
    throw new AppError("FAL_RESPONSE", "SAM 2 返回了无法识别的队列状态。", 502);
  }

  async result(responseUrl: string): Promise<FalSegmentResult> {
    const safeUrl = trustedFalQueueUrl(responseUrl, "");
    const { json, headers } = await this.requestJson(safeUrl, "GET");
    const maskUrls: string[] = [];

    if (Array.isArray(json.individual_masks)) {
      for (const entry of json.individual_masks.slice(0, MAX_AUTO_MASKS)) {
        if (entry && typeof entry === "object" && typeof (entry as { url?: unknown }).url === "string") {
          maskUrls.push((entry as { url: string }).url);
        }
      }
    } else if (json.image && typeof json.image === "object" && typeof (json.image as { url?: unknown }).url === "string") {
      maskUrls.push((json.image as { url: string }).url);
    }

    const billingUnits = parseOptionalNumber(headers.get("x-fal-billing-units"));
    const costUsd = parseOptionalNumber(headers.get("x-fal-cost-usd"));
    return {
      maskUrls,
      billingUnits,
      costUsd,
      notes: billingUnits !== undefined || costUsd !== undefined ? "headers_present" : undefined,
    };
  }

  async downloadMask(url: string, destFile: string): Promise<void> {
    try {
      await downloadFile(url, destFile, this.transport, MASK_MAX_BYTES, "SAM 2");
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("FAL_DOWNLOAD", "SAM 2 蒙版下载失败，请稍后重试。", 502);
    }
  }
}

export function falSettings(env: NodeJS.ProcessEnv): FalConfig | undefined {
  const key = env.FAL_API_KEY?.trim();
  if (!key) return undefined;
  if (/[\r\n\x00]/.test(key)) {
    throw new AppError("FAL_CONFIG", "FAL_API_KEY 格式无效。", 500);
  }
  const concurrencyRaw = env.FAL_SAM2_CONCURRENCY?.trim();
  const concurrency = concurrencyRaw ? Number(concurrencyRaw) : 3;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 6) {
    throw new AppError("FAL_CONFIG", "FAL_SAM2_CONCURRENCY 须为 1–6 的整数。", 500);
  }
  const pollRaw = env.FAL_POLL_MS?.trim();
  const pollMs = pollRaw ? Number(pollRaw) : 1500;
  if (!Number.isInteger(pollMs) || pollMs < 200 || pollMs > 60000) {
    throw new AppError("FAL_CONFIG", "FAL_POLL_MS 须为 200–60000 的整数。", 500);
  }
  const timeoutRaw = env.FAL_TIMEOUT_MS?.trim();
  const timeoutMs = timeoutRaw ? Number(timeoutRaw) : 180000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 5000 || timeoutMs > 1800000) {
    throw new AppError("FAL_CONFIG", "FAL_TIMEOUT_MS 须为 5000–1800000 的整数。", 500);
  }
  return {
    client: new FalClient(key),
    concurrency,
    pollMs,
    timeoutMs,
  };
}
