import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeBinaryMask,
  filterCandidates,
  findAdjacentMergeCandidates,
  inspectMaskQuality,
  planBoxRepairPrompts,
  tryBuildBridgeUnionMask,
  type BinaryMaskInput,
} from "../apps/api/src/turntable-filter.js";

function makeMask(
  id: string,
  width: number,
  height: number,
  draw: (set: (x: number, y: number) => void) => void,
): BinaryMaskInput {
  const data = new Uint8Array(width * height);
  draw((x, y) => {
    if (x >= 0 && x < width && y >= 0 && y < height) data[y * width + x] = 255;
  });
  return { id, width, height, data };
}

function fillRect(x0: number, y0: number, x1: number, y1: number) {
  return (set: (x: number, y: number) => void) => {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) set(x, y);
    }
  };
}

test("single clear whole object is auto-selected with zero confirmation", () => {
  const W = 200;
  const H = 200;
  const product = makeMask("prod", W, H, fillRect(60, 40, 140, 170));
  const decision = filterCandidates([product], { width: W, height: H });
  assert.equal(decision.selectedCandidateId, "prod");
  assert.equal(decision.needsAttention, false);
  assert.equal(decision.attentionReason, undefined);
  assert.equal(decision.candidates.length, 1);
  assert.equal(decision.candidates[0]!.kind, "primary");
});

test("near-duplicate IoU >= 0.90 collapses while contour protrusion (e.g. mug handle) is preserved as variant", () => {
  const W = 200;
  const H = 200;
  // Base mug body: 80x100 = 8000 px
  const mugBodyOnly = makeMask("no-handle", W, H, fillRect(50, 50, 129, 149));
  // Near-duplicate shifted by 1px: IoU > 0.96, tiny diff -> should collapse
  const nearDup = makeMask("near-dup", W, H, fillRect(51, 50, 130, 149));
  // Mug body + handle extending 24px right (bbox expands 30%, area adds ~640px, IoU = 8000/8640 = 0.926 >= 0.90)
  const mugWithHandle = makeMask("with-handle", W, H, set => {
    fillRect(50, 50, 129, 149)(set);
    fillRect(130, 75, 154, 100)(set);
  });

  const decision = filterCandidates([mugBodyOnly, nearDup, mugWithHandle], { width: W, height: H });
  assert.equal(decision.needsAttention, false);
  assert.equal(decision.selectedCandidateId, "with-handle");

  const variants = decision.candidates.filter(c => c.kind === "variant");
  assert.equal(variants.length, 1, "near-duplicate no-handle masks should collapse to a single switchable variant");
  assert.equal(variants[0]!.variantOf, "with-handle");
  assert.equal(decision.candidates.length, 2, "only main with-handle + 1 switchable no-handle variant should remain");
});

test("nested logo/label inside whole object is grouped into subCandidateIds", () => {
  const W = 200;
  const H = 200;
  const mug = makeMask("mug", W, H, fillRect(50, 40, 149, 169));
  const logo = makeMask("logo", W, H, fillRect(80, 80, 119, 119));
  const decision = filterCandidates([mug, logo], { width: W, height: H });
  assert.equal(decision.needsAttention, false);
  assert.equal(decision.selectedCandidateId, "mug");

  const main = decision.candidates.find(c => c.id === "mug")!;
  const sub = decision.candidates.find(c => c.id === "logo")!;
  assert.equal(sub.kind, "sub");
  assert.equal(sub.parentCandidateId, "mug");
  assert.deepEqual(main.subCandidateIds, ["logo"]);
});

test("full-frame background and multi-edge desktop masks are demoted before nesting so product is not swallowed", () => {
  const W = 200;
  const H = 200;
  // Background covering 75% touching left, right, top, bottom
  const bg = makeMask("bg", W, H, fillRect(0, 0, 199, 160));
  const product = makeMask("box", W, H, fillRect(70, 50, 130, 150));
  const decision = filterCandidates([bg, product], { width: W, height: H });
  assert.equal(decision.needsAttention, false);
  assert.equal(decision.selectedCandidateId, "box");
  assert.equal(decision.candidates.find(c => c.id === "bg")?.kind, "background");
});

