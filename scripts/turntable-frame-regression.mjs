// Offline replay of the exact final MP4 and the white reference PNGs that went to Kling.
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { ROOT } from "../apps/api/src/env.ts";
import { TurntableFrameQualityAnalyzer } from "../apps/api/src/turntable-frame-quality.ts";
import { prepareNeighborFrame, findTransientRemnants } from "../apps/api/src/turntable-frame-neighbors.ts";
import { compareFrame, expandFrameLabels } from "./turntable-frame-metrics.mjs";
import { renderFrameReview } from "./turntable-frame-review.mjs";

const exec = promisify(execFile);
const ffmpeg = process.env.FFMPEG_PATH?.trim() ? resolve(ROOT,process.env.FFMPEG_PATH.trim()) : "ffmpeg";
const ffprobe = process.env.FFPROBE_PATH?.trim() ? resolve(ROOT,process.env.FFPROBE_PATH.trim()) : "ffprobe";
const fixtureDir = join(ROOT, "tests", "fixtures");
const reviewDir = join(ROOT, ".tmp", "turntable-frame-regression");
const analysisWidth = 360, analysisHeight = 640;
const filters = `scale=${analysisWidth}:${analysisHeight}:flags=area,format=rgb24`;
const prefix = ["-hide_banner", "-loglevel", "error", "-nostdin", "-xerror", "-protocol_whitelist", "file,pipe"];
const kindNames = { INTERIOR_HOLES: "pinholes", LOWER_DEBRIS: "reflection", SHADOW_GAP: "shadow-block", START_VIEW_MISMATCH: "start_mismatch" };

