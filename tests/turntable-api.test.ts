import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { createServer } from "../apps/api/src/app.js";
import { FalClient, mapNormalizedBox, mapNormalizedPoint, type FalGateway } from "../apps/api/src/fal.js";
import { KlingClient, KlingHttpError, type KlingGateway } from "../apps/api/src/kling.js";
import { command } from "../apps/api/src/media.js";
import { Pipeline } from "../apps/api/src/pipeline.js";
import { Store } from "../apps/api/src/store.js";
import { TurntableAssetProvider } from "../apps/api/src/turntable-assets.js";
import { readMaskGrayBuffer, writeGrayMaskPng } from "../apps/api/src/turntable-compose.js";
import { opStoreId, type TurntableDraftRecord } from "../apps/api/src/turntable-drafts.js";
import type { TurntableJobRecord } from "../apps/api/src/turntable-jobs.js";

const ORIGIN = "http://127.0.0.1:5198";
const PASS_ADMIN = "synthetic-turntable-admin-password-32ch";
const PASS_OTHER = "synthetic-turntable-other-password-32ch";
const AUTH_ADMIN = "Basic " + Buffer.from(`admin:${PASS_ADMIN}`).toString("base64");
const AUTH_OTHER = "Basic " + Buffer.from(`user2:${PASS_OTHER}`).toString("base64");
const HEADERS = { origin: ORIGIN, authorization: AUTH_ADMIN, "x-cutout-client": "1" };
const OTHER_HEADERS = { origin: ORIGIN, authorization: AUTH_OTHER, "x-cutout-client": "1" };

async function makePng(file: string, width: number, height: number, color: string) {
  await command("ffmpeg", ["-y", "-f", "lavfi", "-i", `color=${color}:s=${width}x${height}`, "-frames:v", "1", file], 30000);
}

async function makeRectMaskPng(file: string, width: number, height: number, x0: number, y0: number, x1: number, y1: number) {
  const raw = file + ".raw";
  const buf = Buffer.alloc(width * height);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (x >= 0 && x < width && y >= 0 && y < height) buf[y * width + x] = 255;
    }
  }
  await writeFile(raw, buf);
  await command("ffmpeg", ["-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${width}x${height}`, "-i", raw, "-frames:v", "1", "-c:v", "png", file], 30000);
}

function injectExifOrientation(jpeg: Buffer, orientation: number): Buffer {
  // Insert minimal APP1 EXIF segment right after SOI (FF D8) with little-endian TIFF Orientation tag (0x0112).
  assert.equal(jpeg[0], 0xff);
  assert.equal(jpeg[1], 0xd8);
  const tiff = Buffer.alloc(26);
  tiff.write("II", 0, "ascii"); // little-endian
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4); // offset to IFD0
  tiff.writeUInt16LE(1, 8); // 1 tag entry
  tiff.writeUInt16LE(0x0112, 10); // Orientation tag
  tiff.writeUInt16LE(3, 12); // SHORT
  tiff.writeUInt32LE(1, 14); // count = 1
  tiff.writeUInt16LE(orientation, 18); // value
  tiff.writeUInt32LE(0, 22); // next IFD = 0
  const exifHeader = Buffer.from("Exif\0\0", "ascii");
  const payload = Buffer.concat([exifHeader, tiff]);
  const app1 = Buffer.alloc(4 + payload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(payload.length + 2, 2);
  payload.copy(app1, 4);
  return Buffer.concat([jpeg.subarray(0, 2), app1, jpeg.subarray(2)]);
}

async function createFixtures() {
  const root = resolve(".tmp/turntable-api-tests", randomUUID());
  await mkdir(root, { recursive: true });
  const imgA = resolve(root, "front.png");
  const imgB = resolve(root, "side1.png");
  const imgC = resolve(root, "back.png");
  const imgD = resolve(root, "side2.png");
  await makePng(imgA, 400, 500, "0x1e6091");
  await makePng(imgB, 400, 500, "0x21679b");
  await makePng(imgC, 400, 500, "0x1b5885");
  await makePng(imgD, 400, 500, "0x246fa3");

  const maskMain = resolve(root, "mask-main.png");
  const maskVar = resolve(root, "mask-var.png");
  const maskObj2 = resolve(root, "mask-obj2.png");
  // Main body + protruding handle (IoU with maskVar ~0.97 >= 0.90, right bbox expands ~12% >= 8% -> clean variant!)
  await (async () => {
    const raw = maskMain + ".raw";
    const buf = Buffer.alloc(400 * 500);
    for (let y = 80; y <= 440; y++) for (let x = 100; x <= 300; x++) buf[y * 400 + x] = 255;
    for (let y = 180; y <= 260; y++) for (let x = 301; x <= 325; x++) buf[y * 400 + x] = 255;
    await writeFile(raw, buf);
    await command("ffmpeg", ["-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", "400x500", "-i", raw, "-frames:v", "1", "-c:v", "png", maskMain], 30000);
  })();
  await makeRectMaskPng(maskVar, 400, 500, 100, 80, 300, 440); // body without handle -> variant
  await makeRectMaskPng(maskObj2, 400, 500, 20, 100, 90, 420); // separate second object

  const videoWithAudio = resolve(root, "kling-audio-720p.mp4");
  await command("ffmpeg", [
    "-y",
    "-f", "lavfi", "-i", "color=c=white:s=720x1280:r=24:d=6",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest",
    videoWithAudio,
  ], 60000);

  const video1080p = resolve(root, "kling-1080p.mp4");
  await command("ffmpeg", [
    "-y",
    "-f", "lavfi", "-i", "color=c=white:s=1080x1920:r=24:d=6",
    "-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    video1080p,
  ], 60000);

  const videoBadAspect = resolve(root, "kling-landscape.mp4");
  await command("ffmpeg", [
    "-y",
    "-f", "lavfi", "-i", "color=c=white:s=1280x720:r=24:d=6",
    "-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    videoBadAspect,
  ], 60000);

  return { root, imgs: [imgA, imgB, imgC, imgD], maskMain, maskVar, maskObj2, videoWithAudio, video1080p, videoBadAspect };
}

test("EXIF orientation baking aligns rotated JPEGs upright during /api/images upload", async t => {
  const root = resolve(".tmp/turntable-exif", randomUUID());
  await mkdir(root, { recursive: true });
  const baseJpg = resolve(root, "base.jpg");
  await command("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=red:s=420x320", "-frames:v", "1", baseJpg], 30000);
  const rawJpg = await readFile(baseJpg);

  const store = new Store(resolve(root, "data"));
  const engine = new Pipeline(store, undefined);
  const app = await createServer(engine, false, undefined, undefined, { origin: ORIGIN, proxyToken: PASS_ADMIN, mode: "basic" });
  t.after(() => app.close());

  for (const [orientation, expectedW, expectedH] of [
    [1, 420, 320],
    [2, 420, 320],
    [3, 420, 320],
    [4, 420, 320],
    [5, 320, 420],
    [6, 320, 420],
    [7, 320, 420],
    [8, 320, 420],
  ] as const) {
    const withExif = injectExifOrientation(rawJpg, orientation);
    const res = await app.inject({
      method: "POST",
      url: "/api/images",
      headers: { ...HEADERS, "content-type": "application/octet-stream", "x-video-filename": `o${orientation}.jpg` },
      payload: withExif,
    });
    assert.equal(res.statusCode, 201, `orientation ${orientation}: ${res.body}`);
    const body = res.json();
    assert.equal(body.meta.width, expectedW, `orientation ${orientation} width`);
    assert.equal(body.meta.height, expectedH, `orientation ${orientation} height`);
  }
});

test("prepare-private.mjs supports optional fal/Flash/asset settings without leaking secrets and rejects invalid configs", async () => {
  const root = resolve(".tmp/prepare-private-turntable", randomUUID());
  await mkdir(root, { recursive: true });
  const source = resolve(root, "input.env");
  const out = resolve(root, "out");
  const signingSecret = "synthetic-signing-secret-at-least-32-chars-ok";
  await writeFile(
    source,
    [
      "BRIA_API_TOKEN=synthetic-bria-key",
      "KLING_API_KEY=synthetic-kling-key",
      "KLING_API_REGION=china",
      "FAL_API_KEY=synthetic-fal-key",
      "FAL_SAM2_CONCURRENCY=4",
      "KLING_FLASH_ENABLED=true",
      "TURNTABLE_ASSET_MODE=signed_url",
      "TURNTABLE_LOOP_TRIM_MODE=tail_only",
      "TURNTABLE_LOOP_TRIM_MAX_TAIL_MS=350",
      "PUBLIC_ASSET_BASE_URL=https://assets.example.com/bria-cutout",
      `ASSET_SIGNING_SECRET=${signingSecret}`,
    ].join("\n") + "\n",
  );
  const res = await promisify(execFile)(process.execPath, ["deploy/standalone/prepare-private.mjs", out, source]);
  assert.doesNotMatch(res.stdout + res.stderr, /synthetic-fal-key|synthetic-kling-key|synthetic-signing-secret/);
  const generated = await readFile(resolve(out, "api.env"), "utf8");
  assert.match(generated, /FAL_API_KEY="synthetic-fal-key"/);
  assert.match(generated, /FAL_SAM2_CONCURRENCY=4/);
  assert.match(generated, /KLING_FLASH_ENABLED=true/);
  assert.match(generated, /TURNTABLE_ASSET_MODE=signed_url/);
  assert.match(generated, /TURNTABLE_LOOP_TRIM_MODE=tail_only/);
  assert.match(generated, /TURNTABLE_LOOP_TRIM_MAX_TAIL_MS=350/);
  assert.match(generated, /PUBLIC_ASSET_BASE_URL="https:\/\/assets\.example\.com\/bria-cutout"/);

  // Reject KLING_FLASH_ENABLED=true without KLING_API_KEY
  const badFlash = resolve(root, "bad-flash.env");
  await writeFile(badFlash, "BRIA_API_TOKEN=synthetic-bria-key\nKLING_FLASH_ENABLED=true\n");
  await assert.rejects(promisify(execFile)(process.execPath, ["deploy/standalone/prepare-private.mjs", resolve(root, "out-bad1"), badFlash]));

  // Reject short ASSET_SIGNING_SECRET in signed_url mode
  const badSecret = resolve(root, "bad-secret.env");
  await writeFile(badSecret, "BRIA_API_TOKEN=synthetic-bria-key\nTURNTABLE_ASSET_MODE=signed_url\nPUBLIC_ASSET_BASE_URL=https://a.example\nASSET_SIGNING_SECRET=short\n");
  await assert.rejects(promisify(execFile)(process.execPath, ["deploy/standalone/prepare-private.mjs", resolve(root, "out-bad2"), badSecret]));

  // Reject invalid TURNTABLE_LOOP_TRIM_MODE
  const badLoopTrim = resolve(root, "bad-loop-trim.env");
  await writeFile(badLoopTrim, "BRIA_API_TOKEN=synthetic-bria-key\nTURNTABLE_LOOP_TRIM_MODE=invalid\n");
  await assert.rejects(promisify(execFile)(process.execPath, ["deploy/standalone/prepare-private.mjs", resolve(root, "out-bad3"), badLoopTrim]));
});

