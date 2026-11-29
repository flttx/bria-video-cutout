import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, copyFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { preview } from "vite";
import { createServer } from "../apps/api/src/app.ts";
import { command } from "../apps/api/src/media.ts";
import { Pipeline } from "../apps/api/src/pipeline.ts";
import { Store } from "../apps/api/src/store.ts";

const root = resolve(".tmp/turntable-browser", randomUUID());
await mkdir(root, { recursive: true });

async function makeColorImg(file, color) {
  await command("ffmpeg", ["-y", "-f", "lavfi", "-i", `color=${color}:s=360x640,drawbox=x=90:y=120:w=180:h=380:color=0xffffff:t=fill`, "-frames:v", "1", file], 30000);
}
async function makeMask(file, x0, y0, x1, y1) {
  const raw = file + ".raw";
  const buf = Buffer.alloc(360 * 640);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) buf[y * 360 + x] = 255;
  await writeFile(raw, buf);
  await command("ffmpeg", ["-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", "360x640", "-i", raw, "-frames:v", "1", "-c:v", "png", file], 30000);
}

const imgs = [
  resolve(root, "front.png"),
  resolve(root, "side1.png"),
  resolve(root, "back.png"),
  resolve(root, "side2.png"),
];
await makeColorImg(imgs[0], "0x1e6091");
await makeColorImg(imgs[1], "0x21679b");
await makeColorImg(imgs[2], "0x1b5885");
await makeColorImg(imgs[3], "0x246fa3");

const maskMain = resolve(root, "mask-main.png");
const maskAlt = resolve(root, "mask-alt.png");
await (async () => {
  const raw = maskMain + ".raw";
  const buf = Buffer.alloc(360 * 640);
  for (let y = 120; y <= 500; y++) for (let x = 90; x <= 270; x++) buf[y * 360 + x] = 255;
  for (let y = 240; y <= 320; y++) for (let x = 271; x <= 295; x++) buf[y * 360 + x] = 255;
  await writeFile(raw, buf);
  await command("ffmpeg", ["-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", "360x640", "-i", raw, "-frames:v", "1", "-c:v", "png", maskMain], 30000);
})();
await makeMask(maskAlt, 90, 120, 270, 500);

const generatedVideo = resolve(root, "kling-flash-raw.mp4");
await command("ffmpeg", [
  "-y",
  "-f", "lavfi", "-i", "color=c=white:s=720x1280:r=24:d=6,drawbox=x=200:y=320:w=320:h=680:color=0x2a9d8f:t=fill",
  "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
  "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
  "-c:a", "aac", "-shortest",
  generatedVideo,
], 60000);

let falPointCalls = 0;
let falAutoCalls = 0;
let klingCalls = 0;
const reqMasks = new Map();

const falGateway = {
  async submitPointBox() {
    falPointCalls++;
    const id = `pt-${falPointCalls}`;
    reqMasks.set(id, [maskMain]);
    return { requestId: id, statusUrl: `https://queue.fal.run/s/${id}`, responseUrl: `https://queue.fal.run/r/${id}` };
  },
  async submitAutoSegment() {
    falAutoCalls++;
    const id = `auto-${falAutoCalls}`;
    reqMasks.set(id, [maskMain, maskAlt]);
    return { requestId: id, statusUrl: `https://queue.fal.run/s/${id}`, responseUrl: `https://queue.fal.run/r/${id}` };
  },
  async status() {
    return { status: "COMPLETED" };
  },
  async result(url) {
    const id = url.split("/").pop();
    return { maskUrls: (reqMasks.get(id) ?? [maskMain]).map(f => `https://mock.fal.local/${encodeURIComponent(f)}`), billingUnits: 1 };
  },
  async downloadMask(url, dest) {
    await copyFile(decodeURIComponent(url.replace("https://mock.fal.local/", "")), dest);
  },
};

const klingGateway = {
  region: "china",
  async submit() {
    throw new Error("unused");
  },
  async submitOmniFlash() {
    klingCalls++;
    return `flash-browser-${klingCalls}`;
  },
  async query(id) {
    return { id, status: "succeeded", url: "https://example.invalid/private-flash.mp4", usage: { outputDuration: 6, creditsUsed: 3.6 } };
  },
  async download(_url, dest) {
    await copyFile(generatedVideo, dest);
  },
};

