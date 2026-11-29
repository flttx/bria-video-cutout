import "../apps/api/src/env.ts";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { createServer } from "../apps/api/src/app.ts";
import { falSettings } from "../apps/api/src/fal.ts";
import { klingSettings } from "../apps/api/src/kling.ts";
import { Pipeline } from "../apps/api/src/pipeline.ts";
import { Store } from "../apps/api/src/store.ts";
import { TurntableAssetProvider, turntableAssetSettings } from "../apps/api/src/turntable-assets.ts";

// Manual real-upstream smoke test script (not run in default CI).
// Never prints API keys, signed URLs, or raw upstream error bodies.
const args = process.argv.slice(2);
const submitFlash = args.includes("--submit-flash");
const dirIndex = args.indexOf("--dir");
const sampleDirs = [];
if (dirIndex >= 0 && args[dirIndex + 1]) {
  sampleDirs.push(resolve(args[dirIndex + 1]));
} else {
  const baseDir = resolve(".tmp/turntable-samples");
  const entries = await readdir(baseDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory()) sampleDirs.push(resolve(baseDir, entry.name));
  }
}

if (!sampleDirs.length) {
  console.error("Usage: node --import tsx scripts/turntable-smoke.mjs --dir <sample-dir> [--submit-flash]");
  process.exit(1);
}

const fal = falSettings(process.env);
if (!fal) {
  console.error("FAL_API_KEY is required in apps/api/.env or environment.");
  process.exit(1);
}
const kling = klingSettings(process.env);
if (submitFlash && !kling) {
  console.error("KLING_API_KEY is required when --submit-flash is enabled.");
  process.exit(1);
}

const assets = new TurntableAssetProvider(turntableAssetSettings(process.env));
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const outRoot = resolve(".tmp/turntable-smoke", runId);
const store = new Store(resolve(outRoot, "data"));
const engine = new Pipeline(store, undefined, 3000, 1_800_000, {}, undefined, kling, {
  fal,
  flashEnabled: submitFlash && !!kling,
  assets,
  pollMs: 3000,
  timeoutMs: 1_800_000,
});
const app = await createServer(engine, false);
const headers = { "x-cutout-client": "1" };

async function findAngleFile(dir, role) {
  const files = await readdir(dir);
  const match = files.find(f => new RegExp(`^${role}\\.(png|jpe?g)$`, "i").test(f));
  return match ? resolve(dir, match) : null;
}