test("fal and Kling Flash protocol adapters map coordinates, enforce queue origin, and parse usage", async () => {
  assert.deepEqual(mapNormalizedPoint({ x: 0.5, y: 1.5, label: 1 }, 100, 200), { x: 50, y: 199, label: 1 });
  assert.deepEqual(mapNormalizedBox({ xMin: 0.8, yMin: 0.9, xMax: 0.2, yMax: 0.1 }, 100, 100), { x_min: 20, y_min: 10, x_max: 79, y_max: 89 });
  assert.throws(() => mapNormalizedBox({ xMin: 0.5, yMin: 0.5, xMax: 0.501, yMax: 0.501 }, 100, 100), /框选区域过小/);

  const falCalls: { url: string; body?: unknown }[] = [];
  const falClient = new FalClient("synthetic-fal-secret", async (input, init) => {
    const url = String(input);
    assert.equal(new Headers(init?.headers).get("authorization"), "Key synthetic-fal-secret");
    falCalls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith("/fal-ai/sam2/image")) {
      return Response.json({
        request_id: "req-1",
        status_url: "https://queue.fal.run/fal-ai/sam2/requests/req-1/status",
        response_url: "https://queue.fal.run/fal-ai/sam2/requests/req-1",
      });
    }
    if (url.endsWith("/status")) return Response.json({ status: "COMPLETED" });
    return new Response(JSON.stringify({ image: { url: "https://v3.fal.media/mask.png" } }), {
      headers: { "content-type": "application/json", "x-fal-billing-units": "1.5" },
    });
  });

  const sub = await falClient.submitPointBox({
    imageUrl: "data:image/png;base64,AAAA",
    prompts: [{ x: 10, y: 20, label: 1 }],
    box: { x_min: 5, y_min: 5, x_max: 80, y_max: 90 },
  });
  assert.equal(sub.requestId, "req-1");
  assert.equal((await falClient.status(sub.statusUrl)).status, "COMPLETED");
  const res = await falClient.result(sub.responseUrl);
  assert.deepEqual(res.maskUrls, ["https://v3.fal.media/mask.png"]);
  assert.equal(res.billingUnits, 1.5);
  assert.equal(falCalls.length, 3);

  const klingClient = new KlingClient("synthetic-kling-secret", "china", async (input, init) => {
    const url = String(input);
    if (init?.method === "POST") {
      assert.equal(url, "https://api-beijing.klingai.com/omni-video/kling-4.0-flash");
      const body = JSON.parse(String(init.body));
      assert.deepEqual(body.settings, { resolution: "720p", duration: 6, aspect_ratio: "9:16" });
      assert.equal(body.contents[0].type, "first_frame");
      assert.equal(body.contents[0].id, "front");
      assert.equal(body.contents[1].type, "refer_image");
      assert.equal(body.contents[1].id, "side1");
      assert.equal(body.options.external_task_id, "tt-test");
      return Response.json({ code: 0, data: { id: "flash-task-1" } });
    }
    return Response.json({
      code: 0,
      data: [{
        id: "flash-task-1",
        status: "succeeded",
        outputs: [{ type: "video", url: "https://example.com/v.mp4" }],
        usage: { output_duration: 6, credits_used: 3.6 },
      }],
    });
  });
  const taskId = await klingClient.submitOmniFlash({
    views: [
      { slotId: "front", assetUrl: "base64-front" },
      { slotId: "side1", assetUrl: "base64-side1" },
    ],
    prompt: "test prompt",
    externalId: "tt-test",
  });
  assert.equal(taskId, "flash-task-1");
  const queried = await klingClient.query("flash-task-1");
  assert.deepEqual(queried?.usage, { outputDuration: 6, creditsUsed: 3.6 });
});

