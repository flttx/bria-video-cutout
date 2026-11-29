import test from "node:test";
import assert from "node:assert/strict";
import { findTransientRemnants, prepareNeighborFrame } from "../apps/api/src/turntable-frame-neighbors.js";
import { detectShadowGap } from "../apps/api/src/turntable-shadow-gap.js";

test("nearby clean poses identify detached debris on repeated damaged frames without flagging the clean pose", () => {
  const width = 180, height = 272;
  const clean = new Uint8Array(width * height * 3).fill(255);
  function paint(buf: Uint8Array, x: number, y: number, w: number, h: number, color: number[]) {
    for (let row = y; row < y+h; row++) {
      for (let col = x; col < x+w; col++) buf.set(color, 3*(row*width+col));
    }
  }
  paint(clean, 58, 50, 68, 148, [66,123,177]);
  const damaged = clean.slice();
  // The yellow inclusion and separate dark floor specks disappear while the blue product stays still.
  paint(damaged, 136, 85, 16, 16, [251,182,71]);
  for (let y = 204; y <= 228; y += 8) {
    for (let x = 66; x <= 110; x += 8) paint(damaged, x, y, 4, 4, [60,60,60]);
  }
  const frames = [damaged, damaged, clean, clean].map(rgb => prepareNeighborFrame(rgb,width,height));
  for (const index of [0, 1]) {
    const regions = findTransientRemnants(frames,index,width/2,height/2,3);
    assert.ok(regions.some(r => r.kind === "reflection" && r.box.y >= 95));
    assert.ok(regions.some(r => r.kind === "background-remnant" && r.box.x >= 65));
  }
  assert.deepEqual(findTransientRemnants(frames,2,width/2,height/2,3), []);
});

test("a bright right-angle hole interrupts a smooth shadow while an uninterrupted shadow is preserved", () => {
  const width = 180, height = 300, clean = new Uint8Array(width*height*3);
  for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
    const tone = Math.round(255 - 82*Math.exp(-((x-90)**2)/1400-((y-210)**2)/250));
    clean.fill(tone,3*(y*width+x),3*(y*width+x)+3);
  }
  const broken = clean.slice(), body = { x:39,y:55,width:103,height:154 };
  for (let y=199;y<214;y++) for (let x=76;x<103;x++) broken.fill(239, 3*(y*width+x), 3*(y*width+x)+3);
  assert.deepEqual(detectShadowGap(clean,width,height,body),[]);
  assert.ok(detectShadowGap(broken,width,height,body).some(r => r.x<=90 && r.x+r.width>90 && r.y+r.height>=212));
});
