import test from "node:test";
import assert from "node:assert/strict";
import { buildTurntablePrompt } from "../apps/api/src/kling.js";
import {
  DEFAULT_TURNTABLE_LOOP_TRIM,
  analyzeLoopTrimFrames,
  turntableLoopTrimSettings,
} from "../apps/api/src/turntable-loop-trim.js";

const W = 90;
const H = 160;
const FPS = 24;

interface FrameSpec {
  phaseDeg: number;
  bg?: number;
  shadow?: number;
}

function renderSyntheticTurntableFrame({ phaseDeg, bg = 254, shadow = 225 }: FrameSpec): Uint8Array {
  const frame = new Uint8Array(W * H).fill(bg);
  // Contact shadow band at y in [122..138], x in [18..72]
  for (let y = 122; y <= 138; y++) {
    const row = y * W;
    for (let x = 18; x <= 72; x++) {
      frame[row + x] = shadow;
    }
  }
  // Rotating vertical-stripe cylinder centered at (45, 76), radius 24, height 72
  const rad = (phaseDeg * Math.PI) / 180;
  for (let y = 40; y < 112; y++) {
    const row = y * W;
    for (let x = 21; x <= 69; x++) {
      const nx = (x - 45) / 24;
      const theta = Math.asin(Math.max(-1, Math.min(1, nx))) + rad;
      const stripe = 110 + Math.round(70 * Math.sin(theta * 2) + 30 * Math.cos(theta));
      frame[row + x] = Math.max(20, Math.min(220, stripe));
    }
  }
  return frame;
}

test("buildTurntablePrompt enforces constant angular velocity without end-of-clip braking", () => {
  const multi = buildTurntablePrompt(["side1", "back", "side2"]);
  assert.match(multi, /@front/);
  assert.match(multi, /@side1、@back、@side2/);
  assert.match(multi, /机械转台角速度/);
  assert.match(multi, /每秒 60°/);
  assert.match(multi, /严禁起止缓入缓出/);
  assert.match(multi, /严禁结尾减速刹车、停顿、定格/);
  assert.match(multi, /严禁背景突然变灰/);
  assert.doesNotMatch(multi, /第 6 秒平滑回到/);

  const single = buildTurntablePrompt([]);
  assert.match(single, /@front/);
  assert.match(single, /严禁结尾减速刹车、停顿、定格/);
  assert.doesNotMatch(single, /第 6 秒平滑回到/);
  assert.doesNotMatch(single, /展示  的/);
});

test("turntableLoopTrimSettings parses defaults, valid modes, and rejects invalid values", () => {
  assert.deepEqual(turntableLoopTrimSettings({}), DEFAULT_TURNTABLE_LOOP_TRIM);
  assert.deepEqual(
    turntableLoopTrimSettings({ TURNTABLE_LOOP_TRIM_MODE: "tail_only", TURNTABLE_LOOP_TRIM_MAX_TAIL_MS: "300" }),
    { ...DEFAULT_TURNTABLE_LOOP_TRIM, mode: "tail_only", maxTailTrimMs: 300 },
  );
  assert.equal(turntableLoopTrimSettings({ TURNTABLE_LOOP_TRIM_MODE: "OFF" }).mode, "off");
  assert.throws(() => turntableLoopTrimSettings({ TURNTABLE_LOOP_TRIM_MODE: "invalid" }));
  assert.throws(() => turntableLoopTrimSettings({ TURNTABLE_LOOP_TRIM_MAX_TAIL_MS: "600" }));
  assert.throws(() => turntableLoopTrimSettings({ TURNTABLE_LOOP_TRIM_MAX_TAIL_MS: "-10" }));
});

test("analyzeLoopTrimFrames leaves static and constant-speed non-overlapping clips untouched", () => {
  const staticFrames = Array.from({ length: 145 }, () => new Uint8Array(W * H).fill(255));
  const staticRes = analyzeLoopTrimFrames(staticFrames, W, H, FPS);
  assert.equal(staticRes.applied, false);
  assert.equal(staticRes.reason, "none");
  assert.equal(staticRes.keptFrames, 145);

  // Rotates 330° at constant speed (never reaches 360° seam, never stalls)
  const steadyFrames = Array.from({ length: 145 }, (_, i) =>
    renderSyntheticTurntableFrame({ phaseDeg: (i / 144) * 330 }),
  );
  const steadyRes = analyzeLoopTrimFrames(steadyFrames, W, H, FPS);
  assert.equal(steadyRes.applied, false);
  assert.equal(steadyRes.reason, "none");
  assert.equal(steadyRes.keptFrames, 145);
});