test("turntable full API lifecycle: auth, isolation, PATCH override, optimistic lock, parallel segmentation, anti-stale, idempotency, snapshot freeze, recovery, export & Range", async t => {
  const f = await createFixtures();
  const store = new Store(resolve(f.root, "data"));

  // Check health states: disabled & partial
  const disabledApp = await createServer(new Pipeline(store, undefined), false, undefined, undefined, { origin: ORIGIN, proxyToken: PASS_ADMIN, mode: "basic" });
  t.after(() => disabledApp.close());
  const disabledHealth = (await disabledApp.inject({ url: "/api/health", headers: HEADERS })).json();
  assert.equal(disabledHealth.turntable.enabled, false);
  assert.equal(disabledHealth.turntable.capabilities.sam2PointBox, false);
  assert.equal(disabledHealth.turntable.capabilities.klingFlash720p, false);

  // Build controllable mock fal & Kling Flash gateways
  let falPointCalls = 0;
  let falAutoCalls = 0;
  let falFailImageCount = 0;
  let maskOverride: string | undefined;
  let falAutoMode: "clean" | "multi" | "fail-once" = "clean";
  let holdSlowOp: (() => void) | null = null;
  let slowOpStarted: (() => void) | null = null;
  const reqToMasks = new Map<string, string[]>();

  const falGateway: FalGateway = {
    async submitPointBox(input) {
      falPointCalls++;
      const reqId = `pt-${falPointCalls}`;
      reqToMasks.set(reqId, [maskOverride ?? f.maskMain]);
      assert.ok(input.imageUrl.startsWith("data:image/png;base64,") || input.imageUrl.startsWith("https://"));
      return { requestId: reqId, statusUrl: `https://queue.fal.run/s/${reqId}`, responseUrl: `https://queue.fal.run/r/${reqId}` };
    },
    async submitAutoSegment() {
      falAutoCalls++;
      const reqId = `auto-${falAutoCalls}`;
      if (falAutoMode === "fail-once" && falFailImageCount === 0) {
        falFailImageCount++;
        throw new Error("private-fal-upstream-error");
      }
      if (maskOverride) {
        reqToMasks.set(reqId, [maskOverride]);
      } else if (falAutoMode === "multi") {
        reqToMasks.set(reqId, [f.maskMain, f.maskObj2]);
      } else {
        reqToMasks.set(reqId, [f.maskMain, f.maskVar]);
      }
      return { requestId: reqId, statusUrl: `https://queue.fal.run/s/${reqId}`, responseUrl: `https://queue.fal.run/r/${reqId}` };
    },
    async status() {
      if (holdSlowOp) {
        slowOpStarted?.();
        await new Promise<void>(resolve => {
          const prev = holdSlowOp;
          holdSlowOp = null;
          setTimeout(() => { prev?.(); resolve(); }, 40);
        });
      }
      return { status: "COMPLETED" };
    },
    async result(responseUrl) {
      const reqId = responseUrl.split("/").pop()!;
      const files = reqToMasks.get(reqId) ?? [f.maskMain];
      return { maskUrls: files.map(file => `https://mock.fal.local/${encodeURIComponent(file)}`), billingUnits: 1 };
    },
    async downloadMask(url, dest) {
      const src = decodeURIComponent(url.replace("https://mock.fal.local/", ""));
      await copyFile(src, dest);
    },
  };

  let klingSubmits = 0;
  let klingMode: "ok-audio" | "ok-1080p" | "bad-aspect" | "submit-429" | "lost-response" = "ok-audio";
  let klingLostLookupFound = false;
  let lastSubmittedViews: { slotId: string; assetUrl: string }[] = [];
  let lastSubmittedPrompt = "";

  const klingGateway: KlingGateway = {
    region: "china",
    async submit() {
      throw new Error("single-image submit unused");
    },
    async submitOmniFlash(input) {
      klingSubmits++;
      lastSubmittedViews = input.views;
      lastSubmittedPrompt = input.prompt;
      if (klingMode === "submit-429") throw new KlingHttpError(429);
      if (klingMode === "lost-response") throw new Error("private-kling-network-drop");
      return `kling-flash-${klingSubmits}`;
    },
    async query(value, external) {
      if (external && !klingLostLookupFound) return undefined;
      return {
        id: external ? `kling-flash-recovered-${value.slice(-4)}` : value,
        status: "succeeded",
        url: "https://private-kling.invalid/signed-result.mp4",
        usage: { outputDuration: 6, creditsUsed: 3.6 },
      };
    },
    async download(_url, dest) {
      const src =
        klingMode === "ok-1080p" ? f.video1080p :
        klingMode === "bad-aspect" ? f.videoBadAspect :
        f.videoWithAudio;
      await copyFile(src, dest);
    },
  };

  const signingSecret = "synthetic-turntable-signing-secret-32chars";
  const assets = new TurntableAssetProvider({ mode: "signed_url", publicBaseUrl: "https://assets.example.com/bria-cutout", signingSecret });

  const engine = new Pipeline(store, undefined, 5, 30000, {}, undefined, klingGateway, {
    fal: { client: falGateway, concurrency: 3, pollMs: 5, timeoutMs: 30000 },
    flashEnabled: true,
    assets,
    pollMs: 5,
    timeoutMs: 30000,
  });
  const app = await createServer(engine, false, undefined, undefined, {
    origin: ORIGIN,
    proxyToken: PASS_ADMIN,
    mode: "basic",
    users: { user2: PASS_OTHER },
  });
  t.after(() => app.close());

  // 1) Health check enabled
  const health = (await app.inject({ url: "/api/health", headers: HEADERS })).json();
  assert.equal(health.turntable.enabled, true);
  assert.equal(health.turntable.protocolVersion, 1);

  // 2) Auth & header guards
  assert.equal((await app.inject({ url: "/api/turntable-drafts" })).statusCode, 401);
  assert.equal((await app.inject({ method: "PATCH", url: `/api/turntable-drafts/${randomUUID()}`, headers: { origin: ORIGIN, authorization: AUTH_ADMIN }, payload: {} })).statusCode, 403);

  // Upload 4 images as admin
  const imageIds: string[] = [];
  for (let i = 0; i < 4; i++) {
    const up = await app.inject({
      method: "POST",
      url: "/api/images",
      headers: { ...HEADERS, "content-type": "application/octet-stream", "x-video-filename": `view-${i}.png` },
      payload: await readFile(f.imgs[i]!),
    });
    assert.equal(up.statusCode, 201);
    imageIds.push(up.json().id);
  }

  // Test signed_url public asset route (no Basic auth required for valid token, 404 for tampered/expired)
  const validToken = assets.signToken({ kind: "image-source", owner: "basic:admin", id: imageIds[0]!, file: "source.png" });
  const pubOk = await app.inject({ url: `/api/public-assets/${validToken}` });
  assert.equal(pubOk.statusCode, 200);
  assert.equal(pubOk.headers["content-type"], "image/png");
  assert.equal((await app.inject({ url: `/api/public-assets/${validToken}tampered` })).statusCode, 404);
  const expiredToken = assets.signToken({ kind: "image-source", owner: "basic:admin", id: imageIds[0]!, file: "source.png" }, -10);
  assert.equal((await app.inject({ url: `/api/public-assets/${expiredToken}` })).statusCode, 404);

  // 3) Single-view draft saves with non-blocking warning, blocks before segmentation, and succeeds end-to-end once segmented
  const singleRes = await app.inject({
    method: "POST",
    url: "/api/turntable-drafts",
    headers: HEADERS,
    payload: { name: "单图草稿", views: [{ imageId: imageIds[0] }] },
  });
  assert.equal(singleRes.statusCode, 201);
  let singleDraft = singleRes.json();
  assert.equal(singleDraft.readyForGeneration, false);
  assert.ok(singleDraft.warnings.some((w: { code: string }) => w.code === "SINGLE_VIEW_DRAFT"));
  const singleUnresolvedRes = await app.inject({
    method: "POST",
    url: "/api/turntable-jobs",
    headers: HEADERS,
    payload: { draftId: singleDraft.id, revision: singleDraft.revision, operationId: randomUUID() },
  });
  assert.equal(singleUnresolvedRes.statusCode, 422);
  assert.equal(singleUnresolvedRes.json().code, "UNRESOLVED_VIEWS");

  const singleSegRes = await app.inject({
    method: "POST",
    url: `/api/turntable-drafts/${singleDraft.id}/views/${singleDraft.views[0].viewId}/segment`,
    headers: HEADERS,
    payload: {
      mode: "point",
      imageId: imageIds[0],
      viewRevision: 1,
      operationId: randomUUID(),
      prompts: [{ x: 0.5, y: 0.55, label: 1 }],
    },
  });
  assert.equal(singleSegRes.statusCode, 202);
  await engine.idle();
  singleDraft = (await app.inject({ url: `/api/turntable-drafts/${singleDraft.id}`, headers: HEADERS })).json();
  assert.equal(singleDraft.readyForGeneration, true);
  const singleJobRes = await app.inject({
    method: "POST",
    url: "/api/turntable-jobs",
    headers: HEADERS,
    payload: { draftId: singleDraft.id, revision: singleDraft.revision, operationId: randomUUID() },
  });
  assert.equal(singleJobRes.statusCode, 202);
  await engine.idle();
  const singleJobFinal = (await app.inject({ url: `/api/turntable-jobs/${singleJobRes.json().id}`, headers: HEADERS })).json();
  assert.equal(singleJobFinal.state, "completed");
  assert.equal(lastSubmittedViews.length, 1);
  assert.ok(!lastSubmittedPrompt.includes("展示  的"));
  klingSubmits = 0;
  falPointCalls = 0;

  // 4) Create 4-view draft & verify cross-principal isolation (user2 gets 404)
  const createRes = await app.inject({
    method: "POST",
    url: "/api/turntable-drafts",
    headers: HEADERS,
    payload: {
      name: "抹茶礼盒",
      views: imageIds.map(imageId => ({ imageId })),
      primaryViewIndex: 0,
      startViewIndex: 0,
    },
  });
  assert.equal(createRes.statusCode, 201);
  let draft = createRes.json();
  assert.equal(draft.views.length, 4);
  assert.equal((await app.inject({ url: `/api/turntable-drafts/${draft.id}`, headers: OTHER_HEADERS })).statusCode, 404);
  assert.equal((await app.inject({ url: `/api/images/${imageIds[0]}`, headers: OTHER_HEADERS })).statusCode, 404);

  // 5) PATCH & POST + X-HTTP-Method-Override: PATCH + optimistic lock 409
  const patchRes = await app.inject({
    method: "PATCH",
    url: `/api/turntable-drafts/${draft.id}`,
    headers: HEADERS,
    payload: { expectedRevision: draft.revision, name: "抹茶礼盒-v2" },
  });
  assert.equal(patchRes.statusCode, 200);
  draft = patchRes.json();
  assert.equal(draft.revision, 2);

  const stalePatch = await app.inject({
    method: "PATCH",
    url: `/api/turntable-drafts/${draft.id}`,
    headers: HEADERS,
    payload: { expectedRevision: 1, name: "过期修改" },
  });
  assert.equal(stalePatch.statusCode, 409);
  assert.equal(stalePatch.json().code, "REVISION_CONFLICT");
  assert.equal(stalePatch.json().latestDraft.revision, 2);

  const overrideRes = await app.inject({
    method: "POST",
    url: `/api/turntable-drafts/${draft.id}`,
    headers: { ...HEADERS, "x-http-method-override": "PATCH" },
    payload: { expectedRevision: draft.revision, name: "抹茶礼盒-override" },
  });
  assert.equal(overrideRes.statusCode, 200);
  draft = overrideRes.json();
  assert.equal(draft.name, "抹茶礼盒-override");
  assert.equal((await app.inject({ method: "POST", url: `/api/turntable-drafts/${draft.id}`, headers: HEADERS, payload: {} })).statusCode, 405);

  // 6) Empty box returns 422 EMPTY_BOX before calling fal
  const v0 = draft.views[0];
  const emptyBoxRes = await app.inject({
    method: "POST",
    url: `/api/turntable-drafts/${draft.id}/views/${v0.viewId}/segment`,
    headers: HEADERS,
    payload: {
      mode: "box",
      imageId: v0.imageId,
      viewRevision: v0.viewRevision,
      operationId: randomUUID(),
      box: { xMin: 0.5, yMin: 0.5, xMax: 0.502, yMax: 0.502 },
    },
  });
  assert.equal(emptyBoxRes.statusCode, 422);
  assert.equal(emptyBoxRes.json().code, "EMPTY_BOX");
  assert.equal(falPointCalls, 0);

  // 7) Point segmentation + operationId idempotency (same opId = 1 fal call; mismatched params = 409)
  const opPt1 = randomUUID();
  const ptPayload = {
    mode: "point",
    imageId: v0.imageId,
    viewRevision: v0.viewRevision,
    operationId: opPt1,
    prompts: [{ x: 0.5, y: 0.5, label: 1 }],
  };
  const seg1 = await app.inject({ method: "POST", url: `/api/turntable-drafts/${draft.id}/views/${v0.viewId}/segment`, headers: HEADERS, payload: ptPayload });
  assert.equal(seg1.statusCode, 202);
  await engine.idle();
  assert.equal(falPointCalls, 1);

  const segReplay = await app.inject({ method: "POST", url: `/api/turntable-drafts/${draft.id}/views/${v0.viewId}/segment`, headers: HEADERS, payload: ptPayload });
  assert.equal(segReplay.statusCode, 200);
  assert.equal(falPointCalls, 1, "replayed operationId must not call fal again");

  const segConflict = await app.inject({
    method: "POST",
    url: `/api/turntable-drafts/${draft.id}/views/${v0.viewId}/segment`,
    headers: HEADERS,
    payload: { ...ptPayload, prompts: [{ x: 0.2, y: 0.2, label: 1 }] },
  });
  assert.equal(segConflict.statusCode, 409);
  assert.equal(segConflict.json().code, "OPERATION_CONFLICT");

  // 8) Parallel auto-segmentation on remaining 3 views where 1 fails independently, then recovers
  falAutoMode = "fail-once";
  draft = (await app.inject({ url: `/api/turntable-drafts/${draft.id}`, headers: HEADERS })).json();
  await Promise.all(
    draft.views.slice(1).map((v: { viewId: string; imageId: string; viewRevision: number }) =>
      app.inject({
        method: "POST",
        url: `/api/turntable-drafts/${draft.id}/views/${v.viewId}/segment`,
        headers: HEADERS,
        payload: { mode: "auto", imageId: v.imageId, viewRevision: v.viewRevision, operationId: randomUUID() },
      }),
    ),
  );
  await engine.idle();
  draft = (await app.inject({ url: `/api/turntable-drafts/${draft.id}`, headers: HEADERS })).json();
  const failedViews = draft.views.filter((v: { segmentState: string }) => v.segmentState === "failed");
  const readyViews = draft.views.filter((v: { segmentState: string }) => v.segmentState === "ready");
  assert.equal(failedViews.length, 1);
  assert.equal(readyViews.length, 3);
  assert.equal(failedViews[0].needsAttention, true);
  assert.equal(failedViews[0].attentionReason, "SEGMENT_FAILED");
  assert.ok(!JSON.stringify(failedViews[0].lastError).includes("private-fal"));

  // Submitting job with unresolved view returns 422 UNRESOLVED_VIEWS
  const unresolvedJobRes = await app.inject({
    method: "POST",
    url: "/api/turntable-jobs",
    headers: HEADERS,
    payload: { draftId: draft.id, revision: draft.revision, operationId: randomUUID() },
  });
  assert.equal(unresolvedJobRes.statusCode, 422);
  assert.equal(unresolvedJobRes.json().code, "UNRESOLVED_VIEWS");
  assert.equal(unresolvedJobRes.json().unresolvedViews.length, 1);

  // Recover the failed view individually
  falAutoMode = "clean";
  await app.inject({
    method: "POST",
    url: `/api/turntable-drafts/${draft.id}/views/${failedViews[0].viewId}/segment`,
    headers: HEADERS,
    payload: { mode: "auto", imageId: failedViews[0].imageId, viewRevision: failedViews[0].viewRevision, operationId: randomUUID() },
  });
  await engine.idle();
  draft = (await app.inject({ url: `/api/turntable-drafts/${draft.id}`, headers: HEADERS })).json();
  assert.equal(draft.readyForGeneration, true);

  // 9) Zero-cost candidate switching via PATCH selectCandidates (fal calls increment = 0)
  const sideView = draft.views[1];
  assert.ok(sideView.candidates.length >= 2);
  const altCand = sideView.candidates.find((c: { candidateId: string }) => c.candidateId !== sideView.selectedCandidateId)!;
  const falBeforeSwitch = falPointCalls + falAutoCalls;
  const switchRes = await app.inject({
    method: "PATCH",
    url: `/api/turntable-drafts/${draft.id}`,
    headers: HEADERS,
    payload: { expectedRevision: draft.revision, selectCandidates: [{ viewId: sideView.viewId, candidateId: altCand.candidateId }] },
  });
  assert.equal(switchRes.statusCode, 200);
  draft = switchRes.json();
  assert.equal(falPointCalls + falAutoCalls, falBeforeSwitch, "switching cached candidate must call fal 0 times");
  assert.equal(draft.views[1].selectedCandidateId, altCand.candidateId);

  // Fetch mask & white-background preview (full & thumb)
  const maskRes = await app.inject({ url: altCand.maskUrl, headers: HEADERS });
  assert.equal(maskRes.statusCode, 200);
  assert.equal(maskRes.headers["content-type"], "image/png");
  const prevRes = await app.inject({ url: `${draft.views[1].previewUrl}&size=thumb`, headers: HEADERS });
  assert.equal(prevRes.statusCode, 200);
  assert.equal(prevRes.headers["content-type"], "image/png");

  // 10) Stale viewRevision late segmentation result must be cached without overwriting user selection
  const targetView = draft.views[1];
  const prevSelected = targetView.selectedCandidateId;
  let slowStartedResolve!: () => void;
  const slowStarted = new Promise<void>(r => { slowStartedResolve = r; });
  slowOpStarted = slowStartedResolve;
  holdSlowOp = () => {};
  await app.inject({
    method: "POST",
    url: `/api/turntable-drafts/${draft.id}/views/${targetView.viewId}/segment`,
    headers: HEADERS,
    payload: {
      mode: "point",
      imageId: targetView.imageId,
      viewRevision: targetView.viewRevision,
      operationId: randomUUID(),
      prompts: [{ x: 0.5, y: 0.5, label: 1 }],
    },
  });
  await slowStarted;
  // User switches candidate while slow fal op is still in flight -> viewRevision increments!
  const refreshedBeforeEdit = (await app.inject({ url: `/api/turntable-drafts/${draft.id}`, headers: HEADERS })).json();
  await app.inject({
    method: "PATCH",
    url: `/api/turntable-drafts/${draft.id}`,
    headers: HEADERS,
    payload: {
      expectedRevision: refreshedBeforeEdit.revision,
      selectCandidates: [{ viewId: targetView.viewId, candidateId: prevSelected }],
    },
  });
  await engine.idle();
  draft = (await app.inject({ url: `/api/turntable-drafts/${draft.id}`, headers: HEADERS })).json();
  assert.equal(draft.views[1].selectedCandidateId, prevSelected, "stale segment result must NOT overwrite newer user selection");

  // 11) Create turntable job (with audio-bearing 720p Kling output -> remux_strip_audio) + double-click idempotency + snapshot freeze
  const jobOpId = randomUUID();
  const [j1, j2] = await Promise.all([
    app.inject({ method: "POST", url: "/api/turntable-jobs", headers: HEADERS, payload: { draftId: draft.id, revision: draft.revision, operationId: jobOpId } }),
    app.inject({ method: "POST", url: "/api/turntable-jobs", headers: HEADERS, payload: { draftId: draft.id, revision: draft.revision, operationId: jobOpId } }),
  ]);
  assert.equal(j1.json().id, j2.json().id, "double-click with same operationId must deduplicate to 1 job");
  const jobId = j1.json().id as string;

  // Mutate draft immediately (remove a view) -> must NOT affect frozen job snapshot
  await app.inject({
    method: "PATCH",
    url: `/api/turntable-drafts/${draft.id}`,
    headers: HEADERS,
    payload: { expectedRevision: draft.revision, removeViewIds: [draft.views[3].viewId] },
  });
  await engine.idle();

  assert.equal(klingSubmits, 1);
  assert.equal(lastSubmittedViews.length, 4, "frozen snapshot must retain all 4 views even after draft mutated");
  const doneJob = (await app.inject({ url: `/api/turntable-jobs/${jobId}`, headers: HEADERS })).json();
  assert.equal(doneJob.state, "completed", JSON.stringify(doneJob));
  assert.equal(doneJob.meta.width, 720);
  assert.equal(doneJob.meta.height, 1280);
  assert.equal(doneJob.meta.hasAudio, false);
  assert.equal(doneJob.meta.codec, "h264");
  const savedRecord = await store.get<TurntableJobRecord>("turntable-jobs", jobId);
  assert.equal(savedRecord.exportRoute, "remux_strip_audio");
  // Ensure no sensitive fields leak in public JSON
  assert.doesNotMatch(JSON.stringify(doneJob), /externalTaskId|providerResultUrl|private-kling|synthetic-turntable|masks\/|inputs\//);

  // Verify Range 206, 416, attachment download & cross-principal 404
  assert.equal((await app.inject({ url: `/api/turntable-jobs/${jobId}/file`, headers: OTHER_HEADERS })).statusCode, 404);
  const fullFile = await app.inject({ url: `${doneJob.videoUrl}?download=1`, headers: HEADERS });
  assert.equal(fullFile.statusCode, 200);
  assert.match(String(fullFile.headers["content-disposition"]), /^attachment/);
  const rangeRes = await app.inject({ url: doneJob.videoUrl, headers: { ...HEADERS, range: "bytes=0-99" } });
  assert.equal(rangeRes.statusCode, 206);
  assert.equal(rangeRes.rawPayload.length, 100);
  assert.deepEqual(rangeRes.rawPayload, fullFile.rawPayload.subarray(0, 100));
  assert.equal((await app.inject({ url: doneJob.videoUrl, headers: { ...HEADERS, range: "bytes=999999999-" } })).statusCode, 416);

  // 12) Non-compliant 1080p input auto-transcodes via transcode_h264 to 720x1280
  draft = (await app.inject({ url: `/api/turntable-drafts/${draft.id}`, headers: HEADERS })).json();
  klingMode = "ok-1080p";
  const transRes = await app.inject({
    method: "POST",
    url: "/api/turntable-jobs",
    headers: HEADERS,
    payload: { draftId: draft.id, revision: draft.revision, operationId: randomUUID() },
  });
  await engine.idle();
  const transJob = await store.get<TurntableJobRecord>("turntable-jobs", transRes.json().id);
  assert.equal(transJob.state, "completed", JSON.stringify(transJob.error));
  assert.equal(transJob.exportRoute, "transcode_h264");
  assert.equal(transJob.meta?.width, 720);
  assert.equal(transJob.meta?.height, 1280);
  assert.equal(transJob.meta?.hasAudio, false);

  // 13) Landscape aspect ratio rejected with TURNTABLE_VIDEO_ASPECT_INVALID
  klingMode = "bad-aspect";
  const badAspectRes = await app.inject({
    method: "POST",
    url: "/api/turntable-jobs",
    headers: HEADERS,
    payload: { draftId: draft.id, revision: draft.revision, operationId: randomUUID() },
  });
  await engine.idle();
  const badAspectJob = await store.get<TurntableJobRecord>("turntable-jobs", badAspectRes.json().id);
  assert.equal(badAspectJob.state, "failed");
  assert.equal(badAspectJob.error?.code, "TURNTABLE_VIDEO_ASPECT_INVALID");
  assert.equal(badAspectJob.canResume, false);

  // 14) Explicit HTTP 429 on submit -> only explicit /resume resubmits
  klingMode = "submit-429";
  const submitsBefore429 = klingSubmits;
  const r429 = await app.inject({
    method: "POST",
    url: "/api/turntable-jobs",
    headers: HEADERS,
    payload: { draftId: draft.id, revision: draft.revision, operationId: randomUUID() },
  });
  await engine.idle();
  const j429 = await store.get<TurntableJobRecord>("turntable-jobs", r429.json().id);
  assert.equal(j429.state, "failed");
  assert.equal(j429.error?.code, "KLING_HTTP_429");
  assert.equal(j429.canResume, true);
  assert.equal(j429.submissionAttempted, false);
  assert.equal(klingSubmits, submitsBefore429 + 1);

  klingMode = "ok-audio";
  const resume429 = await app.inject({ method: "POST", url: `/api/turntable-jobs/${j429.id}/resume`, headers: HEADERS, payload: {} });
  assert.equal(resume429.statusCode, 202);
  await engine.idle();
  assert.equal((await store.get<TurntableJobRecord>("turntable-jobs", j429.id)).state, "completed");
  assert.equal(klingSubmits, submitsBefore429 + 2);

  // 15) Lost POST response + restart reconciles by external_task_ids without re-POSTing
  klingMode = "lost-response";
  klingLostLookupFound = false;
  const submitsBeforeLost = klingSubmits;
  const rLost = await app.inject({
    method: "POST",
    url: "/api/turntable-jobs",
    headers: HEADERS,
    payload: { draftId: draft.id, revision: draft.revision, operationId: randomUUID() },
  });
  await engine.idle();
  const jLost = await store.get<TurntableJobRecord>("turntable-jobs", rLost.json().id);
  assert.equal(jLost.state, "failed");
  assert.equal(jLost.submissionAttempted, true);
  assert.equal(jLost.requestId, undefined);
  assert.equal(jLost.canResume, true);
  assert.equal(klingSubmits, submitsBeforeLost + 1);

  // Simulate restart with task in submitting state -> reconcile by external_task_ids only, NEVER re-POST!
  jLost.state = "submitting";
  delete jLost.maskQualityVersion;
  await writeFile(store.path("turntable-jobs", jLost.id, "masks/front.png"), "unreadable old mask");
  await store.save("turntable-jobs", jLost);
  klingMode = "ok-audio";
  klingLostLookupFound = true;
  const restarted = new Pipeline(store, undefined, 5, 30000, {}, undefined, klingGateway, {
    fal: { client: falGateway, concurrency: 3, pollMs: 5, timeoutMs: 30000 },
    flashEnabled: true,
    assets,
    pollMs: 5,
    timeoutMs: 30000,
  });
  await restarted.initialize();
  await restarted.idle();
  const recovered = await store.get<TurntableJobRecord>("turntable-jobs", jLost.id);
  assert.equal(recovered.state, "completed");
  assert.equal(klingSubmits, submitsBeforeLost + 1, "lost submit recovery must NEVER submit a second paid POST");

  // Verify draft persistence sanity
  const persistedDraft = await store.get<TurntableDraftRecord>("turntable-drafts", draft.id);
  assert.equal(persistedDraft.owner, "basic:admin");

  // 16) Primary-guided auto-segmentation uses padded primary box and completes with 0 confirmation clicks
  const guideDraftRes = await app.inject({
    method: "POST",
    url: "/api/turntable-drafts",
    headers: HEADERS,
    payload: { name: "首图引导自动分割", views: imageIds.slice(0, 2).map(imageId => ({ imageId })) },
  });
  let guideDraft = guideDraftRes.json();
  const ptBeforeGuide = falPointCalls;
  await app.inject({
    method: "POST",
    url: `/api/turntable-drafts/${guideDraft.id}/views/${guideDraft.views[0].viewId}/segment`,
    headers: HEADERS,
    payload: { mode: "box", imageId: guideDraft.views[0].imageId, viewRevision: 1, operationId: randomUUID(), box: { xMin: 0.2, yMin: 0.15, xMax: 0.8, yMax: 0.9 } },
  });
  await engine.idle();
  guideDraft = (await app.inject({ url: `/api/turntable-drafts/${guideDraft.id}`, headers: HEADERS })).json();
  await app.inject({
    method: "POST",
    url: `/api/turntable-drafts/${guideDraft.id}/views/${guideDraft.views[1].viewId}/segment`,
    headers: HEADERS,
    payload: { mode: "auto", guideFromPrimary: true, imageId: guideDraft.views[1].imageId, viewRevision: 1, operationId: randomUUID() },
  });
  await engine.idle();
  guideDraft = (await app.inject({ url: `/api/turntable-drafts/${guideDraft.id}`, headers: HEADERS })).json();
  assert.equal(guideDraft.readyForGeneration, true);
  assert.equal(guideDraft.views[1].needsAttention, false);
  assert.equal(falPointCalls, ptBeforeGuide + 2, "primary box + primary-guided sibling auto both use fast point/box endpoint");

  // An older ready draft may carry a damaged mask with no quality flag. Check its pixels before billing.
  const legacy = await store.get<TurntableDraftRecord>("turntable-drafts", guideDraft.id);
  const view = legacy.views[0]!;
  const clean = view.candidates.find(c => c.candidateId === view.selectedCandidateId)!;
  const broken = { ...clean, candidateId: "cand-old-broken", maskFile: `views/${view.viewId}/candidates/cand-old-broken.png` };
  const brokenFile = store.path("turntable-drafts", legacy.id, broken.maskFile);
  const { width, height } = view.meta;
  const pixels = new Uint8Array(width * height);
  for (let y = 100; y < 400; y++) {
    pixels.fill(255, y * width + 90, y * width + 170);
    pixels.fill(255, y * width + 220, y * width + 300);
  }
  await writeGrayMaskPng(pixels, width, height, brokenFile);
  view.candidates.push(broken);
  view.selectedCandidateId = broken.candidateId;
  await store.save("turntable-drafts", legacy);
  const priorJobs = (await store.list("turntable-jobs")).length;
  const priorSubmits = klingSubmits;
  const priorFal = falPointCalls + falAutoCalls;
  const blocked = await app.inject({
    method: "POST", url: "/api/turntable-jobs", headers: HEADERS,
    payload: { draftId: legacy.id, revision: legacy.revision, operationId: randomUUID() },
  });
  assert.equal(blocked.statusCode, 422);
  assert.equal(blocked.json().code, "UNRESOLVED_VIEWS");
  assert.deepEqual(blocked.json().unresolvedViews, [{ viewId: view.viewId, reason: "MASK_DEFECTIVE" }]);
  assert.equal(blocked.json().latestDraft.readyForGeneration, false);
  assert.equal((await store.list("turntable-jobs")).length, priorJobs);
  assert.equal(klingSubmits, priorSubmits);

  const select = async (candidateId: string, expectedRevision: number) => {
    const result = await app.inject({
      method: "PATCH", url: `/api/turntable-drafts/${legacy.id}`, headers: HEADERS,
      payload: { expectedRevision, selectCandidates: [{ viewId: view.viewId, candidateId }] },
    });
    assert.equal(result.statusCode, 200);
    return result.json();
  };
  let selection = await select(clean.candidateId, blocked.json().latestDraft.revision);
  assert.equal(selection.readyForGeneration, true);
  selection = await select(broken.candidateId, selection.revision);
  assert.equal(selection.views[0].attentionReason, "MASK_DEFECTIVE");
  assert.equal(selection.readyForGeneration, false);
  selection = await select(clean.candidateId, selection.revision);
  assert.equal(falPointCalls + falAutoCalls, priorFal, "candidate review must remain local");

  // Recover an unsubmitted job that already composed its inputs with the old rules.
  const pendingId = randomUUID();
  const snapshot = {
    ...savedRecord.snapshot,
    views: [{ ...savedRecord.snapshot.views[0]!, viewId: view.viewId, selectedCandidateId: broken.candidateId, sourceMeta: view.meta }],
  };
  const pending: TurntableJobRecord = {
    id: pendingId, draftId: legacy.id, draftRevision: legacy.revision, operationId: randomUUID(), snapshotHash: "legacy",
    owner: legacy.owner, region: savedRecord.region, model: savedRecord.model, snapshot, externalTaskId: "tt-" + pendingId,
    inputsComposed: true, state: "queued", canResume: false, createdAt: savedRecord.createdAt, updatedAt: savedRecord.updatedAt,
  };
  await mkdir(store.path("turntable-jobs", pendingId, "masks"), { recursive: true });
  await copyFile(brokenFile, store.path("turntable-jobs", pendingId, "masks/front.png"));
  await store.save("turntable-jobs", pending);
  await restarted.turntableJobs.initialize();
  await restarted.idle();
  const denied = await store.get<TurntableJobRecord>("turntable-jobs", pendingId);
  assert.equal(denied.state, "failed");
  assert.equal(denied.error?.code, "UNRESOLVED_VIEWS");
  assert.equal(denied.canResume, false);
  assert.equal(denied.submissionAttempted, undefined);
  assert.equal(klingSubmits, priorSubmits);
  const fixed = (await app.inject({ url: `/api/turntable-drafts/${legacy.id}`, headers: HEADERS })).json();
  assert.equal(fixed.readyForGeneration, true, "old snapshot must not invalidate the user's newer clean selection");
  assert.equal(fixed.revision, selection.revision);
  const corrected = await app.inject({
    method: "POST", url: "/api/turntable-jobs", headers: HEADERS,
    payload: { draftId: legacy.id, revision: fixed.revision, operationId: randomUUID() },
  });
  assert.equal(corrected.statusCode, 202);
  await engine.idle();
  assert.equal(klingSubmits, priorSubmits + 1);
  assert.equal((await store.get<TurntableJobRecord>("turntable-jobs", corrected.json().id)).state, "completed");

  // Simulate a disk failure exactly after atomic job publication but before the operation index write.
  const operationId = randomUUID();
  const lookupId = opStoreId(legacy.owner, operationId);
  const retryBody = { draftId: legacy.id, revision: fixed.revision, operationId };
  const save = store.save.bind(store);
  const indexFailure = t.mock.method(store, "save", async (kind: Parameters<Store["save"]>[0], item: { id: string }) => {
    if (kind === "turntable-ops" && item.id === lookupId) throw new Error("simulated index write failure");
    await save(kind, item);
  });
  try {
    await assert.rejects(engine.turntableJobs.create(legacy.owner, retryBody), /simulated index write failure/);
  } finally {
    indexFailure.mock.restore();
  }
  const published = await store.get<TurntableJobRecord>("turntable-jobs", lookupId);
  assert.equal(published.state, "queued");
  assert.equal(klingSubmits, priorSubmits + 1);
  await restarted.turntableJobs.initialize();
  const replay = await restarted.turntableJobs.create(legacy.owner, retryBody);
  assert.equal(replay.job.id, published.id);
  assert.equal(replay.reused, true);
  await restarted.idle();
  assert.equal(klingSubmits, priorSubmits + 2, "restart and operation replay must share one paid submission");
  const index = await store.get<{ jobId: string }>("turntable-ops", lookupId);
  assert.equal(index.jobId, published.id);

  // The three segmentation entry points must deliver actual repaired pixels.
  const photo = resolve(f.root, "pinhole-subject.png");
  await command("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=white:s=400x500,drawbox=x=95:y=95:w=210:h=300:color=red:t=fill", "-frames:v", "1", photo]);
  const uploaded = await app.inject({
    method: "POST", url: "/api/images", headers: { ...HEADERS, "content-type": "application/octet-stream", "x-video-filename": "subject.png" },
    payload: await readFile(photo),
  });
  assert.equal(uploaded.statusCode, 201);
  const productId = uploaded.json().id as string;
  const perforated = new Uint8Array(400 * 500);
  for (let y = 95; y < 395; y++) perforated.fill(255, y * 400 + 95, y * 400 + 305);
  for (let y = 210; y < 246; y += 6) {
    for (let x = 165; x < 201; x += 6) {
      for (let dy = 0; dy < 3; dy++) perforated.fill(0, (y + dy) * 400 + x, (y + dy) * 400 + x + 3);
    }
  }
  const perforatedFile = resolve(f.root, "perforated.png");
  await writeGrayMaskPng(perforated, 400, 500, perforatedFile);
  maskOverride = perforatedFile;
  let repairing = (await app.inject({
    method: "POST", url: "/api/turntable-drafts", headers: HEADERS,
    payload: { views: Array.from({ length: 3 }, () => ({ imageId: productId })) },
  })).json();
  const beforePoints = falPointCalls, beforeAuto = falAutoCalls;
  for (const [i, mode] of ["point", "box", "auto"].entries()) {
    const view = repairing.views[i];
    const seg = await app.inject({
      method: "POST", url: `/api/turntable-drafts/${repairing.id}/views/${view.viewId}/segment`, headers: HEADERS,
      payload: { mode, imageId: productId, viewRevision: view.viewRevision, operationId: randomUUID(),
        ...(mode === "point" ? { prompts: [{ x: 0.49, y: 0.58, label: 1 }] } : {}),
        ...(mode === "box" ? { box: { xMin: 0.21, yMin: 0.16, xMax: 0.79, yMax: 0.84 } } : {}),
      },
    });
    assert.equal(seg.statusCode, 202);
    await engine.idle();
    repairing = (await app.inject({ url: `/api/turntable-drafts/${repairing.id}`, headers: HEADERS })).json();
    const updated = repairing.views[i];
    assert.equal(updated.needsAttention, false, mode);
    assert.equal(updated.candidates.find((c: { candidateId: string }) => c.candidateId === updated.selectedCandidateId)?.repaired, true, mode);
  }
  assert.equal(falPointCalls, beforePoints + 2);
  assert.equal(falAutoCalls, beforeAuto + 1);
  const repairedDraft = await store.get<TurntableDraftRecord>("turntable-drafts", repairing.id);
  const front = repairedDraft.views[0]!;
  const first = front.candidates.find(c => c.candidateId === front.selectedCandidateId)!;
  const actual = await readMaskGrayBuffer(store.path("turntable-drafts", repairing.id, first.maskFile), 400, 500);
  assert.equal(actual.data[211 * 400 + 166], 255, "the persisted result fills the hole inside the red subject");
  assert.equal(actual.data[10], 0);
  assert.deepEqual(actual.pixelBox, first.pixelBox);
  assert.equal(actual.areaPixels, first.areaPixels);

  // An old damaged selection receives a distinct cached correction for review, without another provider call.
  const stale = { ...first, candidateId: "cand-old-holes", maskFile: `views/${front.viewId}/candidates/cand-old-holes.png`, locallyRepaired: false };
  await copyFile(perforatedFile, store.path("turntable-drafts", repairing.id, stale.maskFile));
  front.candidates = [stale]; front.selectedCandidateId = stale.candidateId;
  await store.save("turntable-drafts", repairedDraft);
  const beforeReview = klingSubmits;
  const review = await app.inject({ method: "POST", url: "/api/turntable-jobs", headers: HEADERS,
    payload: { draftId: repairing.id, revision: repairing.revision, operationId: randomUUID() } });
  assert.equal(review.statusCode, 422);
  assert.deepEqual(review.json().unresolvedViews, [{ viewId: front.viewId, reason: "MASK_REPAIRED_REVIEW" }]);
  let reviewed = review.json().latestDraft;
  const repairId = reviewed.views[0].selectedCandidateId;
  assert.notEqual(repairId, stale.candidateId);
  assert.equal(reviewed.readyForGeneration, true);
  assert.notEqual(reviewed.views[0].previewUrl, repairing.views[0].previewUrl);
  assert.equal((await app.inject({ url: reviewed.views[0].previewUrl, headers: HEADERS })).statusCode, 200);
  assert.equal(klingSubmits, beforeReview);
  reviewed = (await app.inject({ method: "PATCH", url: `/api/turntable-drafts/${repairing.id}`, headers: HEADERS,
    payload: { expectedRevision: reviewed.revision, selectCandidates: [{ viewId: front.viewId, candidateId: stale.candidateId }] } })).json();
  assert.equal(reviewed.readyForGeneration, false);
  reviewed = (await app.inject({ method: "PATCH", url: `/api/turntable-drafts/${repairing.id}`, headers: HEADERS,
    payload: { expectedRevision: reviewed.revision, repairSelectedMasks: [front.viewId] } })).json();
  assert.equal(reviewed.views[0].selectedCandidateId, repairId, "repeat local repair reuses the cached correction");
  const accepted = await app.inject({ method: "POST", url: "/api/turntable-jobs", headers: HEADERS,
    payload: { draftId: repairing.id, revision: reviewed.revision, operationId: randomUUID() } });
  assert.equal(accepted.statusCode, 202);
  await engine.idle();
  assert.equal(klingSubmits, beforeReview + 1);
  assert.equal(falPointCalls, beforePoints + 2);
  assert.equal(falAutoCalls, beforeAuto + 1);
  const frozen = await readMaskGrayBuffer(store.path("turntable-jobs", accepted.json().id, "masks/front.png"), 400, 500);
  assert.deepEqual(frozen.data, actual.data, "the new video receives the real repaired mask");

  // A previously repaired draft can upgrade its selected contour locally and repeat the request
  // without producing further variants. The earlier candidate and completed job remain readable.
  const legacyDraft = await store.get<TurntableDraftRecord>("turntable-drafts", repairing.id);
  const legacyView = legacyDraft.views[0]!;
  const oldCorrection = legacyView.candidates.find(c => c.candidateId === legacyView.selectedCandidateId)!;
  delete oldCorrection.nativeContourVersion;
  await store.save("turntable-drafts", legacyDraft);
  const upgrade = await app.inject({ method: "PATCH", url: `/api/turntable-drafts/${repairing.id}`, headers: HEADERS,
    payload: { expectedRevision: legacyDraft.revision, repairSelectedMasks: [front.viewId] } });
  assert.equal(upgrade.statusCode, 200);
  const upgraded = await store.get<TurntableDraftRecord>("turntable-drafts", repairing.id);
  const upgradedView = upgraded.views[0]!;
  assert.equal(upgradedView.candidates.find(c => c.candidateId === upgradedView.selectedCandidateId)?.nativeContourVersion, 1);
  assert.ok(upgradedView.candidates.some(c => c.candidateId === oldCorrection.candidateId));
  const again = await app.inject({ method: "PATCH", url: `/api/turntable-drafts/${repairing.id}`, headers: HEADERS,
    payload: { expectedRevision: upgraded.revision, repairSelectedMasks: [front.viewId] } });
  assert.equal(again.json().views[0].selectedCandidateId, upgradedView.selectedCandidateId);
  assert.equal(klingSubmits, beforeReview + 1);

  const exclusion = (await app.inject({ method: "POST", url: "/api/turntable-drafts", headers: HEADERS,
    payload: { views: [{ imageId: productId }] } })).json();
  const exclusionView = exclusion.views[0];
  await app.inject({ method: "POST", url: `/api/turntable-drafts/${exclusion.id}/views/${exclusionView.viewId}/segment`, headers: HEADERS,
    payload: { mode: "point", imageId: productId, viewRevision: exclusionView.viewRevision, operationId: randomUUID(),
      prompts: [{ x: 0.49, y: 0.58, label: 1 }, { x: 166 / 399, y: 211 / 499, label: 0 }] } });
  await engine.idle();
  const preserved = await store.get<TurntableDraftRecord>("turntable-drafts", exclusion.id);
  const excluded = preserved.views[0]!.candidates[0]!;
  const excludedPixels = await readMaskGrayBuffer(store.path("turntable-drafts", exclusion.id, excluded.maskFile), 400, 500);
  assert.equal(excludedPixels.data[211 * 400 + 166], 0, "an explicit exclusion must survive any local repair");

  // The same otherwise valid correction removes small patches. A positive point on a distant
  // patch vetoes it; a two-pixel contour displacement near the main body is acceptable.
  const markedPatches = perforated.slice();
  for (const [left, top] of [[105, 455], [306, 155]]) {
    for (let y = top; y < top + 5; y++) markedPatches.fill(255, y * 400 + left, y * 400 + left + 5);
  }
  maskOverride = resolve(f.root, "marked-patches.png");
  await writeGrayMaskPng(markedPatches, 400, 500, maskOverride);
  for (const mark of [{ x: 107, y: 457, shouldRepair: false }, { x: 306, y: 157, shouldRepair: true }]) {
    const latest = await store.get<TurntableDraftRecord>("turntable-drafts", exclusion.id);
    await app.inject({ method: "POST", url: `/api/turntable-drafts/${exclusion.id}/views/${exclusionView.viewId}/segment`, headers: HEADERS,
      payload: { mode: "point", imageId: productId, viewRevision: latest.views[0]!.viewRevision, operationId: randomUUID(),
        prompts: [{ x: mark.x / 399, y: mark.y / 499, label: 1 }] } });
    await engine.idle();
    const checked = await store.get<TurntableDraftRecord>("turntable-drafts", exclusion.id);
    const active = checked.views[0]!;
    const candidate = active.candidates.find(c => c.candidateId === active.selectedCandidateId)!;
    assert.equal(!!candidate.locallyRepaired, mark.shouldRepair);
    assert.equal(active.needsAttention, !mark.shouldRepair);
    const kept = await readMaskGrayBuffer(store.path("turntable-drafts", exclusion.id, candidate.maskFile), 400, 500);
    const alphaAtClick = kept.data[mark.y * 400 + mark.x]!;
    if (mark.shouldRepair) assert.ok(alphaAtClick < 128, "the displaced near-edge click falls outside the antialiased boundary");
    else assert.equal(alphaAtClick, 255, "a distant click preserves the original foreground patch");
    assert.ok(kept.data[157 * 400 + 304]! >= 128, "the object remains foreground two pixels from the near-edge click");
  }

  // Only the lower portion of the red object remains. Removing outlying scraps would create
  // a tidy but incomplete silhouette. An isolated view supplies no evidence for that replacement.
  const missingTop = new Uint8Array(400 * 500);
  for (let y = 305; y < 395; y++) missingTop.fill(255, y * 400 + 95, y * 400 + 305);
  for (let y = 22; y < 52; y += 4) missingTop.fill(255, y * 400 + 22, y * 400 + 27);
  missingTop[476 * 400 + 375] = 255;
  maskOverride = resolve(f.root, "mostly-missing.png");
  await writeGrayMaskPng(missingTop, 400, 500, maskOverride);
  await app.inject({ method: "POST", url: `/api/turntable-drafts/${exclusion.id}/views/${exclusionView.viewId}/segment`, headers: HEADERS,
    payload: { mode: "point", imageId: productId, viewRevision: preserved.views[0]!.viewRevision, operationId: randomUUID(),
      prompts: [{ x: 0.49, y: 0.70, label: 1 }] } });
  await engine.idle();
  const incomplete = await store.get<TurntableDraftRecord>("turntable-drafts", exclusion.id);
  assert.equal(incomplete.views[0]!.attentionReason, "MASK_DEFECTIVE");
  assert.equal(incomplete.views[0]!.candidates[0]!.locallyRepaired, undefined);
});

