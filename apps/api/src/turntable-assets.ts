import type { FastifyInstance } from "fastify";
import { createHmac, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { AppError } from "./errors.js";
import { ID_PATTERN } from "./model.js";
import type { Store } from "./store.js";

export type TurntableAssetMode = "inline" | "signed_url";

export interface TurntableAssetConfig {
  mode: TurntableAssetMode;
  publicBaseUrl?: string;
  signingSecret?: string;
  ttlSeconds?: number;
}

export interface SignedAssetPayload {
  kind: "image-source" | "job-input";
  owner: string;
  id: string;
  file: string;
  exp: number;
}

export function turntableAssetSettings(env: NodeJS.ProcessEnv): TurntableAssetConfig {
  const rawMode = env.TURNTABLE_ASSET_MODE?.trim() || "inline";
  if (rawMode !== "inline" && rawMode !== "signed_url") {
    throw new AppError("TURNTABLE_ASSET_CONFIG", "TURNTABLE_ASSET_MODE 仅支持 inline 或 signed_url。", 500);
  }
  if (rawMode === "inline") return { mode: "inline" };

  const baseRaw = env.PUBLIC_ASSET_BASE_URL?.trim() || "";
  const secret = env.ASSET_SIGNING_SECRET?.trim() || "";
  if (!baseRaw || !secret || secret.length < 32 || /[\r\n\x00]/.test(secret)) {
    throw new AppError("TURNTABLE_ASSET_CONFIG", "signed_url 模式必须配置 PUBLIC_ASSET_BASE_URL 与至少 32 字符的 ASSET_SIGNING_SECRET。", 500);
  }
  let parsed: URL;
  try {
    parsed = new URL(baseRaw);
  } catch {
    throw new AppError("TURNTABLE_ASSET_CONFIG", "PUBLIC_ASSET_BASE_URL 格式无效。", 500);
  }
  const loopback = parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !loopback) {
    throw new AppError("TURNTABLE_ASSET_CONFIG", "PUBLIC_ASSET_BASE_URL 必须使用 HTTPS（本地回环除外）。", 500);
  }
  return {
    mode: "signed_url",
    publicBaseUrl: baseRaw.replace(/\/+$/, ""),
    signingSecret: secret,
    ttlSeconds: 15 * 60,
  };
}

export class TurntableAssetProvider {
  readonly mode: TurntableAssetMode;
  private readonly publicBaseUrl?: string;
  private readonly signingSecret?: string;
  private readonly ttlSeconds: number;

  constructor(config: TurntableAssetConfig = { mode: "inline" }) {
    this.mode = config.mode;
    this.publicBaseUrl = config.publicBaseUrl?.replace(/\/+$/, "");
    this.signingSecret = config.signingSecret;
    this.ttlSeconds = config.ttlSeconds ?? 15 * 60;
  }

  private sign(bodyB64: string): string {
    if (!this.signingSecret) throw new AppError("TURNTABLE_ASSET_CONFIG", "素材签名密钥未配置。", 500);
    return createHmac("sha256", this.signingSecret).update(bodyB64).digest("base64url");
  }

  signToken(payload: Omit<SignedAssetPayload, "exp">, ttlSeconds = this.ttlSeconds): string {
    const full: SignedAssetPayload = {
      ...payload,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    };
    const bodyB64 = Buffer.from(JSON.stringify(full), "utf8").toString("base64url");
    return `${bodyB64}.${this.sign(bodyB64)}`;
  }

  verifyToken(token: string): SignedAssetPayload | null {
    if (this.mode !== "signed_url" || !this.signingSecret) return null;
    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [bodyB64, sig] = parts;
    if (!bodyB64 || !sig || bodyB64.length > 1024 || sig.length > 128) return null;
    const expected = this.sign(bodyB64);
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(bodyB64, "base64url").toString("utf8")) as Partial<SignedAssetPayload>;
      if (
        (parsed.kind !== "image-source" && parsed.kind !== "job-input") ||
        typeof parsed.owner !== "string" ||
        !parsed.owner ||
        typeof parsed.id !== "string" ||
        !ID_PATTERN.test(parsed.id) ||
        typeof parsed.file !== "string" ||
        typeof parsed.exp !== "number" ||
        !Number.isFinite(parsed.exp) ||
        Date.now() / 1000 > parsed.exp
      ) {
        return null;
      }
      if (parsed.kind === "image-source" && parsed.file !== "source.png") return null;
      if (parsed.kind === "job-input" && !/^inputs\/[a-z0-9_-]{1,32}\.png$/.test(parsed.file)) return null;
      return parsed as SignedAssetPayload;
    } catch {
      return null;
    }
  }

  resolveFile(token: string, store: Store): string | null {
    const payload = this.verifyToken(token);
    if (!payload) return null;
    if (payload.kind === "image-source") {
      return store.path("images", payload.id, "source.png");
    }
    return store.path("turntable-jobs", payload.id, payload.file);
  }

  async assetForFal(options: {
    owner: string;
    imageId: string;
    localPath: string;
  }): Promise<string> {
    if (this.mode === "signed_url" && this.publicBaseUrl) {
      const token = this.signToken({ kind: "image-source", owner: options.owner, id: options.imageId, file: "source.png" });
      return `${this.publicBaseUrl}/api/public-assets/${token}`;
    }
    const bytes = await readFile(options.localPath);
    if (bytes.length > 20 * 1024 * 1024) {
      throw new AppError("IMAGE_TOO_LARGE", "图片超过 20 MiB 上限。", 413);
    }
    return `data:image/png;base64,${bytes.toString("base64")}`;
  }

  async assetForKlingFlash(options: {
    owner: string;
    jobId: string;
    slotId: string;
    localPath: string;
  }): Promise<string> {
    if (this.mode === "signed_url" && this.publicBaseUrl) {
      const token = this.signToken({
        kind: "job-input",
        owner: options.owner,
        id: options.jobId,
        file: `inputs/${options.slotId}.png`,
      });
      return `${this.publicBaseUrl}/api/public-assets/${token}`;
    }
    const bytes = await readFile(options.localPath);
    if (bytes.length > 50_000_000) {
      throw new AppError("KLING_IMAGE_SIZE", "可灵输入图片不能超过 50 MB。", 413);
    }
    return bytes.toString("base64");
  }

  registerPublicAssetRoute(app: FastifyInstance, store: Store): void {
    app.get<{ Params: { token: string } }>("/api/public-assets/:token", async (request, reply) => {
      const file = this.resolveFile(request.params.token, store);
      if (!file) throw new AppError("NOT_FOUND", "未找到资源。", 404);
      let size: number;
      try {
        size = (await stat(file)).size;
      } catch {
        throw new AppError("NOT_FOUND", "未找到资源。", 404);
      }
      return reply
        .type("image/png")
        .header("Cache-Control", "no-store")
        .header("Content-Length", size)
        .send(createReadStream(file));
    });
  }
}