test("two independent products in frame trigger MULTIPLE_OBJECTS without guessing by center or largest area", () => {
  const W = 200;
  const H = 200;
  // One centered & larger, one off-center -> must NOT auto-pick the centered/larger one!
  const centeredLarge = makeMask("center-big", W, H, fillRect(70, 50, 130, 150));
  const sideItem = makeMask("side-item", W, H, fillRect(15, 70, 55, 145));
  const decision = filterCandidates([centeredLarge, sideItem], { width: W, height: H });
  assert.equal(decision.needsAttention, true);
  assert.equal(decision.attentionReason, "MULTIPLE_OBJECTS");
  assert.equal(decision.selectedCandidateId, undefined);
});

test("suspicious macro mask spanning two separate objects does not swallow them", () => {
  const W = 200;
  const H = 200;
  const leftObj = makeMask("left-obj", W, H, fillRect(10, 60, 60, 150));
  const rightObj = makeMask("right-obj", W, H, fillRect(130, 60, 185, 150));
  const macro = makeMask("macro", W, H, set => {
    fillRect(10, 60, 60, 150)(set);
    fillRect(130, 60, 185, 150)(set);
    fillRect(61, 140, 129, 150)(set); // thin table strip joining them across 88%+ width
  });
  const decision = filterCandidates([macro, leftObj, rightObj], { width: W, height: H });
  assert.equal(decision.needsAttention, true);
  assert.equal(decision.attentionReason, "MULTIPLE_OBJECTS");
  assert.equal(decision.candidates.find(c => c.id === "macro")?.kind, "background");
});

test("only fragments or empty masks produce ONLY_FRAGMENTS and NO_VALID_MASK respectively", () => {
  const W = 200;
  const H = 200;
  // Tiny speck (< 0.002 area ratio = 80px) -> dropped -> NO_VALID_MASK
  const speck = makeMask("speck", W, H, fillRect(10, 10, 15, 15));
  const emptyDecision = filterCandidates([speck], { width: W, height: H });
  assert.equal(emptyDecision.needsAttention, true);
  assert.equal(emptyDecision.attentionReason, "NO_VALID_MASK");

  // Fragment between 0.002 (80px) and 0.012 (480px): 15x20 = 300px
  const frag = makeMask("frag", W, H, fillRect(80, 80, 94, 99));
  const fragDecision = filterCandidates([frag], { width: W, height: H });
  assert.equal(fragDecision.needsAttention, true);
  assert.equal(fragDecision.attentionReason, "ONLY_FRAGMENTS");
  assert.equal(fragDecision.candidates[0]!.kind, "fragment");
});

test("single-edge touch alone does not reject an otherwise clean product, while severe multi-edge truncation flags TRUNCATED", () => {
  const W = 200;
  const H = 200;
  // Touching only bottom edge lightly (e.g. tall bottle resting near frame edge) -> still clean
  const singleEdge = makeMask("single-edge", W, H, fillRect(75, 50, 125, 199));
  const cleanDecision = filterCandidates([singleEdge], { width: W, height: H });
  assert.equal(cleanDecision.needsAttention, false);
  assert.equal(cleanDecision.selectedCandidateId, "single-edge");

  // Heavily clipped on both bottom (>= 45% width) and right (>= 45% height)
  const truncated = makeMask("truncated", W, H, fillRect(100, 95, 199, 199));
  const truncDecision = filterCandidates([truncated], { width: W, height: H });
  assert.equal(truncDecision.needsAttention, true);
  assert.equal(truncDecision.attentionReason, "TRUNCATED");
  assert.equal(truncDecision.selectedCandidateId, "truncated");
});

