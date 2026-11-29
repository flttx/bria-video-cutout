import test from "node:test";
import assert from "node:assert/strict";
import { extractReferenceDetail, matchReferenceDetail } from "../apps/api/src/turntable-reference-detail.js";

const width = 144, height = 104;
type Color = [number, number, number];
type Surface = "cut" | "single" | "glints" | "plain" | "label";

function swatch(surface: Surface, cx: number, cy: number, angle = 0, squeeze = 1, surround: Color = [195, 105, 24]) {
  const rgb = new Uint8Array(width * height * 3).fill(255);
  const cosine = Math.cos(angle), sine = Math.sin(angle);
  for (let y = 6; y < height - 6; y++) for (let x = 6; x < width - 6; x++) {
    const dx = x - cx, dy = y - cy;
    const u = (dx * cosine + dy * sine) / squeeze, v = -dx * sine + dy * cosine;
    let color: Color = surround;
    if (u * u / 196 + v * v / 169 <= 1) {
      color = [25, 56, 122];
      const gap = Math.abs(v + 5) < 1.1 || Math.abs(v - 3) < 1.1;
      if (surface === "cut" && gap && (u < -1 || u > 1)) color = [180, 193, 208];
      if (surface === "single" && Math.abs(v) < 1.5) color = [194, 207, 222];
      if (surface === "glints" && ((u+5)**2 + (v-2)**2 < 2 || (u-5)**2 + (v+3)**2 < 2)) color = [210, 224, 239];
    }
    if (surface === "label" && Math.abs(dx) < 22 && Math.abs(dy) < 15) {
      color = dy % 5 === 0 && Math.abs(dx) < 16 ? [45, 46, 52] : [251, 251, 248];
    }
    rgb.set(color, 3 * (y * width + x));
  }
  return rgb;
}

const sourceBox = { x: 31, y: 28, width: 27, height: 25 };
function sourceDetails() {
  return extractReferenceDetail(swatch("cut", 44, 40), width, height, [sourceBox]);
}

test("tracks repeated pale cuts on a translated, foreshortened and rotated material inlay", () => {
  const detail = sourceDetails();
  assert.equal(detail.length, 1);
  for (const [angle, squeeze] of [[0, 1], [0.44, 0.57], [-0.73, 0.76], [1.48, 0.9]]) {
    const current = swatch("cut", 99, 67, angle, squeeze);
    const found = matchReferenceDetail(current, width, height, detail);
    assert.ok(found.some(box => box.x <= 99 && box.x + box.width > 99 &&
      box.y <= 67 && box.y + box.height > 67), `angle=${angle} squeeze=${squeeze}`);
  }
});

test("a damaged reference alone cannot flag a clean inlay, isolated glints, a single streak or printed label", () => {
  const detail = sourceDetails();
  for (const style of ["plain", "glints", "single", "label"] as const) {
    for (const angle of [0, 0.44, -0.73]) {
      assert.deepEqual(matchReferenceDetail(swatch(style, 88, 64, angle, 0.69), width, height, detail), [], style);
    }
  }
});

test("requires both a trusted broken reference and the matching coloured surround", () => {
  const broken = swatch("cut", 44, 40);
  assert.deepEqual(extractReferenceDetail(broken, width, height, []), []);
  assert.deepEqual(extractReferenceDetail(swatch("plain", 44, 40), width, height, [sourceBox]), []);
  assert.deepEqual(matchReferenceDetail(swatch("cut", 88, 65, 0.3, 0.88, [26, 138, 80]), width, height, sourceDetails()), []);
});
