import test from "node:test";
import assert from "node:assert/strict";
import { TurntableFrameQualityAnalyzer, type FrameVisualFinding } from "../apps/api/src/turntable-frame-quality.js";

const width = 180, height = 320;
type Color = [number, number, number];
function colorAt(rgb: Uint8Array, x: number, y: number, color: Color) {
  rgb.set(color, (y * width + x) * 3);
}
function rect(rgb: Uint8Array, x: number, y: number, w: number, h: number, color: Color) {
  for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) colorAt(rgb, col, row, color);
}
function object(color: Color = [24, 108, 146]) {
  const rgb = new Uint8Array(width * height * 3).fill(255);
  for (let y = 216; y < 239; y++) for (let x = 37; x < 144; x++) {
    const v = 255 - Math.round(51 * Math.exp(-(((x - 90) / 33) ** 2 + ((y - 222) / 4) ** 2)));
    colorAt(rgb, x, y, [v, v, v]);
  }
  rect(rgb, 47, 94, 86, 126, color);
  return rgb;
}
function hit(findings: FrameVisualFinding[], kind: FrameVisualFinding["kind"], x: number, y: number) {
  return findings.some(f => f.kind === kind && x >= f.box.x && y >= f.box.y &&
    x < f.box.x + f.box.width && y < f.box.y + f.box.height);
}
function analyzer(front: Uint8Array, rest: { slotId: string; rgb: Uint8Array }[] = []) {
  return new TurntableFrameQualityAnalyzer([{ slotId: "front", rgb: front }, ...rest], width, height);
}
function perforate(rgb: Uint8Array) {
  for (let row = 0; row < 3; row++) for (let col = 0; col < 4; col++) {
    rect(rgb, 77 + col * 5 + row % 2, 134 + row * 5, 2, 2, [249, 249, 247]);
  }
}

test("inspects a damaged reference and the same opening frame, then follows one-frame and recurring damage", () => {
  const clean = object(), cracked = clean.slice(); perforate(cracked);
  const check = analyzer(cracked);
  assert.ok(hit(check.referenceFindings.front!, "INTERIOR_HOLES", 84, 139));
  for (const [index, bad] of [true, false, false, true, true, false].entries()) {
    const result = check.inspect(bad ? cracked : clean);
    assert.equal(result.frameIndex, index);
    assert.equal(hit(result.findings, "INTERIOR_HOLES", 84, 139), bad);
  }
});

test("single missing patch is localised against the reference or previous stable surface and clears when restored", () => {
  const clean = object(), missing = clean.slice();
  rect(missing, 93, 141, 5, 5, [252, 251, 249]);
  for (const sequence of [[true, true, false], [false, true, false, true]]) {
    const check = analyzer(clean);
    for (const bad of sequence) assert.equal(hit(check.inspect(bad ? missing : clean).findings, "INTERIOR_HOLES", 95, 143), bad);
  }
});

test("detects separate narrow compressed seams across saturated material at later frames", () => {
  const clean = object([178, 46, 69]), fractured = clean.slice();
  // Lines include a cut through the outer silhouette and are pinkish after compression.
  for (let y = 139; y <= 155; y += 8) rect(fractured, 47, y, 38, 2, [242, 166, 179]);
  const check = analyzer(clean);
  for (let i = 0; i < 8; i++) assert.equal(check.inspect(clean).findings.length, 0);
  for (let i = 0; i < 2; i++) assert.ok(hit(check.inspect(fractured).findings, "INTERIOR_HOLES", 68, 147));
  assert.equal(check.inspect(clean).findings.length, 0);
  assert.ok(hit(check.inspect(fractured).findings, "INTERIOR_HOLES", 68, 147));
});

test("isolates scattered sharp fragments below the feet, including in a damaged white reference", () => {
  const clean = object(), reflected = clean.slice();
  for (const [x, y] of [[71, 234], [78, 239], [85, 232], [91, 237]]) rect(reflected, x!, y!, 3, 2, [91, 97, 99]);
  const check = analyzer(reflected);
  assert.ok(hit(check.referenceFindings.front!, "LOWER_DEBRIS", 80, 236));
  for (const frame of [clean, reflected, reflected, clean]) {
    assert.equal(hit(check.inspect(frame).findings, "LOWER_DEBRIS", 80, 236), frame === reflected);
  }
});

test("preserves an actual product opening, smooth specular highlights, a narrow single streak and contact shadow", () => {
  const clean = object();
  rect(clean, 65, 125, 20, 34, [255, 255, 255]);
  rect(clean, 93, 174, 14, 1, [243, 242, 245]);
  // An edge catches light along one line; a handful of sub-pixel glints also survive decoding.
  for (let y = 109; y < 136; y += 4) rect(clean, 55, y, 1, 2, [252, 252, 252]);
  for (const [x, y] of [[97, 183], [100, 185], [103, 181], [105, 186], [98, 190], [102, 189]]) {
    colorAt(clean, x!, y!, [253, 252, 250]);
  }
  for (let y = 106; y < 128; y++) for (let x = 88; x < 109; x++) {
    const tint = Math.exp(-(((x - 98) / 4) ** 2 + ((y - 117) / 5) ** 2));
    colorAt(clean, x, y, [24, 108, 146].map(v => Math.round(v + (255 - v) * tint)) as Color);
  }
  const check = analyzer(clean);
  assert.deepEqual(check.referenceFindings.front, []);
  assert.deepEqual(check.inspect(clean).findings, []);
  assert.deepEqual(check.inspect(clean).findings, []);
});

test("distinguishes broken pigment carried from a damaged reference from similar unbroken or printed material", () => {
  function ornament(x: number, cutColor?: Color) {
    const rgb = object([216, 164, 15]);
    rect(rgb, x, 138, 22, 32, [102, 24, 21]);
    if (cutColor) for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 2; col++) rect(rgb, x + 2 + 9 * col, 145 + 5 * row, 7, 1, cutColor);
    }
    return rgb;
  }
  const printed = object([54, 94, 48]);
  // Short serifs, stems and letter holes interrupt dark material in a legitimate label.
  for (let x = 57; x < 124; x += 13) {
    rect(printed, x, 137, 2, 12, [202, 195, 159]);
    for (const y of [137, 142, 147]) rect(printed, x, y, 8, 2, [202, 195, 159]);
  }
  assert.deepEqual(analyzer(printed).inspect(printed).findings, []);
  const ref = ornament(70, [248, 248, 246]), current = ornament(93, [196, 155, 140]);
  const clean = ornament(93);
  const check = analyzer(ref);
  assert.ok(hit(check.referenceFindings.front!, "INTERIOR_HOLES", 80, 151));
  assert.ok(hit(check.inspect(current).findings, "INTERIOR_HOLES", 101, 151));
  assert.deepEqual(check.inspect(clean).findings, []);
});

test("opening comparison chooses matching reference once and leaves subsequent rotation alone", () => {
  const front = object(), side = object([160, 38, 52]);
  const check = analyzer(front, [{ slotId: "side2", rgb: side }]);
  const first = check.inspect(side);
  assert.equal(first.closestReference, "side2");
  assert.ok(hit(first.findings, "START_VIEW_MISMATCH", 85, 122));
  assert.equal(check.inspect(side).findings.some(f => f.kind === "START_VIEW_MISMATCH"), false);
  assert.equal(analyzer(front, [{ slotId: "side2", rgb: front }]).inspect(front).findings.length, 0);
});
