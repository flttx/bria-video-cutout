import assert from "node:assert/strict";
import test from "node:test";
import { expandFrameLabels, compareFrame } from "../scripts/turntable-frame-metrics.mjs";

test("every displayed frame needs a visual verdict including the first and last", () => {
  const clip = { name:"test", frameCount:4, frames:[
    { first:0,last:0,verdict:"defect",issues:[{kind:"pinholes",box:[4,5,12,15]}] },
    { first:1,last:2,verdict:"good" }, { first:3,last:3,verdict:"uncertain" },
  ]};
  const labels = expandFrameLabels(clip, 72, 128);
  assert.deepEqual(labels.map((f: {verdict:string}) => f.verdict), ["defect","good","good","uncertain"]);
  assert.throws(() => expandFrameLabels({ ...clip, frames:clip.frames.slice(1) },72,128));
  assert.throws(() => expandFrameLabels({ ...clip, frameCount:5 },72,128));
  assert.throws(() => expandFrameLabels({ ...clip, frames:[...clip.frames,clip.frames[2]] },72,128));
});

test("a defect match needs the right type and location and each finding matches at most one label", () => {
  const holes={kind:"pinholes",box:[10,10,20,20]}, reflection={kind:"reflection",box:[20,80,50,92]};
  const label={verdict:"defect",issues:[holes,reflection]};
  assert.equal(compareFrame(label,[holes,reflection]).outcome,"hit");
  assert.deepEqual(compareFrame(label,[holes]),{outcome:"partial",missed:["reflection"],extra:[]});
  assert.deepEqual(compareFrame(label,[{kind:"pinholes",box:[0,0,720,1280]}]),
    {outcome:"miss",missed:["pinholes","reflection"],extra:["pinholes"]});
  assert.deepEqual(compareFrame(label,[{...holes,kind:"reflection"}]).outcome,"miss");
  assert.deepEqual(compareFrame({verdict:"good",issues:[]},[reflection]).outcome,"falseAlarm");
  assert.deepEqual(compareFrame({verdict:"uncertain",issues:[holes]},[reflection]),
    {outcome:"uncertain",missed:[],extra:[]});
});