class CorpusError extends Error {}
function requireEvidence(ok, message) {
  if (!ok) throw new CorpusError(message);
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function discover(root) {
  const base = join(root, "turntable-jobs"), results = new Map();
  for (const folder of await readdir(base, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    const dir = join(base, folder.name);
    try {
      const hash = await digest(join(dir, "result.mp4"));
      const candidates = results.get(hash) ?? [];
      candidates.push(dir);
      results.set(hash, candidates);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  return results;
}

async function matchReferences(dirs, clip) {
  const refs = Object.entries(clip.references);
  requireEvidence(refs.some(([key]) => key === "front") && refs.every(([key, sha]) =>
    /^(front|side1|side2|back|extra[1-8])$/.test(key) && /^[a-f0-9]{64}$/.test(sha)), "Invalid reference fingerprint");
  for (const dir of dirs) {
    let matched = true;
    for (const [slotId, sha] of refs) {
      try {
        if (await digest(join(dir, "inputs", slotId + ".png")) !== sha) matched = false;
      } catch (error) { if (error.code !== "ENOENT") throw error; matched = false; }
    }
    if (matched) return dir;
  }
  throw new CorpusError(clip.name + " 缺少匹配的冻结参考图。");
}

async function referenceFrame(dir, slotId) {
  const expected = analysisWidth * analysisHeight * 3;
  const { stdout } = await exec(ffmpeg, [...prefix, "-i", join(dir, "inputs", slotId + ".png"), "-map", "0:v:0",
    "-vf", filters, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
  { encoding: "buffer", windowsHide: true, maxBuffer: expected + 1024, timeout: 30000 });
  requireEvidence(stdout.length === expected, "参考图解码尺寸异常。");
  return { slotId, rgb: stdout };
}

// The buffer is reused only after the synchronous inspector returns. Inter-frame state is
// owned by the detector; the pipe never buffers an entire decoded 145-frame clip.
async function decodeFrames(video, jpegDir, onFrame) {
  const args = [...prefix, "-y", "-i", video, "-map", "0:v:0", "-vf", filters,
    "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"];
  if (jpegDir) {
    args.push("-map", "0:v:0", "-fps_mode", "passthrough", "-q:v", "2", "-start_number", "0", join(jpegDir, "%04d.jpg"));
  }
  const proc = spawn(ffmpeg, args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  const frame = Buffer.allocUnsafe(analysisWidth * analysisHeight * 3);
  let frameIndex = 0, offset = 0;
  const done = new Promise(resolveDone => {
    proc.on("error", () => resolveDone(-1));
    proc.on("close", code => resolveDone(code));
  });
  try {
    for await (const chunk of proc.stdout) {
      let start = 0;
      while (start < chunk.length) {
        const size = Math.min(frame.length - offset, chunk.length - start);
        chunk.copy(frame, offset, start, start + size);
        start += size;
        offset += size;
        if (offset === frame.length) {
          onFrame(frame, frameIndex++);
          offset = 0;
        }
      }
    }
    requireEvidence(await done === 0 && offset === 0, "视频解码中断，结果未计为完整回归。");
  } finally {
    if (proc.exitCode === null) proc.kill();
    await done;
  }
  return frameIndex;
}

function convertFinding(finding, w, h) {
  const { x, y, width, height } = finding.box;
  requireEvidence(kindNames[finding.kind] && [x,y,width,height].every(Number.isFinite) && width > 0 && height > 0,
    "检测器返回了无效的位置或类别。");
  return {
    kind: kindNames[finding.kind],
    box: [Math.max(0, Math.floor(x*w/analysisWidth)), Math.max(0, Math.floor(y*h/analysisHeight)),
      Math.min(w, Math.ceil((x+width)*w/analysisWidth)), Math.min(h, Math.ceil((y+height)*h/analysisHeight))],
  };
}

function consolidateFindings(findings, width, height) {
  const result = [];
  for (const issue of findings) {
    let box = [...issue.box];
    // A field of tiny reflections below two feet is one region, even if the ground between
    // the feet is clear. Keep detached material on opposite sides of the subject separate.
    const gapX = (issue.kind === "reflection" ? 0.30 : 0.045)*width;
    const gapY = (issue.kind === "reflection" ? 0.10 : 0.035)*height;
    for (let i=result.length-1;i>=0;i--) {
      const prior = result[i], other = prior.box;
      if (prior.kind !== issue.kind || box[0]>other[2]+gapX || other[0]>box[2]+gapX ||
          box[1]>other[3]+gapY || other[1]>box[3]+gapY) continue;
      box = [Math.min(box[0],other[0]),Math.min(box[1],other[1]),Math.max(box[2],other[2]),Math.max(box[3],other[3])];
      result.splice(i,1);
    }
    result.push({kind:issue.kind,box});
  }
  return result;
}

async function inspectClip(dir, clip, render, runDir) {
  const file = join(dir, "result.mp4");
  const { stdout } = await exec(ffprobe, ["-v", "error", "-protocol_whitelist", "file,pipe",
    "-select_streams", "v:0", "-show_frames", "-show_streams", "-show_entries",
    "stream=width,height:frame=best_effort_timestamp_time", "-of", "json", file],
  { windowsHide: true, timeout: 30000, maxBuffer: 4_000_000 });
  const probe = JSON.parse(stdout), { width, height } = probe.streams[0];
  const timestamps = probe.frames.map(frame => Number(frame.best_effort_timestamp_time));
  requireEvidence(width === 720 && height === 1280 && Number.isSafeInteger(clip.frameCount) && clip.frameCount > 0 &&
    timestamps.length === clip.frameCount && timestamps.every((t,i) => Number.isFinite(t) && (i === 0 || t > timestamps[i-1])),
  clip.name + " 的帧数、尺寸或时间戳不匹配。");
  const labels = expandFrameLabels(clip, width, height);
  const references = await Promise.all(Object.keys(clip.references).map(slot => referenceFrame(dir, slot)));
  const analyzer = new TurntableFrameQualityAnalyzer(references, analysisWidth, analysisHeight);
  const frames = [], neighborFrames = [];
  let startView;
  const mediaDir = join(reviewDir,"frames",clip.sha256);
  async function cachedStillsComplete() {
    try {
      const files = new Set(await readdir(mediaDir));
      return Array.from({length:clip.frameCount}, (_, i) => String(i).padStart(4,"0") + ".jpg").every(f => files.has(f));
    } catch (err) { if (err.code === "ENOENT") return false; throw err; }
  }
  const jpegDir = render && !(await cachedStillsComplete()) ? join(runDir, clip.name) : undefined;
  if (jpegDir) await mkdir(jpegDir, { recursive: true });
  const count = await decodeFrames(file, jpegDir, (rgb, index) => {
    const actual = analyzer.inspect(rgb);
    requireEvidence(index === actual.frameIndex && index < labels.length, clip.name + " 帧序号不一致。");
    const poseAlarm = actual.findings.some(f => f.kind === "START_VIEW_MISMATCH");
    if (index === 0) startView = { ...clip.startView, predictedSlot: actual.closestReference,
      predictedMismatch: poseAlarm, correct: clip.startView.verdict === "uncertain" ? null :
      (clip.startView.verdict === "mismatch") === poseAlarm };
    const findings = actual.findings.filter(f => f.kind !== "START_VIEW_MISMATCH").map(f => convertFinding(f, width, height));
    neighborFrames.push(prepareNeighborFrame(rgb,analysisWidth,analysisHeight));
    frames.push({ index, pts: timestamps[index], ...labels[index], findings, closestReference: actual.closestReference });
  });
  requireEvidence(count === labels.length, clip.name + " 未解码全部帧。");
  if (jpegDir) {
    await mkdir(join(reviewDir,"frames"), {recursive:true});
    try { await rename(jpegDir,mediaDir); }
    catch (err) {
      if (!["EEXIST","ENOTEMPTY","EPERM"].includes(err.code)) throw err;
      const existing = new Set(await readdir(mediaDir));
      for (const name of await readdir(jpegDir)) {
        if (!existing.has(name)) await copyFile(join(jpegDir,name),join(mediaDir,name));
      }
      requireEvidence(await cachedStillsComplete(),"原尺寸阅片图未生成完整。");
    }
  }
  const horizon = Math.max(1,Math.min(6,Math.round(0.16 / (timestamps[1]-timestamps[0] || 1/24))));
  let lastRemnants = [];
  for (const f of frames) {
    const sameViewDebris = analyzer.referenceFindings[f.closestReference]?.some(finding => finding.kind === "LOWER_DEBRIS");
    const transient = findTransientRemnants(neighborFrames,f.index,analysisWidth/2,analysisHeight/2,horizon,lastRemnants,sameViewDebris);
    lastRemnants = transient;
    for (const {kind,box} of transient) {
      const sx = width/(analysisWidth/2), sy = height/(analysisHeight/2);
      const mapped = [Math.floor(box.x*sx),Math.floor(box.y*sy),Math.ceil((box.x+box.width)*sx),Math.ceil((box.y+box.height)*sy)];
      f.findings.push({ kind, box:mapped });
    }
    f.findings = consolidateFindings(f.findings,width,height);
    Object.assign(f,compareFrame(labels[f.index], f.findings));
  }
  const referenceFindings = Object.fromEntries(Object.entries(analyzer.referenceFindings)
    .map(([key, issues]) => [key, issues.map(f => convertFinding(f, width, height))]));
  return { name: clip.name, width, height, sha256: clip.sha256, startView, frames, referenceFindings };
}

function summary(frames) {
  const counts = { hit:0, partial:0, miss:0, clear:0, falseAlarm:0, uncertain:0 };
  for (const f of frames) counts[f.outcome]++;
  return counts;
}

async function main() {
  const args = process.argv.slice(2);
  let root = join(ROOT, "data"), render = false, strict = false, comparePath;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--review") render = true;
    else if (args[i] === "--strict") strict = true;
    else if (args[i] === "--data" && args[i+1] && !args[i+1].startsWith("--")) root = resolve(args[++i]);
    else if (args[i] === "--compare" && args[i+1] && !args[i+1].startsWith("--")) comparePath = resolve(args[++i]);
    else throw new CorpusError("Usage: node --import tsx scripts/turntable-frame-regression.mjs [--data DIR] [--review] [--compare REPORT.json] [--strict]");
  }
  const manifest = JSON.parse(await readFile(join(fixtureDir, "turntable-video-frames.json"), "utf8"));
  requireEvidence(manifest.version === 1 && manifest.frameNumberBase === 0 && manifest.clips.length > 0, "无法识别帧标注版本。");
  const names = new Set(), videos = await discover(root), clips = [];
  const runKey = randomUUID(), runDir = join(reviewDir, runKey);
  for (const clip of manifest.clips) {
    requireEvidence(/^[a-z0-9-]+$/.test(clip.name) && !names.has(clip.name) && /^[a-f0-9]{64}$/.test(clip.sha256), "重复的样本或无效摘要。");
    names.add(clip.name);
    requireEvidence(videos.has(clip.sha256), clip.name + " 缺少匹配的最终 MP4。");
    const directory = await matchReferences(videos.get(clip.sha256), clip);
    const result = await inspectClip(directory, clip, render, runDir);
    result.counts = summary(result.frames);
    clips.push(result);
    console.log(clip.name, result.frames.length, JSON.stringify(result.counts));
    for (const f of result.frames.filter(f => f.missed.length || f.extra.length)) {
      console.log(`  #${f.index} ${f.pts.toFixed(3)}s  漏检=${f.missed.join(",") || "无"}  多报=${f.extra.join(",") || "无"}`);
    }
  }
  const frames = clips.flatMap(c => c.frames), totals = summary(frames);
  const report = { version: 1, frameNumberBase: 0, manifestHash:createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
    analysisWidth, analysisHeight, clips, totals };
  let regressions = 0;
  if (comparePath) {
    const old = JSON.parse(await readFile(comparePath,"utf8"));
    requireEvidence(old.version === report.version && old.manifestHash === report.manifestHash &&
      old.clips?.length === clips.length,"基准报告与本次人工标注不同，无法对比。");
    for (const c of clips) {
      const previous = old.clips.find(p => p.sha256 === c.sha256);
      requireEvidence(previous?.frames?.length === c.frames.length,"基准报告缺少帧。");
      for (const frame of c.frames) {
        const before = previous.frames[frame.index];
        requireEvidence(before?.index === frame.index,"基准帧索引不匹配。");
        for (const [field,name] of [["missed","漏检"],["extra","多报"]]) {
          const retained = [...before[field]];
          for (const kind of frame[field]) {
            const i = retained.indexOf(kind);
            if (i >= 0) retained.splice(i,1);
            else { console.log(`新增${name} ${c.name} #${frame.index} ${kind}`); regressions++; }
          }
          for (const kind of retained) console.log(`消除${name} ${c.name} #${frame.index} ${kind}`);
        }
      }
      if (previous.startView.correct === true && c.startView.correct === false) {
        console.log("新增起始视角误判 " + c.name);
        regressions++;
      }
    }
  }
  await mkdir(reviewDir, { recursive:true });
  // Publish only complete comparisons, leaving the previous review usable on interrupted runs.
  if (render) {
    await mkdir(runDir, {recursive:true});
    await writeFile(join(runDir, "report.json"), JSON.stringify(report, null, 2));
    const tmp = join(reviewDir, runKey + ".html");
    await writeFile(tmp, renderFrameReview(report, runKey));
    await rename(tmp, join(reviewDir, "index.html"));
  }
  console.log("frames=" + frames.length, JSON.stringify(totals));
  if (regressions || strict && (frames.some(f => f.missed.length || f.extra.length) ||
      clips.some(c => c.startView.correct === false))) return 1;
  return 0;
}

try { process.exitCode = await main(); }
catch (err) {
  console.error(err instanceof CorpusError ? err.message : "回归未完成，请核对本地视频、标注、分析工具及 FFmpeg。");
  process.exitCode = 2;
}
