import test from "node:test";
import assert from "node:assert/strict";
import { restoreSolidSubjectFromViews } from "../apps/api/src/turntable-reference-repair.js";

const width = 128, height = 152;

function productPhoto(offset: number, brightness = 0) {
  const mask = new Uint8Array(width * height);
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const on = ((x - 63 - offset) / 26) ** 2 + ((y - 71) / 46) ** 2 < 1;
      mask[i] = on ? 255 : 0;
      const eye = on && (x - 69 - offset) ** 2 + (y - 52) ** 2 < 16;
      const color = on ? (eye ? [45, 42, 40] : [35, 146, 205]) : [72, 70, 68];
      for (let c = 0; c < 3; c++) rgb[3 * i + c] = color[c]! + brightness;
    }
  }
  return { mask, width, height, photo: { rgb, width, height } };
}

test("separate verified views recover a solid foreground from this photograph, retaining the enclosed dark eye", () => {
  const target = productPhoto(4);
  const refs = [productPhoto(-8, 2), productPhoto(9, -3)];
  const fragments = new Uint8Array(target.mask.length);
  for (let x = 40; x < 84; x += 4) fragments[135 * width + x] = 255;
  const recovered = restoreSolidSubjectFromViews(fragments, width, height, target.photo, refs, true);
  assert.ok(recovered);
  assert.ok(recovered[52 * width + 73]! > 127);
  assert.equal(recovered[135 * width + 40], 0);
  let intersection = 0, union = 0;
  for (let i = 0; i < recovered.length; i++) {
    const selected = recovered[i]! >= 128, expected = target.mask[i]! >= 128;
    if (selected && expected) intersection++;
    if (selected || expected) union++;
  }
  assert.ok(intersection / union > 0.97, "reconstructed silhouette must fit the target photograph");
  assert.equal(restoreSolidSubjectFromViews(fragments, width, height, target.photo, refs, false), null,
    "do not replace a manually selected, disjoint region");
  assert.equal(restoreSolidSubjectFromViews(fragments, width, height, target.photo, refs.slice(0, 1), true), null);
});

test("reference reconstruction refuses two competing objects of comparable size", () => {
  const left = productPhoto(-31), right = productPhoto(32);
  const photo = { ...left.photo, rgb: new Uint8Array(left.photo.rgb) };
  for (let i = 0; i < right.mask.length; i++) {
    if (right.mask[i]) photo.rgb.set(right.photo.rgb.subarray(3 * i, 3 * i + 3), 3 * i);
  }
  assert.equal(restoreSolidSubjectFromViews(left.mask, width, height, photo,
    [productPhoto(-5), productPhoto(5, 1)], true), null);
});
