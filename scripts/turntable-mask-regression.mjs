// Offline only. Match human-reviewed references by content, never by a private job ID.
// Run with node --import tsx scripts/turntable-mask-regression.mjs [--review] [--data <store>]...
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { ROOT } from "../apps/api/src/env.ts";
import { mapNormalizedPoint } from "../apps/api/src/fal.ts";
import { analyzeBinaryMask, inspectMaskQuality } from "../apps/api/src/turntable-filter.ts";
import { repairTurntableMask } from "../apps/api/src/turntable-mask-repair.ts";
import { repairMaskPixels } from "../apps/api/src/turntable-drafts.ts";
import { Store } from "../apps/api/src/store.ts";
import { stageReview, writeReviewIndex } from "./turntable-mask-review.mjs";

const execute = promisify(execFile);
const manifest = JSON.parse(await readFile(new URL("../tests/fixtures/turntable-mask-regression.json", import.meta.url), "utf8"));
const affectedGroups = new Set(manifest.filter(entry => entry.expected === "bad").map(entry => entry.set));
const frozen = new Map(manifest.filter(entry => entry.signature).map(entry => [entry.signature, entry]));
const assembled = new Map(manifest.filter(entry => entry.sourceHash).map(entry => [entry.sourceHash, entry]));
const samples = new Map();
const hashCache = new Map();
const validName = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const ffmpeg = process.env.FFMPEG_PATH?.trim() ? resolve(ROOT, process.env.FFMPEG_PATH.trim()) : "ffmpeg";
const reviewRoot = join(ROOT, ".tmp", "turntable-mask-repair-review");
let scratch;