test("analyzeLoopTrimFrames trims frozen tail while preserving >= 5.58s floor", () => {
  // Constant rotation for frames 0..137, then completely frozen for frames 138..144 (7 frames)
  const frames = Array.from({ length: 145 }, (_, i) => {
    const idx = Math.min(i, 137);
    return renderSyntheticTurntableFrame({ phaseDeg: (idx / 137) * 340 });
  });
  const res = analyzeLoopTrimFrames(frames, W, H, FPS);
  assert.equal(res.applied, true);
  assert.equal(res.startFrame, 0);
  assert.equal(res.endFrame, 138);
  assert.equal(res.tailTrimFrames, 7);
  assert.equal(res.reason, "tail_stall");
  assert.ok(res.keptFrames / FPS >= DEFAULT_TURNTABLE_LOOP_TRIM.minDurationSec);

  // Extreme 20-frame tail freeze must still clamp safely to 134 frames (>= 5.583s)
  const longFreeze = Array.from({ length: 145 }, (_, i) => {
    const idx = Math.min(i, 124);
    return renderSyntheticTurntableFrame({ phaseDeg: (idx / 124) * 340 });
  });
  const clamped = analyzeLoopTrimFrames(longFreeze, W, H, FPS);
  assert.equal(clamped.applied, true);
  assert.equal(clamped.keptFrames, 134);
  assert.ok(clamped.keptFrames / FPS >= 5.58);
});

test("analyzeLoopTrimFrames trims f0 white background flash and shadow fade-in cleanly", () => {
  // f0 pure white (254) without shadow; f1..f144 gray studio background (188) + last 4 frames frozen
  const bgFlash = Array.from({ length: 145 }, (_, i) => {
    const idx = Math.min(i, 140);
    return renderSyntheticTurntableFrame({
      phaseDeg: (idx / 140) * 340,
      bg: i === 0 ? 254 : 188,
      shadow: i === 0 ? 248 : 180,
    });
  });
  const autoRes = analyzeLoopTrimFrames(bgFlash, W, H, FPS);
  assert.equal(autoRes.applied, true);
  assert.equal(autoRes.startFrame, 1);
  assert.equal(autoRes.endFrame, 141);
  assert.equal(autoRes.reason, "head_and_tail");

  // tail_only mode skips head trim but still trims tail stall
  const tailOnlyRes = analyzeLoopTrimFrames(bgFlash, W, H, FPS, { ...DEFAULT_TURNTABLE_LOOP_TRIM, mode: "tail_only" });
  assert.equal(tailOnlyRes.startFrame, 0);
  assert.equal(tailOnlyRes.endFrame, 141);
  assert.equal(tailOnlyRes.reason, "tail_stall");

  // Shadow fade-in on f0..f2 with steady non-stalling tail -> head_flash only, zero false tail trim
  const shadowFade = Array.from({ length: 145 }, (_, i) =>
    renderSyntheticTurntableFrame({
      phaseDeg: (i / 144) * 330,
      shadow: i === 0 ? 253 : i === 1 ? 242 : i === 2 ? 234 : 220,
    }),
  );
  const fadeRes = analyzeLoopTrimFrames(shadowFade, W, H, FPS);
  assert.equal(fadeRes.applied, true);
  assert.equal(fadeRes.startFrame, 3);
  assert.equal(fadeRes.tailTrimFrames, 0);
  assert.equal(fadeRes.reason, "head_flash");
});

test("analyzeLoopTrimFrames detects 360-degree loop seam overshoot and respects off mode & short clips", () => {
  // Completes full 360° at frame 140, then overshoots through frame 144 at steady speed
  const overshoot = Array.from({ length: 145 }, (_, i) =>
    renderSyntheticTurntableFrame({ phaseDeg: (i / 140) * 360 }),
  );
  const res = analyzeLoopTrimFrames(overshoot, W, H, FPS);
  assert.equal(res.applied, true);
  assert.equal(res.startFrame, 0);
  assert.equal(res.endFrame, 140);
  assert.equal(res.reason, "loop_seam");

  const offRes = analyzeLoopTrimFrames(overshoot, W, H, FPS, { ...DEFAULT_TURNTABLE_LOOP_TRIM, mode: "off" });
  assert.equal(offRes.applied, false);
  assert.equal(offRes.keptFrames, 145);

  const shortFrames = overshoot.slice(0, 134);
  const shortRes = analyzeLoopTrimFrames(shortFrames, W, H, FPS);
  assert.equal(shortRes.applied, false);
  assert.equal(shortRes.keptFrames, 134);
});
