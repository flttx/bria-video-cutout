import assert from "node:assert/strict";
import test from "node:test";
import { repairTurntableMask } from "../apps/api/src/turntable-mask-repair.js";

test("reconstructs perforated material at a colour seam and removes a connected reflection, retaining a real opening", () => {
  const width = 200, height = 220;
  const mask = new Uint8Array(width * height);
  const photo = { width, height, rgb: new Uint8Array(mask.length * 3) };
  const expected = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const opening = (x - 75) ** 2 + (y - 65) ** 2 < 15 ** 2;
      const body = x >= 42 && x < 156 && y >= 27 && y < 151 && !opening;
      const foot = x >= 88 && x < 119 && y >= 150 && y < 180;
      const reflected = x >= 86 && x < 123 && y >= 180 && y < 204;
      const color = body ? (y < 122 ? [220, 160, 55] : [56, 130, 185]) : foot ? [56, 130, 185] : reflected ? [53, 52, 54] : [48, 46, 49];
      photo.rgb.set(color, i * 3);
      expected[i] = body || foot ? 255 : 0;
      const pinhole = x > 75 && x < 151 && y >= 110 && y < 130 && x % 7 < 3 && y % 5 < 3;
      const slit = x > 106 && y === 122;
      mask[i] = (expected[i] && !pinhole && !slit) || (reflected && (x === 97 || y % 4 < 2)) ? 255 : 0;
    }
  }
  const fixed = repairTurntableMask(mask, width, height, photo);
  assert.ok(fixed);
  assert.equal(fixed[65 * width + 75], 0, "the real opening remains transparent");
  assert.equal(fixed[122 * width + 134], 255, "the two surfaces remain joined");
  assert.equal(fixed[178 * width + 97], 255, "the foot is retained at its base");
  assert.equal(fixed[196 * width + 97], 0, "the reflection has been removed");
  const errors = fixed.reduce((n, alpha, i) => n + Number((alpha >= 128) !== Boolean(expected[i])), 0);
  assert.ok(errors < 60, `reconstructed outline differs at ${errors} pixels`);
});