const token = "synthetic-turntable-browser-password-32";
const origin = "http://127.0.0.1:5196";
const engine = new Pipeline(new Store(resolve(root, "data")), undefined, 10, 60000, {}, undefined, klingGateway, {
  fal: { client: falGateway, concurrency: 3, pollMs: 10, timeoutMs: 30000 },
  flashEnabled: true,
  pollMs: 10,
  timeoutMs: 30000,
});
const app = await createServer(engine, false, undefined, undefined, { origin, proxyToken: token, mode: "basic" });
const address = await app.listen({ host: "127.0.0.1", port: 0 });

let server;
let browser;
try {
  process.env.CUTOUT_API_BASE_URL = address;
  process.env.CUTOUT_API_PATH_PREFIX = "";
  process.env.CUTOUT_API_USERNAME = "admin";
  process.env.CUTOUT_API_PASSWORD = token;
  server = await preview({
    configFile: resolve("apps/web/vite.config.ts"),
    root: resolve("apps/web"),
    mode: "server",
    preview: { host: "127.0.0.1", port: 5196, strictPort: true },
  });

  let executablePath = process.env.BROWSER_TEST_EXECUTABLE;
  if (!executablePath && process.platform === "win32") {
    for (const candidate of [
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    ]) {
      try {
        await access(candidate);
        executablePath = candidate;
        break;
      } catch {}
    }
  }

  browser = await chromium.launch({ headless: true, executablePath });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addInitScript(() => {
    for (const mode of ["auto", "prompt", "points"]) localStorage.setItem(`bria-cutout.guide.${mode}.v1`, "1");
  });

  const forbidden = [];
  const errors = [];
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.hostname !== "127.0.0.1") {
      forbidden.push(url.href);
      return route.abort();
    }
    if (route.request().headers().authorization) forbidden.push("browser-authorization");
    return route.continue();
  });

  const page = await context.newPage();
  page.setDefaultTimeout(60000);
  page.on("pageerror", err => errors.push(err.message));

  await page.goto(origin);
  await page.getByRole("button", { name: "360° 转台视频", exact: true }).click();
  await page.getByRole("heading", { name: /360° 转台视频/ }).waitFor();

  // 1) Upload 4 product images
  await page.getByLabel("选择多角度商品图片").setInputFiles(imgs);
  await page.getByText("草稿 v1 · 4 视角").waitFor();

  // 2) Default manual-first workflow: box-select view 1 -> segments ONLY view 1 (no forced auto-segment on remaining views)
  const canvas = page.getByTestId("turntable-canvas");
  const box = await canvas.boundingBox();
  assert.ok(box && box.width > 50 && box.height > 50);

  await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.25);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.75, { steps: 5 });
  await page.mouse.up();
  await page.getByText(/已框选外框/).waitFor();
  await page.getByRole("button", { name: "确认选区并分割", exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll(".turntable-preview-frame img").length === 1);
  await engine.idle();
  assert.equal(falPointCalls, 1, "confirming view 1 must only segment view 1 without forcing auto-segment on remaining views");

  // 3) Switch to view 2 and verify simplified positive-only point selection (no exclude button)
  await page.locator(".turntable-view-select").nth(1).click();
  assert.equal(await page.getByRole("button", { name: "－ 排除点" }).count(), 0);
  await page.getByRole("button", { name: "点选商品", exact: true }).click();
  const box2 = await canvas.boundingBox();
  assert.ok(box2);
  await canvas.click({ position: { x: box2.width / 2, y: box2.height / 2 } });
  await page.getByText(/已点选 1 处/).waitFor();
  await Promise.all([
    page.waitForResponse(res => res.url().includes("/segment") && res.request().method() === "POST"),
    page.getByRole("button", { name: "确认选区并分割", exact: true }).click(),
  ]);
  await page.waitForFunction(() => document.querySelectorAll(".turntable-preview-frame img").length === 2);
  await engine.idle();
  assert.equal(falPointCalls, 2);

  // 4) Optional explicit auto-segment button for remaining 2 views still works on demand
  await page.getByRole("button", { name: /补分割其余 2 张/ }).click();
  await page.waitForFunction(() => document.querySelectorAll(".turntable-preview-frame img").length === 4);
  await engine.idle();
  assert.equal(falPointCalls, 4, "2 manual views + 2 explicit primary-guided auto views");
  await page.screenshot({ path: resolve(root, "preview-desktop.png"), fullPage: true });

  // A legacy draft can look ready in the browser before its frozen mask is checked on the server.
  const [legacyDraft] = await engine.store.list("turntable-drafts");
  const firstView = legacyDraft.views[0];
  const selected = firstView.candidates.find(c => c.candidateId === firstView.selectedCandidateId);
  const holeFilters = [];
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 5; col++) {
      holeFilters.push(`drawbox=x=${152 + col * 6}:y=${300 + row * 6}:w=3:h=3:color=black:t=fill`);
    }
  }
  await command("ffmpeg", [
    "-y", "-i", maskMain, "-vf", holeFilters.join(","), "-frames:v", "1",
    engine.store.path("turntable-drafts", legacyDraft.id, selected.maskFile),
  ], 30000);
  const generate = page.getByRole("button", { name: "确认并生成 360° 转台视频" });
  const [blocked] = await Promise.all([
    page.waitForResponse(res => res.url().endsWith("/turntable-jobs") && res.request().method() === "POST"),
    generate.click(),
  ]);
  assert.equal(blocked.status(), 422);
  const review = await blocked.json();
  assert.ok(review.unresolvedViews.some(v => v.viewId === firstView.viewId && v.reason === "MASK_REPAIRED_REVIEW"));
  assert.notEqual(review.latestDraft.views[0].selectedCandidateId, selected.candidateId);
  await page.locator(".turntable-view-chip.active").getByText(/1\. 正面/).waitFor();
  await page.getByText(/已本地修复 1 个视角/).waitFor();
  assert.ok(await generate.isEnabled());
  assert.equal(klingCalls, 0);
  await page.getByRole("button", { name: "修复整组选区" }).click();
  await page.getByText("检查完成，选区没有变化。").waitFor();
  assert.equal(falPointCalls, 4, "repair reuses the source photograph and cached masks");

  // 5) Submit 360° Flash generation and verify 9:16 playback, modal viewer, and download
  await generate.click();
  await page.getByRole("link", { name: "导出视频" }).waitFor();
  assert.equal(klingCalls, 1);

  const video = page.getByLabel("360° 转台视频", { exact: true });
  await video.evaluate(v => v.play());
  await page.waitForFunction(() => (document.querySelector('video[aria-label="360° 转台视频"]')?.currentTime ?? 0) > 0.2);

  const checkRatio = async locator => {
    const b = await locator.boundingBox();
    assert.ok(b && Math.abs(b.width / b.height - 9 / 16) < 0.01, `expected 9:16, got ${JSON.stringify(b)}`);
  };
  await checkRatio(video);

  await page.getByRole("button", { name: "查看视频", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "查看视频", exact: true });
  await dialog.waitFor();
  await checkRatio(dialog.getByLabel("360° 转台视频查看"));
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "导出视频" }).click();
  await (await downloadPromise).saveAs(resolve(root, "turntable.mp4"));

  await page.screenshot({ path: resolve(root, "result-desktop.png"), fullPage: true });

  // 6) Verify zero horizontal overflow across responsive viewports
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.equal(fits, true, `Horizontal overflow detected at ${width}px`);
  }
  await page.setViewportSize({ width: 390, height: 900 });
  await page.screenshot({ path: resolve(root, "result-mobile.png"), fullPage: true });

  assert.deepEqual(forbidden, [], `Unexpected external/auth requests: ${forbidden.join(",")}`);
  assert.deepEqual(errors, [], `Page errors: ${errors.join(",")}`);
  console.log(`PASS: turntable browser integration verified (falPoint=${falPointCalls}, falAuto=${falAutoCalls}, kling=${klingCalls}). Evidence: ${root}`);
} finally {
  await browser?.close();
  await server?.httpServer.close();
  await app.close();
}
