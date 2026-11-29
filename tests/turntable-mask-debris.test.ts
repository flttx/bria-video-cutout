import assert from "node:assert/strict";
import test from "node:test";
import { analyzeBinaryMask } from "../apps/api/src/turntable-filter.js";
import { inspectMaskDebris } from "../apps/api/src/turntable-mask-debris.js";

const width = 190, height = 210;
function inspect(shape: (x: number, y: number) => boolean, scale = 1) {
  const w = width * scale, h = height * scale;
  const mask = Uint8Array.from({ length: w * h }, (_, i) =>
    shape(Math.floor((i % w) / scale), Math.floor(i / w / scale)) ? 255 : 0);
  const { bits, pixelBox } = analyzeBinaryMask(mask, w, h);
  assert.ok(pixelBox);
  return inspectMaskDebris(bits, w, h, pixelBox);
}
const body = (x: number, y: number) => x >= 25 && x <= 160 && y >= 15 && y < 140;

test("scattered bottom reflection extends far beyond the feet despite its tiny area", () => {
  const debris = (x: number, y: number) =>
    x >= 43 && x <= 148 && x % 13 === 0 && y >= 151 && y <= 198 && y % 7 === 0;
  assert.equal(inspect((x, y) => body(x, y) || debris(x, y)), true);
});

test("a striped reflection touching the product still breaks the outer contour", () => {
  const reflection = (x: number, y: number) => y >= 140 && y < 201 &&
    (x === 95 || (x >= 57 && x < 137 && y % 7 < 2 && x % 12 < 7));
  for (const scale of [1, 4]) {
    assert.equal(inspect((x, y) => body(x, y) || reflection(x, y), scale), true);
  }
});

test("solid feet, separated skids and an uninterrupted contact shadow pass", () => {
  const legs = (x: number, y: number) =>
    y >= 140 && y < 187 && ((x >= 30 && x < 36) || (x >= 148 && x < 156));
  const skid = (x: number, y: number) => y >= 189 && y < 193 && x >= 20 && x < 160;
  assert.equal(inspect((x, y) => body(x, y) || legs(x, y) || skid(x, y)), false);
});

test("internal holes, molded ribs and a handful of isolated specks alone pass", () => {
  const item = (x: number, y: number) => body(x, y) &&
    !(x > 47 && x < 138 && y > 85 && y < 134 && x % 14 < 5 && y % 11 < 5);
  const ribbedBase = (x: number, y: number) =>
    y >= 140 && y < 167 && x >= 58 && x <= (y % 4 === 0 ? 158 : 124);
  assert.equal(inspect((x, y) => item(x, y) || ribbedBase(x, y) || (x === 60 && y === 193)), false);
});