test("defective checkerboard/sparse masks are flagged MASK_DEFECTIVE and excluded from clean primaries", () => {
  const W = 200;
  const H = 200;
  // Checkerboard Swiss-cheese pattern inside 100x120 box
  const swiss = makeMask("swiss", W, H, set => {
    for (let y = 40; y < 160; y++) {
      for (let x = 50; x < 150; x++) {
        if ((x % 4 < 2) === (y % 4 < 2)) set(x, y);
      }
    }
  });
  const quality = inspectMaskQuality(
    swiss.data.map(v => (v >= 128 ? 1 : 0)),
    W,
    H,
    { x: 50, y: 40, width: 100, height: 120 },
    6000,
  );
  assert.equal(quality.defective, true);
  const dec = filterCandidates([swiss], { width: W, height: H });
  assert.equal(dec.needsAttention, true);
  assert.equal(dec.attentionReason, "MASK_DEFECTIVE");
  assert.equal(dec.selectedCandidateId, undefined);
});

test("localized rows of pinholes are detected even when global roughness and hole count pass", () => {
  for (const scale of [1, 2]) {
    const side = 200 * scale;
    for (const clustered of [true, false]) {
      const mask = makeMask("product", side, side, fillRect(20 * scale, 15 * scale, 180 * scale, 185 * scale));
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 5; col++) {
          const x = (clustered ? 85 + col * 4 : 30 + col * 32) * scale;
          const y = (clustered ? 123 + row * 5 : 25 + row * 65) * scale;
          for (let dy = 0; dy < 2 * scale; dy++) {
            mask.data.fill(0, (y + dy) * side + x, (y + dy) * side + x + 2 * scale);
          }
        }
      }
      const st = analyzeBinaryMask(mask.data, side, side);
      const q = inspectMaskQuality(st.bits, side, side, st.pixelBox!, st.areaPixels);
      assert.equal(q.holeCount, 15);
      assert.ok(q.roughness < 16);
      assert.deepEqual(q.defectReasons, clustered ? ["CLUSTERED_PINHOLES"] : []);
      assert.equal(filterCandidates([mask], { width: side, height: side }).needsAttention, clustered);
    }
  }
});

test("appearanceScores rank clean candidates best-first for TV remote, auto-pick clear visual winner, and catch APPEARANCE_MISMATCH", () => {
  const W = 200;
  const H = 200;
  const distractor = makeMask("distractor", W, H, fillRect(15, 50, 75, 160));
  const product = makeMask("product", W, H, fillRect(110, 50, 175, 160));

  // Clear visual winner (0.88 vs 0.20) auto-selects and ranks first
  const autoWin = filterCandidates([distractor, product], {
    width: W,
    height: H,
    primaryHeightRatio: 0.55,
    appearanceScores: new Map([["distractor", 0.20], ["product", 0.88]]),
  });
  assert.equal(autoWin.needsAttention, false);
  assert.equal(autoWin.selectedCandidateId, "product");
  assert.equal(autoWin.candidates[0]!.id, "product");

  // Single candidate that looks nothing like primary triggers APPEARANCE_MISMATCH
  const mismatch = filterCandidates([distractor], {
    width: W,
    height: H,
    primaryHeightRatio: 0.55,
    appearanceScores: new Map([["distractor", 0.14]]),
  });
  assert.equal(mismatch.needsAttention, true);
  assert.equal(mismatch.attentionReason, "APPEARANCE_MISMATCH");
});

test("findAdjacentMergeCandidates unites touching head and torso masks into one whole-object proposal", () => {
  const W = 200;
  const H = 200;
  const head = makeMask("head", W, H, fillRect(75, 30, 125, 80));
  const torso = makeMask("torso", W, H, fillRect(65, 81, 135, 155));
  const merged = findAdjacentMergeCandidates([head, torso], { width: W, height: H, primaryHeightRatio: 0.62 });
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0]!.sourceIds.sort(), ["head", "torso"]);
  const decision = filterCandidates(
    [head, torso, { id: "merged-whole", width: W, height: H, data: merged[0]!.data }],
    { width: W, height: H, primaryHeightRatio: 0.62 },
  );
  assert.equal(decision.needsAttention, false);
  assert.equal(decision.selectedCandidateId, "merged-whole");
});