async function directories(root) {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries.filter(entry => entry.isDirectory()).map(entry => join(root, entry.name));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function readOptional(path) {
  try { return await readFile(path); }
  catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function hash(path) {
  if (!hashCache.has(path)) {
    const bytes = await readOptional(path);
    hashCache.set(path, bytes && createHash("sha256").update(bytes).digest());
  }
  return hashCache.get(path);
}

async function matchReference(source, mask, white, context) {
  const hashes = await Promise.all([source, mask, white].map(hash));
  if (hashes.some(value => !value)) return;
  // Include the frozen white image so two jobs using the same source and mask remain distinguishable.
  const entry = frozen.get(createHash("sha256").update(Buffer.concat(hashes)).digest("hex"));
  if (entry && (!samples.has(entry) || context)) samples.set(entry, { source, masks: [mask], context });
}

async function discover(root) {
  for (const folder of await directories(join(root, "turntable-jobs"))) {
    const record = await readOptional(join(folder, "record.json"));
    if (!record) continue;
    const job = JSON.parse(record);
    const context = { root, folder, job };
    for (const view of job.snapshot?.views ?? []) {
      if (!validName(view.imageId) || !validName(view.slotId)) continue;
      const source = join(root, "images", view.imageId, "source.png");
      const file = view.slotId + ".png";
      await matchReference(source, join(folder, "masks", file), join(folder, "inputs", file), { group: context, viewId: view.viewId });
    }
  }
  for (const folder of await directories(join(root, "turntable-drafts"))) {
    const record = await readOptional(join(folder, "record.json"));
    if (!record) continue;
    for (const view of JSON.parse(record).views ?? []) {
      if (!validName(view.imageId) || !validName(view.viewId)) continue;
      const source = join(root, "images", view.imageId, "source.png");
      const viewDir = join(folder, "views", view.viewId);
      const manual = assembled.get((await hash(source))?.toString("hex"));
      const manualParts = new Map();
      for (const candidate of view.candidates ?? []) {
        // Historical maskFile uses repo-relative paths; accept only this view's candidate PNGs.
        const filename = candidate.maskFile?.split("/").at(-1);
        if (typeof filename !== "string" || !/^[a-zA-Z0-9_-]+\.png$/.test(filename)) continue;
        const mask = join(viewDir, "candidates", filename);
        if (view.selectedCandidateId === candidate.candidateId) {
          await matchReference(source, mask, join(viewDir, "preview-full.png"));
        }
        if (manual) {
          const digest = (await hash(mask))?.toString("hex");
          if (manual.maskHashes.includes(digest)) manualParts.set(digest, mask);
        }
      }
      if (manual && manualParts.size === manual.maskHashes.length) {
        samples.set(manual, { source, masks: manual.maskHashes.map(key => manualParts.get(key)) });
      }
    }
  }
}

async function decode(file, width, height, format) {
  const size = width * height * (format === "gray" ? 1 : 3);
  const { stdout } = await execute(ffmpeg, [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-protocol_whitelist", "file,pipe", "-i", file,
    "-frames:v", "1", "-vf", `scale=${width}:${height}:flags=bilinear,format=${format}`,
    "-f", "rawvideo", "-pix_fmt", format, "pipe:1",
  ], { encoding: "buffer", windowsHide: true, maxBuffer: size + 65536, timeout: 30000 });
  if (stdout.length !== size) throw new Error("PIXEL_DIMENSIONS");
  return stdout;
}

async function replayGroup(group) {
  if (group.replay) return group.replay;
  const { job, root, folder } = group;
  if (!validName(job.draftId) || job.snapshot.views.some(view => !validName(view.imageId) || !validName(view.slotId))) {
    throw new Error("INVALID_FROZEN_RECORD");
  }
  const old = JSON.parse(await readFile(join(root, "turntable-drafts", job.draftId, "record.json"), "utf8"));
  // A rename does not change a frozen selection. Verify each selection version and identity
  // below before using its prompts, even when the current draft revision still matches.
  if (old.revision < job.draftRevision || (old.owner ?? "") !== (job.owner ?? "")) throw new Error("FROZEN_DRAFT_MISMATCH");
  const store = new Store(scratch), id = randomUUID(), views = [], byView = new Map();
  for (const frozen of job.snapshot.views) {
    const oldView = old.views.find(view => view.viewId === frozen.viewId);
    const selected = oldView?.candidates.find(item => item.candidateId === frozen.selectedCandidateId);
    if (!selected || oldView.selectionVersion !== frozen.selectionVersion || oldView.selectedCandidateId !== selected.candidateId || oldView.imageId !== frozen.imageId) {
      throw new Error("FROZEN_SELECTION_MISMATCH");
    }
    const imageId = randomUUID(), viewId = randomUUID(), selectedId = randomUUID();
    const maskFile = `views/${viewId}/candidates/selected.png`;
    const maskPath = store.path("turntable-drafts", id, maskFile), srcPath = store.path("images", imageId, "source.png");
    await Promise.all([mkdir(dirname(maskPath), { recursive: true }), mkdir(dirname(srcPath), { recursive: true })]);
    await Promise.all([copyFile(join(folder, "masks", frozen.slotId + ".png"), maskPath),
      copyFile(join(root, "images", frozen.imageId, "source.png"), srcPath)]);
    const candidate = { ...selected, candidateId: selectedId, maskFile, pixelBox: frozen.pixelBox };
    const view = { ...oldView, viewId, imageId, role: frozen.role, meta: frozen.sourceMeta, selectedCandidateId: selectedId, candidates: [candidate] };
    views.push(view);
    byView.set(frozen.viewId, view);
  }
  const draft = { id, owner: "offline", revision: job.draftRevision, views,
    primaryViewId: byView.get(old.primaryViewId)?.viewId, startViewId: byView.get(old.startViewId)?.viewId };
  group.replay = { store, draft, byView };
  return group.replay;
}

function qualityOf(gray, width, height) {
  const stats = analyzeBinaryMask(gray, width, height);
  if (!stats.pixelBox) return { defective: true, defectReasons: ["EMPTY_MASK"] };
  return inspectMaskQuality(stats.bits, width, height, stats.pixelBox, stats.areaPixels);
}

function foregroundIou(mask, reference) {
  let both = 0, either = 0;
  for (let i = 0; i < mask.length; i++) {
    const a = mask[i] >= 128, b = reference[i] >= 128;
    if (a || b) either++;
    if (a && b) both++;
  }
  return either ? both / either : 0;
}

async function assess({ source, masks, context }, entry, review, knownGoodMask) {
  const png = await readFile(source);
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  const size = width * height;
  const gray = new Uint8Array(size);
  // Stream decoded pixels to memory. Source images, masks and local snapshots stay read-only.
  for (const mask of masks) {
    const stdout = await decode(mask, width, height, "gray");
    if (masks.length === 1) gray.set(stdout);
    else for (let p = 0; p < size; p++) gray[p] = Math.max(gray[p], stdout[p]);
  }
  // Match the 512px RGB image in the production segmentation path.
  const scale = Math.min(1, 512 / Math.max(width, height));
  const sw = Math.max(16, Math.round(width * scale)), sh = Math.max(16, Math.round(height * scale));
  const rgb = await decode(source, sw, sh, "rgb24");
  const quality = qualityOf(gray, width, height);
  const input = gray.slice();
  const smallSource = { rgb, width: sw, height: sh };
  let originalRgb;
  const loadNative = () => originalRgb ??= decode(source, width, height, "rgb24");
  const primitive = repairTurntableMask(input, width, height, smallSource);
  if (!primitive && !Buffer.from(gray).equals(input)) throw new Error("MUTATED_WITHOUT_RETURN");
  let primitiveChanged = 0;
  if (primitive) for (let i = 0; i < size; i++) if (primitive[i] !== gray[i]) primitiveChanged++;
  // Invoke the actual production check/repair path. Only this job's frozen selections are visible in its throwaway store.
  const replay = context && await replayGroup(context.group);
  const view = replay?.byView.get(context.viewId) ?? { meta: { width, height }, candidates: [] };
  const stats = analyzeBinaryMask(gray, width, height);
  const candidate = await repairMaskPixels(replay?.store ?? new Store(scratch), replay?.draft ?? { views: [view] },
    view, { data: gray.slice(), pixelBox: stats.pixelBox, areaRatio: stats.areaRatio, areaPixels: stats.areaPixels },
    async () => smallSource, !!replay, view.candidates[0]?.maskDefective, { loadNative });
  let rejectedPrimitive;
  if (primitive && quality.defective && !candidate) {
    const negativeHits = (view.selectionPrompts?.prompts ?? []).filter(point => {
      const { x, y } = mapNormalizedPoint(point, width, height);
      return point.label === 0 && primitive[y * width + x] >= 128;
    }).length;
    rejectedPrimitive = { reasons: qualityOf(primitive, width, height).defectReasons, negativeHits };
  }
  const after = candidate?.data ?? gray;
  if (after.length !== size) throw new Error("REPAIR_DIMENSIONS");
  let changed = 0, added = 0, removed = 0;
  for (let i = 0; i < size; i++) {
    if (gray[i] !== after[i]) changed++;
    if (gray[i] < 128 && after[i] >= 128) added++;
    if (gray[i] >= 128 && after[i] < 128) removed++;
  }
  const finalQuality = changed ? qualityOf(after, width, height) : quality;
  const digest = createHash("sha256").update(after).digest("hex");
  const manual = entry.repairReview;
  // A new mask that passes topology checks still requires a visual label tied to these exact pixels.
  let visual = changed ? "unreviewed" : "unchanged";
  const matchedReview = manual?.graySha256 === digest ? manual : undefined;
  if (matchedReview) visual = matchedReview.verdict;
  let folder;
  if (review && (affectedGroups.has(entry.set) || entry.expected !== "good" || changed)) {
    folder = await stageReview(ffmpeg, reviewRoot, entry, width, height,
      await loadNative(), gray, after, digest);
  }
  let referenceIou;
  if (knownGoodMask && entry.expected === "bad") {
    // A reviewed good selection on the identical source photo is a comparison reference, not pixel-level truth.
    const reference = await decode(knownGoodMask, width, height, "gray");
    referenceIou = [foregroundIou(gray, reference), foregroundIou(after, reference)];
  }
  return { quality, finalQuality, visual, changed, added, removed, digest, folder, referenceIou, primitiveChanged, matchedReview, rejectedPrimitive };
}

async function main() {
  const args = process.argv.slice(2), roots = [];
  let review = false;
  for (let n = 0; n < args.length; n++) {
    if (args[n] === "--review") { review = true; continue; }
    if (args[n] !== "--data" || !args[n + 1] || args[n + 1].startsWith("--")) {
      console.error("Usage: node --import tsx scripts/turntable-mask-regression.mjs [--review] [--data <local-store>]...");
      return 2;
    }
    roots.push(resolve(args[++n]));
  }
  if (!roots.length) {
    roots.push(join(ROOT, "data"));
    for (const run of await directories(join(ROOT, ".tmp", "turntable-smoke"))) roots.push(join(run, "data"));
  }
  for (const root of roots) await discover(root);
  await mkdir(join(ROOT, ".tmp"), { recursive: true });
  scratch = await mkdtemp(join(ROOT, ".tmp", "turntable-replay-"));
  const goodOnSamePhoto = new Map();
  for (const [entry, sample] of samples) {
    if (entry.expected === "good" && sample.masks.length === 1) {
      goodOnSamePhoto.set((await hash(sample.source)).toString("hex"), sample.masks[0]);
    }
  }

  let missedBad = 0, blockedGood = 0, detectedBad = 0, passedGood = 0, uncertain = 0;
  const unique = new Map();
  for (const entry of manifest) {
    const sample = samples.get(entry);
    if (!sample) continue;
    const sourceHash = (await hash(sample.source)).toString("hex");
    const maskHashes = await Promise.all(sample.masks.map(async mask => (await hash(mask)).toString("hex")));
    const key = [sourceHash, ...maskHashes.sort()].join(":");
    let input = unique.get(key);
    if (!input) {
      input = { ...await assess(sample, entry, review, goodOnSamePhoto.get(sourceHash)), entry, expected: entry.expected, labels: [] };
      unique.set(key, input);
    }
    if (input.expected !== entry.expected) throw new Error("CONFLICTING_VISUAL_LABELS");
    input.labels.push(entry.set + "/" + entry.role);
    const { quality } = input;
    if (entry.expected === "bad") quality.defective ? detectedBad++ : missedBad++;
    else if (entry.expected === "good") quality.defective ? blockedGood++ : passedGood++;
    else uncertain++;
    console.log(`${entry.set}/${entry.role}  human=${entry.expected}  gate=${quality.defective ? "block" : "allow"}->${input.finalQuality.defective ? "block" : "allow"}  rawPrimitiveChanged=${input.primitiveChanged} changed=${input.changed} added=${input.added} removed=${input.removed} visual=${input.visual}  ${entry.note}`);
    if (input.visual === "unreviewed") console.log("  graySha256=" + input.digest);
    if (input.matchedReview) console.log("  复核：" + input.matchedReview.note);
    if (input.referenceIou) console.log("  IoU to reviewed selection on identical photo: " + input.referenceIou.map(iou => iou.toFixed(5)).join(" -> "));
    if (input.rejectedPrimitive) console.log("  withheld primitive: " + JSON.stringify(input.rejectedPrimitive));
  }
  const missing = manifest.filter(entry => !samples.has(entry));
  console.log(`matched=${samples.size}/${manifest.length} caughtBad=${detectedBad} missedBad=${missedBad} passedGood=${passedGood} blockedGood=${blockedGood} uncertain=${uncertain}`);
  const distinct = [...unique.values()];
  if (review) await writeReviewIndex(reviewRoot, distinct.filter(input => input.folder));
  for (const input of distinct.filter(input => input.labels.length > 1)) {
    console.log("Repeated source/mask pair: " + input.labels.join(" = "));
  }
  const count = (expected, defective) => distinct.filter(input => input.expected === expected && input.quality.defective === defective).length;
  console.log(`uniqueInputs=${distinct.length} caughtBad=${count("bad", true)} missedBad=${count("bad", false)} passedGood=${count("good", false)} blockedGood=${count("good", true)} uncertain=${count("uncertain", true) + count("uncertain", false)}`);
  const good = distinct.filter(input => input.expected === "good");
  const bad = distinct.filter(input => input.expected === "bad");
  const kept = good.filter(input => !input.changed).length;
  const improved = bad.filter(input => input.changed && !input.finalQuality.defective && input.visual === "improved").length;
  const partial = bad.filter(input => input.changed && input.visual === "partial").length;
  const pendingReview = bad.filter(input => input.visual === "unreviewed").length;
  const wronglyReleased = bad.filter(input => !input.finalQuality.defective && input.visual !== "improved").length;
  const lostReviewedRepair = bad.filter(input => input.entry.repairReview?.verdict === "improved" && (input.visual !== "improved" || input.finalQuality.defective)).length;
  console.log(`repairUnique: goodByteExact=${kept}/${good.length} visuallyImprovedAndAllowed=${improved}/${bad.length} partialImprovement=${partial} stillBlocked=${bad.filter(input => input.finalQuality.defective).length} pendingReview=${pendingReview} releasedWithoutVisualPass=${wronglyReleased}`);
  if (missing.length) {
    console.error("INCOMPLETE: reviewed local references unavailable (" + missing.map(entry => entry.set + "/" + entry.role).join(", ") + ").");
    return 2;
  }
  return missedBad || blockedGood || kept !== good.length || pendingReview || wronglyReleased || lostReviewedRepair ? 1 : 0;
}

try { process.exitCode = await main(); }
catch {
  console.error("INCOMPLETE: could not read or decode the local corpus. Check the data stores and FFmpeg installation.");
  process.exitCode = 2;
}
finally {
  if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