test("pure box & guided-box fracture auto-repair: full recovery, complementary bridge union, leak rejection, retry cap, user-prompt preservation & crash safety", async t => {
  const root = resolve(".tmp/turntable-box-repair", randomUUID());
  await mkdir(root, { recursive: true });
  const W = 400;
  const H = 500;
  const imgFile = resolve(root, "figurine.png");
  await makePng(imgFile, W, H, "0x336699");

  async function makeCustomMask(file: string, draw: (set: (x: number, y: number) => void) => void) {
    const raw = file + ".raw";
    const buf = Buffer.alloc(W * H);
    draw((x, y) => {
      if (x >= 0 && x < W && y >= 0 && y < H) buf[y * W + x] = 255;
    });
    await writeFile(raw, buf);
    await command("ffmpeg", ["-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", `${W}x${H}`, "-i", raw, "-frames:v", "1", "-c:v", "png", file], 30000);
  }
  const rect = (x0: number, y0: number, x1: number, y1: number) => (set: (x: number, y: number) => void) => {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) set(x, y);
  };

  const maskFractured = resolve(root, "mask-fractured.png");
  const maskWhole = resolve(root, "mask-whole.png");
  const maskBellyOnly = resolve(root, "mask-belly-only.png");
  const maskBgLeak = resolve(root, "mask-bg-leak.png");

  // Fractured figurine: head+arms + disconnected left & right feet (missing belly y=220..360)
  await makeCustomMask(maskFractured, set => {
    rect(130, 90, 270, 215)(set); // head
    rect(90, 215, 138, 290)(set); // left arm
    rect(262, 215, 310, 290)(set); // right arm
    rect(115, 360, 175, 435)(set); // left foot
    rect(225, 360, 285, 435)(set); // right foot
  });
  await makeCustomMask(maskWhole, set => {
    rect(130, 90, 270, 215)(set);
    rect(90, 215, 310, 365)(set); // arms + full belly connected
    rect(115, 360, 175, 435)(set);
    rect(225, 360, 285, 435)(set);
  });
  await makeCustomMask(maskBellyOnly, rect(125, 210, 275, 370));
  await makeCustomMask(maskBgLeak, rect(0, 0, W - 1, H - 1));

  type Scenario = "whole" | "bridge" | "leak" | "still_fractured";
  let scenario: Scenario = "whole";
  const submittedCalls: { prompts?: { x: number; y: number; label: 0 | 1 }[]; box?: { x_min: number; y_min: number; x_max: number; y_max: number } }[] = [];
  let autoCalls = 0;
  const reqToMask = new Map<string, string>();

  const falGateway: FalGateway = {
    async submitPointBox(input) {
      submittedCalls.push({ prompts: input.prompts, box: input.box });
      const idx = submittedCalls.length;
      const id = `rep-${idx}`;
      const isRepairRetry = !!input.box && !!input.prompts && input.prompts.length >= 2;
      if (!isRepairRetry) {
        reqToMask.set(id, maskFractured);
      } else if (scenario === "whole") {
        reqToMask.set(id, maskWhole);
      } else if (scenario === "bridge") {
        reqToMask.set(id, maskBellyOnly);
      } else if (scenario === "leak") {
        reqToMask.set(id, maskBgLeak);
      } else {
        reqToMask.set(id, maskFractured);
      }
      return { requestId: id, statusUrl: `https://queue.fal.run/s/${id}`, responseUrl: `https://queue.fal.run/r/${id}` };
    },
    async submitAutoSegment() {
      autoCalls++;
      const id = `auto-${autoCalls}`;
      reqToMask.set(id, maskWhole);
      return { requestId: id, statusUrl: `https://queue.fal.run/s/${id}`, responseUrl: `https://queue.fal.run/r/${id}` };
    },
    async status() {
      return { status: "COMPLETED" };
    },
    async result(responseUrl) {
      const id = responseUrl.split("/").pop()!;
      return { maskUrls: [`https://mock.fal.local/${encodeURIComponent(reqToMask.get(id) ?? maskWhole)}`], billingUnits: 1 };
    },
    async downloadMask(url, dest) {
      await copyFile(decodeURIComponent(url.replace("https://mock.fal.local/", "")), dest);
    },
  };

  const store = new Store(resolve(root, "data"));
  const engine = new Pipeline(store, undefined, 5, 30000, {}, undefined, undefined, {
    fal: { client: falGateway, concurrency: 3, pollMs: 5, timeoutMs: 30000 },
    flashEnabled: false,
    pollMs: 5,
    timeoutMs: 30000,
  });
  const app = await createServer(engine, false, undefined, undefined, { origin: ORIGIN, proxyToken: PASS_ADMIN, mode: "basic" });
  t.after(() => app.close());

  const up = await app.inject({
    method: "POST",
    url: "/api/images",
    headers: { ...HEADERS, "content-type": "application/octet-stream", "x-video-filename": "front.png" },
    payload: await readFile(imgFile),
  });
  assert.equal(up.statusCode, 201);
  const imageId = up.json().id as string;

  const createDraft = async (viewsCount = 1) => {
    const res = await app.inject({
      method: "POST",
      url: "/api/turntable-drafts",
      headers: HEADERS,
      payload: { name: "repair-test", views: Array.from({ length: viewsCount }, () => ({ imageId })) },
    });
    assert.equal(res.statusCode, 201);
    return res.json();
  };

  const box = { xMin: 0.18, yMin: 0.14, xMax: 0.82, yMax: 0.91 };

  // 1) Pure box hits fracture -> auto-retry with box + missing-center & anchor positive points -> whole recovery
  scenario = "whole";
  let d1 = await createDraft(2);
  let callsBefore = submittedCalls.length;
  await app.inject({
    method: "POST",
    url: `/api/turntable-drafts/${d1.id}/views/${d1.views[0].viewId}/segment`,
    headers: HEADERS,
    payload: { mode: "box", imageId, viewRevision: 1, operationId: randomUUID(), box },
  });
  await engine.idle();
  d1 = (await app.inject({ url: `/api/turntable-drafts/${d1.id}`, headers: HEADERS })).json();
  assert.equal(submittedCalls.length, callsBefore + 2, "initial box + 1 automatic repair retry");
  assert.ok(submittedCalls[callsBefore + 1]!.prompts && submittedCalls[callsBefore + 1]!.prompts!.length >= 2);
  assert.equal(d1.views[0].needsAttention, false);
  assert.equal(d1.views[0].attentionReason, null);
  assert.deepEqual(d1.views[0].selectionPrompts, { mode: "box", box });

  // 2) Plan A: Primary-guided auto on view 2 hits fracture -> 1 fast box+point repair succeeds with 0 auto-segment calls
  callsBefore = submittedCalls.length;
  const autoBefore = autoCalls;
  await app.inject({
    method: "POST",
    url: `/api/turntable-drafts/${d1.id}/views/${d1.views[1].viewId}/segment`,
    headers: HEADERS,
    payload: { mode: "auto", guideFromPrimary: true, imageId, viewRevision: 1, operationId: randomUUID() },
  });
  await engine.idle();
  d1 = (await app.inject({ url: `/api/turntable-drafts/${d1.id}`, headers: HEADERS })).json();
  assert.equal(submittedCalls.length, callsBefore + 2, "guided box + 1 fast repair retry");
  assert.equal(autoCalls, autoBefore, "must NOT fall back to auto-segment when guided repair succeeds");
  assert.equal(d1.views[1].needsAttention, false);

  // A legacy view can carry an RGB-confirmed defect that binary geometry alone cannot reproduce.
  const oldReview = await store.get<TurntableDraftRecord>("turntable-drafts", d1.id);
  const original = oldReview.views[0]!;
  const reviewable = oldReview.views[1]!;
  original.needsAttention = true;
  original.attentionReason = "MASK_DEFECTIVE";
  reviewable.needsAttention = true;
  reviewable.attentionReason = "TRUNCATED";
  await store.save("turntable-drafts", oldReview);
  const reconfirm = await app.inject({
    method: "PATCH", url: `/api/turntable-drafts/${oldReview.id}`, headers: HEADERS,
    payload: {
      expectedRevision: oldReview.revision,
      selectCandidates: oldReview.views.map(v => ({ viewId: v.viewId, candidateId: v.selectedCandidateId })),
    },
  });
  assert.equal(reconfirm.statusCode, 200);
  assert.equal(reconfirm.json().views[0].attentionReason, "MASK_DEFECTIVE");
  assert.equal(reconfirm.json().views[1].needsAttention, false, "clean geometry with a truncation warning remains manually selectable");

  // 3) Complementary flip -> zero-extra-cost deterministic bridge union recovers cleanly
  scenario = "bridge";
  let d2 = await createDraft(1);
  callsBefore = submittedCalls.length;
  await app.inject({
    method: "POST",
    url: `/api/turntable-drafts/${d2.id}/views/${d2.views[0].viewId}/segment`,
    headers: HEADERS,
    payload: { mode: "box", imageId, viewRevision: 1, operationId: randomUUID(), box },
  });
  await engine.idle();
  d2 = (await app.inject({ url: `/api/turntable-drafts/${d2.id}`, headers: HEADERS })).json();
  assert.equal(submittedCalls.length, callsBefore + 2);
  assert.equal(d2.views[0].needsAttention, false, "complementary belly retry should bridge with initial head+feet cleanly");
  assert.equal(d2.views[0].attentionReason, null);

  // 4) Retry leaks background -> rejected safely, falls back to initial mask with MASK_DEFECTIVE
  scenario = "leak";
  let d3 = await createDraft(1);
  callsBefore = submittedCalls.length;
  await app.inject({
    method: "POST",
    url: `/api/turntable-drafts/${d3.id}/views/${d3.views[0].viewId}/segment`,
    headers: HEADERS,
    payload: { mode: "box", imageId, viewRevision: 1, operationId: randomUUID(), box },
  });
  await engine.idle();
  d3 = (await app.inject({ url: `/api/turntable-drafts/${d3.id}`, headers: HEADERS })).json();
  assert.equal(submittedCalls.length, callsBefore + 2);
  assert.equal(d3.views[0].needsAttention, true);
  assert.equal(d3.views[0].attentionReason, "MASK_DEFECTIVE");

  // 5) Retry remains fractured -> strictly capped at 1 retry, flagged MASK_DEFECTIVE
  scenario = "still_fractured";
  let d4 = await createDraft(1);
  callsBefore = submittedCalls.length;
  await app.inject({
    method: "POST",
    url: `/api/turntable-drafts/${d4.id}/views/${d4.views[0].viewId}/segment`,
    headers: HEADERS,
    payload: { mode: "box", imageId, viewRevision: 1, operationId: randomUUID(), box },
  });
  await engine.idle();
  d4 = (await app.inject({ url: `/api/turntable-drafts/${d4.id}`, headers: HEADERS })).json();
  assert.equal(submittedCalls.length, callsBefore + 2, "must cap auto-repair at 1 retry");
  assert.equal(d4.views[0].needsAttention, true);
  assert.equal(d4.views[0].attentionReason, "MASK_DEFECTIVE");

  // 6) User-supplied point/box+prompts hitting fracture -> must NOT auto-retry (respects explicit user points)
  scenario = "whole";
  let d5 = await createDraft(1);
  callsBefore = submittedCalls.length;
  await app.inject({
    method: "POST",
    url: `/api/turntable-drafts/${d5.id}/views/${d5.views[0].viewId}/segment`,
    headers: HEADERS,
    payload: { mode: "point", imageId, viewRevision: 1, operationId: randomUUID(), prompts: [{ x: 0.5, y: 0.3, label: 1 }] },
  });
  await engine.idle();
  d5 = (await app.inject({ url: `/api/turntable-drafts/${d5.id}`, headers: HEADERS })).json();
  assert.equal(submittedCalls.length, callsBefore + 1, "manual point mode must NOT auto-retry");
  assert.equal(d5.views[0].needsAttention, true);
  assert.equal(d5.views[0].attentionReason, "MASK_DEFECTIVE");

  // 7) Crash-recovery guard: persisted repairAttempted=true without repairFalRequestId must NOT re-POST on restart
  const ops = await store.list<{ id: string; draftId: string; state: string; repairAttempted?: boolean; repairFalRequestId?: string }>("turntable-ops");
  const d4Op = ops.find(o => o.draftId === d4.id);
  assert.ok(d4Op);
  d4Op.state = "processing";
  d4Op.repairAttempted = true;
  delete d4Op.repairFalRequestId;
  await store.save("turntable-ops", d4Op);

  callsBefore = submittedCalls.length;
  const restarted = new Pipeline(store, undefined, 5, 30000, {}, undefined, undefined, {
    fal: { client: falGateway, concurrency: 3, pollMs: 5, timeoutMs: 30000 },
    flashEnabled: false,
    pollMs: 5,
    timeoutMs: 30000,
  });
  await restarted.initialize();
  await restarted.idle();
  assert.equal(submittedCalls.length, callsBefore, "restart with uncertain repairAttempted must NEVER submit another paid repair POST");
});