const summary = [];
try {
  for (const dir of sampleDirs) {
    const name = basename(dir);
    const roles = ["front", "side1", "back", "side2"];
    const found = [];
    for (const role of roles) {
      const file = await findAngleFile(dir, role);
      if (file) found.push({ role, file });
    }
    if (found.length < 2) {
      console.warn(`Skipping ${name}: fewer than 2 angle images found.`);
      continue;
    }

    const sampleOut = resolve(outRoot, name);
    await mkdir(sampleOut, { recursive: true });
    console.log(`\n=== Running turntable smoke for [${name}] (${found.length} views, flash=${submitFlash}) ===`);

    const viewInputs = [];
    for (const item of found) {
      const ext = extname(item.file).toLowerCase() || ".jpg";
      const up = await app.inject({
        method: "POST",
        url: "/api/images",
        headers: { ...headers, "content-type": "application/octet-stream", "x-video-filename": `${item.role}${ext}` },
        payload: await readFile(item.file),
      });
      if (up.statusCode !== 201) throw new Error(`Upload failed (${item.role}): ${up.statusCode} ${up.body}`);
      viewInputs.push({ imageId: up.json().id, role: item.role });
    }

    const created = await app.inject({
      method: "POST",
      url: "/api/turntable-drafts",
      headers,
      payload: { name, views: viewInputs, primaryViewIndex: 0, startViewIndex: 0 },
    });
    if (created.statusCode !== 201) throw new Error(`Create draft failed: ${created.statusCode} ${created.body}`);
    let draft = created.json();

    // Segment front view with center positive point
    const frontView = draft.views[0];
    const t0 = Date.now();
    const segFront = await app.inject({
      method: "POST",
      url: `/api/turntable-drafts/${draft.id}/views/${frontView.viewId}/segment`,
      headers,
      payload: {
        mode: "point",
        imageId: frontView.imageId,
        viewRevision: frontView.viewRevision,
        operationId: randomUUID(),
        prompts: [{ x: 0.5, y: 0.52, label: 1 }],
      },
    });
    if (segFront.statusCode !== 202) throw new Error(`Front segment failed: ${segFront.statusCode} ${segFront.body}`);
    await engine.idle();
    const frontMs = Date.now() - t0;

    // Parallel auto-segment for remaining views
    draft = (await app.inject({ url: `/api/turntable-drafts/${draft.id}` })).json();
    const tAuto = Date.now();
    await Promise.all(
      draft.views.slice(1).map(v =>
        app.inject({
          method: "POST",
          url: `/api/turntable-drafts/${draft.id}/views/${v.viewId}/segment`,
          headers,
          payload: {
            mode: "auto",
            imageId: v.imageId,
            viewRevision: v.viewRevision,
            operationId: randomUUID(),
          },
        }),
      ),
    );
    await engine.idle();
    const autoMs = Date.now() - tAuto;

    draft = (await app.inject({ url: `/api/turntable-drafts/${draft.id}` })).json();
    const viewReport = [];
    for (const v of draft.views) {
      let previewSaved = null;
      if (v.previewUrl) {
        const prev = await app.inject({ url: `${v.previewUrl}&size=full` });
        if (prev.statusCode === 200) {
          const dest = resolve(sampleOut, `${v.role}-preview.png`);
          await writeFile(dest, prev.rawPayload);
          previewSaved = dest;
        }
      }
      viewReport.push({
        role: v.role,
        segmentState: v.segmentState,
        needsAttention: v.needsAttention,
        attentionReason: v.attentionReason,
        lastError: v.lastError,
        candidateCount: v.candidates.length,
        primaryCount: v.candidates.filter(c => c.kind === "primary").length,
        variantCount: v.candidates.filter(c => c.kind === "variant").length,
        selectedCandidateId: v.selectedCandidateId,
        previewSaved,
      });
    }

    let flashReport = null;
    if (submitFlash && draft.readyForGeneration) {
      const tFlash = Date.now();
      const jobRes = await app.inject({
        method: "POST",
        url: "/api/turntable-jobs",
        headers,
        payload: { draftId: draft.id, revision: draft.revision, operationId: randomUUID() },
      });
      if (jobRes.statusCode !== 202) throw new Error(`Job submit failed: ${jobRes.statusCode} ${jobRes.body}`);
      const jobId = jobRes.json().id;
      await engine.idle();
      const jobFinal = (await app.inject({ url: `/api/turntable-jobs/${jobId}` })).json();
      let videoSaved = null;
      if (jobFinal.state === "completed") {
        videoSaved = resolve(sampleOut, "result.mp4");
        await copyFile(store.path("turntable-jobs", jobId, "result.mp4"), videoSaved);
      }
      flashReport = {
        jobId,
        state: jobFinal.state,
        elapsedMs: Date.now() - tFlash,
        meta: jobFinal.meta,
        error: jobFinal.error,
        videoSaved,
      };
    }

    const entry = { name, draftId: draft.id, readyForGeneration: draft.readyForGeneration, frontMs, autoMs, views: viewReport, flash: flashReport };
    summary.push(entry);
    console.log(JSON.stringify(entry, null, 2));
  }

  await writeFile(resolve(outRoot, "summary.json"), JSON.stringify({ runId, submitFlash, summary }, null, 2));
  console.log(`\nSmoke summary written to: ${resolve(outRoot, "summary.json")}`);
} finally {
  await app.close();
}