test("multi-component fractured masks (head+arms + left/right feet, or split bottle) trigger DISCONNECTED_COMPONENTS and MASK_DEFECTIVE", () => {
  const W = 200;
  const H = 200;
  // Simulate Squirtle figurine missing yellow belly: head+arms at top, two disconnected feet at bottom.
  const fracturedFigurine = makeMask("figurine-fractured", W, H, set => {
    fillRect(72, 35, 128, 82)(set); // head
    fillRect(50, 82, 74, 112)(set); // left arm touching head
    fillRect(126, 82, 150, 112)(set); // right arm touching head
    fillRect(62, 145, 86, 175)(set); // left foot disconnected
    fillRect(114, 145, 138, 175)(set); // right foot disconnected
  });
  const st = analyzeBinaryMask(fracturedFigurine.data, W, H);
  assert.ok(st.pixelBox);
  const q = inspectMaskQuality(st.bits, W, H, st.pixelBox, st.areaPixels);
  assert.equal(q.defective, true);
  assert.equal(q.significantComponents, 3);
  assert.ok(q.defectReasons.includes("DISCONNECTED_COMPONENTS"));
  assert.ok(q.defectReasons.includes("LARGE_CENTER_VOID"));

  const dec = filterCandidates([fracturedFigurine], { width: W, height: H });
  assert.equal(dec.needsAttention, true);
  assert.equal(dec.attentionReason, "MASK_DEFECTIVE");

  const plan = planBoxRepairPrompts(st.bits, W, H, { xMin: 0.2, yMin: 0.15, xMax: 0.8, yMax: 0.9 }, q);
  assert.ok(plan);
  // Missing belly spans x=[75..125] (0.375..0.625), y=[83..144] (0.415..0.72)
  assert.ok(plan.gapPoint.x > 0.38 && plan.gapPoint.x < 0.62, `gapPoint.x=${plan.gapPoint.x} should land inside missing belly`);
  assert.ok(plan.gapPoint.y > 0.42 && plan.gapPoint.y < 0.72, `gapPoint.y=${plan.gapPoint.y} should land inside missing belly`);
  assert.ok(plan.prompts.length >= 2 && plan.prompts.length <= 3, "should include gap point + 1-2 component anchor points");
  assert.ok(plan.prompts.every(p => p.label === 1));

  // Two-component split bottle (missing high-contrast middle label band)
  const splitBottle = makeMask("bottle-split", W, H, set => {
    fillRect(85, 25, 115, 70)(set); // upper bottle + cap
    fillRect(75, 120, 125, 175)(set); // lower bottle base
  });
  const bst = analyzeBinaryMask(splitBottle.data, W, H);
  const bq = inspectMaskQuality(bst.bits, W, H, bst.pixelBox!, bst.areaPixels);
  assert.equal(bq.defective, true);
  assert.equal(bq.significantComponents, 2);
  assert.ok(bq.defectReasons.includes("DISCONNECTED_COMPONENTS"));
  const bPlan = planBoxRepairPrompts(bst.bits, W, H, { xMin: 0.3, yMin: 0.1, xMax: 0.7, yMax: 0.92 }, bq);
  assert.ok(bPlan);
  assert.ok(bPlan.gapPoint.y > 0.35 && bPlan.gapPoint.y < 0.60, `bottle gapPoint.y=${bPlan.gapPoint.y} should land in missing middle label`);
});

