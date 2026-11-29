import assert from "node:assert/strict";
import test from "node:test";
import { refineNativeContour } from "../apps/api/src/turntable-native-contour.js";

test("native photo pixels restore rounded shoulder, lip, toe, and tail edges while retaining openings", () => {
  const w = 224, h = 190, gray = new Uint8Array(w * h), truth = new Uint8Array(gray.length);
  const rgb = new Uint8Array(gray.length * 3);
  function subject(x: number, y: number): boolean {
    const shell = ((x - 107) / 68) ** 2 + ((y - 89) / 58) ** 2 < 1;
    const lip = ((x - 169) / 15) ** 2 + ((y - 86) / 9) ** 2 < 1;
    const foot = ((x - 126) / 14) ** 2 + ((y - 142) / 14) ** 2 < 1;
    const tail = ((x - 59) / 28) ** 2 + ((y - 124) / 9) ** 2 < 1;
    const hole = (x - 82) ** 2 + (y - 69) ** 2 < 12 ** 2;
    return (shell || lip || foot || tail) && !hole;
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x, on = subject(x, y);
      truth[i] = on ? 255 : 0;
      gray[i] = subject(6 * Math.floor(x / 6) + 4, 6 * Math.floor(y / 6) + 4) ? 255 : 0;
      rgb.set(on ? [58, 125 + y / 10, 171] : [149, 163, 88 + y / 12], 3 * i);
    }
  }
  const after = refineNativeContour(gray, rgb, w, h);
  const mismatch = (m: Uint8Array) => m.reduce((n, alpha, i) => n + Number((alpha >= 128) !== Boolean(truth[i])), 0);
  assert.ok(mismatch(after) < mismatch(gray) * 0.4);
  for (const region of [
    { part: "shoulder", x0: 42, y0: 36, x1: 88, y1: 68 },
    { part: "lip", x0: 168, y0: 72, x1: 188, y1: 98 },
    { part: "toe", x0: 111, y0: 142, x1: 143, y1: 160 },
    { part: "tail root", x0: 43, y0: 111, x1: 65, y1: 136 },
  ]) {
    let oldErrors = 0, newErrors = 0;
    for (let y = region.y0; y < region.y1; y++) {
      for (let x = region.x0; x < region.x1; x++) {
        const i = y * w + x;
        oldErrors += Number(Boolean(gray[i]) !== Boolean(truth[i]));
        newErrors += Number((after[i]! >= 128) !== Boolean(truth[i]));
      }
    }
    assert.ok(newErrors < oldErrors / 2, `${region.part} contour errors ${oldErrors} → ${newErrors}`);
  }
  assert.equal(after[69 * w + 82], 0);
  assert.equal(after[89 * w + 104], 255);
  assert.equal(after[86 * w + 181], 255);
  assert.ok(after[153 * w + 126]! >= 128);
  assert.deepEqual(refineNativeContour(gray, rgb, w, h, gray), gray, "unchanged source selections stay byte-identical");
  assert.deepEqual(refineNativeContour(gray, new Uint8Array(w * h * 3).fill(119), w, h), gray,
    "when the native photo provides no edge contrast, retain the existing alpha");
});