test("single-component open hollow products (headphones, mug handle, 4-legged stool) are NOT falsely flagged as MASK_DEFECTIVE", () => {
  const W = 200;
  const H = 200;
  // U-shaped / arch headphones with large open center void (centerFillRatio < 0.15) but 1 connected component
  const headphones = makeMask("headphones", W, H, set => {
    fillRect(50, 30, 150, 48)(set); // top headband
    fillRect(50, 48, 68, 160)(set); // left earcup + stem
    fillRect(132, 48, 150, 160)(set); // right earcup + stem
  });
  const hSt = analyzeBinaryMask(headphones.data, W, H);
  const hQ = inspectMaskQuality(hSt.bits, W, H, hSt.pixelBox!, hSt.areaPixels);
  assert.equal(hQ.significantComponents, 1);
  assert.ok(hQ.centerFillRatio < 0.25, "headphones center is naturally open");
  assert.equal(hQ.defective, false, "single-component hollow headphones must not false-positive");

  // Four-legged stool (connected seat + legs with gaps between legs)
  const stool = makeMask("stool", W, H, set => {
    fillRect(55, 50, 145, 72)(set); // seat
    fillRect(60, 72, 72, 165)(set); // leg 1
    fillRect(88, 72, 98, 155)(set); // leg 2
    fillRect(108, 72, 118, 155)(set); // leg 3
    fillRect(128, 72, 140, 165)(set); // leg 4
  });
  const sSt = analyzeBinaryMask(stool.data, W, H);
  const sQ = inspectMaskQuality(sSt.bits, W, H, sSt.pixelBox!, sSt.areaPixels);
  assert.equal(sQ.significantComponents, 1);
  assert.equal(sQ.defective, false);

  // Closed-loop headphones / ring (single connected component with 1 large enclosed interior hole)
  const closedLoop = makeMask("closed-headphones", W, H, set => {
    fillRect(50, 30, 150, 48)(set); // top arch
    fillRect(50, 48, 68, 160)(set); // left cup
    fillRect(132, 48, 150, 160)(set); // right cup
    fillRect(50, 145, 150, 160)(set); // bottom earcup touch closing the loop
  });
  const clSt = analyzeBinaryMask(closedLoop.data, W, H);
  const clQ = inspectMaskQuality(clSt.bits, W, H, clSt.pixelBox!, clSt.areaPixels);
  assert.equal(clQ.significantComponents, 1);
  assert.ok(clQ.largestInteriorHoleRatio >= 0.18, "should report large enclosed hole metric");
  assert.equal(clQ.defective, false, "binary-only quality gate must NOT falsely reject closed-loop hollow products without RGB check");
});

test("tryBuildBridgeUnionMask safely unites complementary middle part into 1 clean component and rejects background leaks", () => {
  const W = 200;
  const H = 200;
  const promptBox = { xMin: 0.2, yMin: 0.15, xMax: 0.8, yMax: 0.9 };
  const initial = makeMask("init", W, H, set => {
    fillRect(72, 35, 128, 82)(set);
    fillRect(50, 82, 74, 112)(set);
    fillRect(126, 82, 150, 112)(set);
    fillRect(62, 145, 86, 175)(set);
    fillRect(114, 145, 138, 175)(set);
  });
  const initSt = analyzeBinaryMask(initial.data, W, H);
  const initQ = inspectMaskQuality(initSt.bits, W, H, initSt.pixelBox!, initSt.areaPixels);

  // Complementary belly-only retry touching head, arms, and both feet
  const bellyOnly = makeMask("belly", W, H, fillRect(68, 80, 132, 150));
  const bellySt = analyzeBinaryMask(bellyOnly.data, W, H);
  const bridged = tryBuildBridgeUnionMask(initSt.bits, bellySt.bits, W, H, promptBox, initQ);
  assert.ok(bridged, "touching complementary belly should bridge into 1 clean unified mask");
  assert.equal(bridged.quality.defective, false);
  assert.equal(bridged.quality.significantComponents, 1);

  // Background leak covering entire frame must be rejected
  const bgLeak = makeMask("bg", W, H, fillRect(0, 0, 199, 199));
  const bgSt = analyzeBinaryMask(bgLeak.data, W, H);
  const rejected = tryBuildBridgeUnionMask(initSt.bits, bgSt.bits, W, H, promptBox, initQ);
  assert.equal(rejected, null);
});
