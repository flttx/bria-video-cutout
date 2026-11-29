import { inspectMaskDebris } from "./turntable-mask-debris.js";

export interface PixelBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NormalizedPoint {
  x: number;
  y: number;
  label: 0 | 1;
}

export interface NormalizedBox {
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
}

export type TurntableAttentionReason =
  | "MULTIPLE_OBJECTS"
  | "NO_VALID_MASK"
  | "ONLY_FRAGMENTS"
  | "TRUNCATED"
  | "MASK_DEFECTIVE"
  | "APPEARANCE_MISMATCH"
  | "SEGMENT_FAILED";

export type TurntableCandidateKind = "primary" | "sub" | "variant" | "background" | "fragment";

export interface BinaryMaskInput {
  id: string;
  width: number;
  height: number;
  data: Uint8Array;
}

export type MaskDefectReason =
  | "LOW_FILL"
  | "HIGH_ROUGHNESS"
  | "POROUS_HOLES"
  | "CLUSTERED_PINHOLES"
  | "LOWER_MASK_DEBRIS"
  | "DISCONNECTED_COMPONENTS"
  | "LARGE_CENTER_VOID";

export interface MaskQualityMetrics {
  fillRatio: number;
  roughness: number;
  holeCount: number;
  significantComponents: number;
  mainComponentRatio: number;
  centerFillRatio: number;
  largestInteriorHoleRatio: number;
  defectReasons: MaskDefectReason[];
  defective: boolean;
}

export interface BoxRepairPlan {
  gapPoint: NormalizedPoint;
  prompts: NormalizedPoint[];
}

export interface FilterContext {
  width: number;
  height: number;
  primaryHeightRatio?: number;
  primaryAreaRatio?: number;
  appearanceScores?: Map<string, number>;
}

export interface TurntableFilterConfig {
  maskThreshold: number;
  minValidAreaRatio: number;
  dedupeIouThreshold: number;
  protrusionDiffRatio: number;
  protrusionBboxExpandRatio: number;
  subCoverageThreshold: number;
  subMaxAreaRatio: number;
  bgAreaRatioThreshold: number;
  bgMinTouchedEdges: number;
  multiObjectGapRatio: number;
  fragmentHeightRatioOfPrimary: number;
  fragmentAbsoluteAreaRatio: number;
  truncatedEdgeCoverage: number;
}

export const DEFAULT_FILTER_CONFIG: TurntableFilterConfig = {
  maskThreshold: 128,
  minValidAreaRatio: 0.002,
  dedupeIouThreshold: 0.90,
  protrusionDiffRatio: 0.03,
  protrusionBboxExpandRatio: 0.08,
  subCoverageThreshold: 0.95,
  subMaxAreaRatio: 0.80,
  bgAreaRatioThreshold: 0.65,
  bgMinTouchedEdges: 3,
  multiObjectGapRatio: 0.88,
  fragmentHeightRatioOfPrimary: 0.18,
  fragmentAbsoluteAreaRatio: 0.012,
  truncatedEdgeCoverage: 0.45,
};

export interface EdgeCoverage {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface FilteredCandidate {
  id: string;
  pixelBox: PixelBox;
  areaPixels: number;
  areaRatio: number;
  kind: TurntableCandidateKind;
  parentCandidateId?: string;
  variantOf?: string;
  subCandidateIds: string[];
  edgeCoverage: EdgeCoverage;
  appearanceScore?: number;
}

export interface FilterDecision {
  candidates: FilteredCandidate[];
  selectedCandidateId?: string;
  needsAttention: boolean;
  attentionReason?: TurntableAttentionReason;
}

interface AnalyzedMask {
  id: string;
  bits: Uint8Array;
  pixelBox: PixelBox;
  areaPixels: number;
  areaRatio: number;
  edgeCoverage: EdgeCoverage;
  quality: MaskQualityMetrics;
  kind: TurntableCandidateKind;
  parentCandidateId?: string;
  variantOf?: string;
  subCandidateIds: string[];
  collapsed: boolean;
  appearanceScore?: number;
}

export function analyzeBinaryMask(
  data: Uint8Array,
  width: number,
  height: number,
  threshold = DEFAULT_FILTER_CONFIG.maskThreshold,
): { bits: Uint8Array; pixelBox: PixelBox | null; areaPixels: number; areaRatio: number; edgeCoverage: EdgeCoverage } {
  const total = width * height;
  if (width < 1 || height < 1 || data.length !== total) {
    throw new Error("INVALID_MASK_DIMENSIONS");
  }
  const bits = new Uint8Array(total);
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let areaPixels = 0;
  let topCount = 0;
  let bottomCount = 0;
  let leftCount = 0;
  let rightCount = 0;
  // SAM 2 auto-segment masks frequently have a 1-4px border inset; measure border contact over a small edge band.
  const margin = Math.max(1, Math.min(6, Math.floor(Math.min(width, height) * 0.006)));
  const topCols = new Uint8Array(width);
  const bottomCols = new Uint8Array(width);
  const leftRows = new Uint8Array(height);
  const rightRows = new Uint8Array(height);

  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      if (data[rowOffset + x]! >= threshold) {
        bits[rowOffset + x] = 1;
        areaPixels++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (y < margin) topCols[x] = 1;
        if (y >= height - margin) bottomCols[x] = 1;
        if (x < margin) leftRows[y] = 1;
        if (x >= width - margin) rightRows[y] = 1;
      }
    }
  }
  for (let x = 0; x < width; x++) {
    if (topCols[x]) topCount++;
    if (bottomCols[x]) bottomCount++;
  }
  for (let y = 0; y < height; y++) {
    if (leftRows[y]) leftCount++;
    if (rightRows[y]) rightCount++;
  }

  return {
    bits,
    pixelBox: maxX < minX ? null : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
    areaPixels,
    areaRatio: areaPixels / total,
    edgeCoverage: {
      top: topCount / width,
      bottom: bottomCount / width,
      left: leftCount / height,
      right: rightCount / height,
    },
  };
}

interface DownsampledComponent {
  id: number;
  area: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface DownsampledMaskAnalysis {
  dw: number;
  dh: number;
  small: Uint8Array;
  smallArea: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  labels: Int32Array;
  components: DownsampledComponent[];
  significantComponents: DownsampledComponent[];
  mainComponentRatio: number;
  secondComponentRatio: number;
  topTwoGapRatio: number;
  centerFillRatio: number;
  roughness: number;
  holeCount: number;
  largestHoleArea: number;
  largestHoleId: number;
  clusteredPinholes: boolean;
  largestInteriorHoleRatio: number;
  bw: number;
  bh: number;
  holeLabels: Int32Array;
}

function analyzeDownsampledMask(bits: Uint8Array, width: number, height: number): DownsampledMaskAnalysis | null {
  // Normalize mask to <= 256px max width for scale-invariant roughness, component & interior hole analysis.
  const scale = Math.min(1, 256 / Math.max(1, width));
  const dw = Math.max(16, Math.round(width * scale));
  const dh = Math.max(16, Math.round(height * scale));
  const small = new Uint8Array(dw * dh);

  let minX = dw;
  let minY = dh;
  let maxX = -1;
  let maxY = -1;
  let smallArea = 0;

  for (let y = 0; y < dh; y++) {
    const sy = Math.min(height - 1, Math.floor((y * height) / dh));
    const sRow = sy * width;
    const dRow = y * dw;
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(width - 1, Math.floor((x * width) / dw));
      if (bits[sRow + sx]) {
        small[dRow + x] = 1;
        smallArea++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (smallArea === 0 || maxX < minX) return null;

  let transitions = 0;
  for (let y = minY; y <= maxY; y++) {
    const row = y * dw;
    for (let x = minX; x <= maxX; x++) {
      const v = small[row + x]!;
      if (x + 1 < dw && v !== small[row + x + 1]) transitions++;
      if (y + 1 < dh && v !== small[(y + 1) * dw + x]) transitions++;
    }
  }
  const roughness = transitions / Math.sqrt(Math.max(1, smallArea));

  // 8-connectivity foreground component scan inside downsampled bbox.
  const labels = new Int32Array(dw * dh);
  const ccQueue = new Int32Array(dw * dh);
  const components: DownsampledComponent[] = [];
  let nextCompId = 0;

  for (let y = minY; y <= maxY; y++) {
    const row = y * dw;
    for (let x = minX; x <= maxX; x++) {
      const startIdx = row + x;
      if (!small[startIdx] || labels[startIdx]) continue;
      const compId = ++nextCompId;
      let h = 0;
      let t = 0;
      let area = 0;
      let cx0 = x;
      let cy0 = y;
      let cx1 = x;
      let cy1 = y;
      labels[startIdx] = compId;
      ccQueue[t++] = startIdx;
      while (h < t) {
        const cur = ccQueue[h++]!;
        const px = cur % dw;
        const py = (cur / dw) | 0;
        area++;
        if (px < cx0) cx0 = px;
        if (px > cx1) cx1 = px;
        if (py < cy0) cy0 = py;
        if (py > cy1) cy1 = py;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = py + dy;
          if (ny < minY || ny > maxY) continue;
          const nRow = ny * dw;
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = px + dx;
            if (nx < minX || nx > maxX) continue;
            const nIdx = nRow + nx;
            if (small[nIdx] && !labels[nIdx]) {
              labels[nIdx] = compId;
              ccQueue[t++] = nIdx;
            }
          }
        }
      }
      components.push({ id: compId, area, minX: cx0, minY: cy0, maxX: cx1, maxY: cy1 });
    }
  }

  components.sort((a, b) => b.area - a.area || a.id - b.id);
  const sigMinArea = Math.max(8, Math.round(smallArea * 0.03));
  const significantComponents = components.filter(c => c.area >= sigMinArea);
  const mainComponentRatio = components[0] ? components[0].area / smallArea : 0;
  const secondComponentRatio = significantComponents[1] ? significantComponents[1].area / smallArea : 0;

  const boxW = maxX - minX + 1;
  const boxH = maxY - minY + 1;
  let topTwoGapRatio = 0;
  if (significantComponents.length >= 2) {
    const c0 = significantComponents[0]!;
    const c1 = significantComponents[1]!;
    const gapX = Math.max(0, Math.max(c0.minX - c1.maxX - 1, c1.minX - c0.maxX - 1));
    const gapY = Math.max(0, Math.max(c0.minY - c1.maxY - 1, c1.minY - c0.maxY - 1));
    topTwoGapRatio = Math.hypot(gapX, gapY) / Math.max(1, Math.min(boxW, boxH));
  }

  // Central 40% x 40% foreground fill ratio inside mask bbox.
  const cX0 = Math.max(minX, Math.floor(minX + boxW * 0.3));
  const cX1 = Math.min(maxX, Math.ceil(minX + boxW * 0.7));
  const cY0 = Math.max(minY, Math.floor(minY + boxH * 0.3));
  const cY1 = Math.min(maxY, Math.ceil(minY + boxH * 0.7));
  let centerTotal = 0;
  let centerFg = 0;
  for (let y = cY0; y <= cY1; y++) {
    const row = y * dw;
    for (let x = cX0; x <= cX1; x++) {
      centerTotal++;
      if (small[row + x]) centerFg++;
    }
  }
  const centerFillRatio = centerTotal > 0 ? centerFg / centerTotal : 0;

  // Flood-fill exterior around padded bbox to count enclosed interior holes and track the largest hole.
  const bw = boxW + 2;
  const bh = boxH + 2;
  const ext = new Uint8Array(bw * bh);
  const queue = new Int32Array(bw * bh);
  let head = 0;
  let tail = 0;
  ext[0] = 1;
  queue[tail++] = 0;
  while (head < tail) {
    const cur = queue[head++]!;
    const cx = cur % bw;
    const cy = (cur / bw) | 0;
    const neighbors = [
      [cx - 1, cy],
      [cx + 1, cy],
      [cx, cy - 1],
      [cx, cy + 1],
    ];
    for (const [nx, ny] of neighbors) {
      if (nx! < 0 || ny! < 0 || nx! >= bw || ny! >= bh) continue;
      const nIdx = ny! * bw + nx!;
      if (ext[nIdx]) continue;
      const mx = minX + nx! - 1;
      const my = minY + ny! - 1;
      const isFg = mx >= 0 && my >= 0 && mx < dw && my < dh && small[my * dw + mx] === 1;
      if (!isFg) {
        ext[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
  }

  let holeCount = 0;
  let largestHoleArea = 0;
  let largestHoleId = 0;
  // Overlapping windows each span about a third of the equivalent solid subject width.
  // Size by foreground area so a few stray pixels expanding the bbox cannot dilute a local defect.
  const tileSize = Math.max(5, Math.round(Math.sqrt(smallArea) * 0.16));
  const tileCols = Math.ceil(bw / tileSize) + 1;
  const windowCounts = new Uint32Array(tileCols * (Math.ceil(bh / tileSize) + 1));
  const maxPinholeArea = Math.max(4, Math.round(smallArea * 0.0015));
  let smallHoles = 0;
  let peakLocalCount = 0;
  const holeLabels = new Int32Array(bw * bh);
  for (let y = 1; y < bh - 1; y++) {
    for (let x = 1; x < bw - 1; x++) {
      const idx = y * bw + x;
      if (ext[idx] || holeLabels[idx]) continue;
      const mx = minX + x - 1;
      const my = minY + y - 1;
      if (small[my * dw + mx] !== 0) continue;
      const hId = ++holeCount;
      let hArea = 0;
      let sumX = 0;
      let sumY = 0;
      let h2 = 0;
      let t2 = 0;
      holeLabels[idx] = hId;
      queue[t2++] = idx;
      while (h2 < t2) {
        const cur = queue[h2++]!;
        hArea++;
        const cx = cur % bw;
        const cy = (cur / bw) | 0;
        sumX += cx;
        sumY += cy;
        const neighbors = [
          [cx - 1, cy],
          [cx + 1, cy],
          [cx, cy - 1],
          [cx, cy + 1],
        ];
        for (const [nx, ny] of neighbors) {
          if (nx! < 1 || ny! < 1 || nx! >= bw - 1 || ny! >= bh - 1) continue;
          const nIdx = ny! * bw + nx!;
          if (ext[nIdx] || holeLabels[nIdx]) continue;
          if (small[(minY + ny! - 1) * dw + (minX + nx! - 1)] === 0) {
            holeLabels[nIdx] = hId;
            queue[t2++] = nIdx;
          }
        }
      }
      if (hArea > largestHoleArea) {
        largestHoleArea = hArea;
        largestHoleId = hId;
      }
      if (hArea <= maxPinholeArea) {
        smallHoles++;
        const col = Math.floor(sumX / hArea / tileSize);
        const row = Math.floor(sumY / hArea / tileSize);
        // The hole center belongs to four overlapping 2×2-tile windows. Count each hole once per window.
        for (let wy = row; wy <= row + 1; wy++) {
          for (let wx = col; wx <= col + 1; wx++) {
            const index = wy * tileCols + wx;
            windowCounts[index] = windowCounts[index]! + 1;
            peakLocalCount = Math.max(peakLocalCount, windowCounts[index]!);
          }
        }
      }
    }
  }

  const largestInteriorHoleRatio = largestHoleArea / Math.max(1, boxW * boxH);

  return {
    dw,
    dh,
    small,
    smallArea,
    minX,
    minY,
    maxX,
    maxY,
    labels,
    components,
    significantComponents,
    mainComponentRatio,
    secondComponentRatio,
    topTwoGapRatio,
    centerFillRatio,
    roughness,
    holeCount,
    largestHoleArea,
    largestHoleId,
    clusteredPinholes: peakLocalCount >= 9 && peakLocalCount >= smallHoles / 4,
    largestInteriorHoleRatio,
    bw,
    bh,
    holeLabels,
  };
}

export function inspectMaskQuality(
  bits: Uint8Array,
  width: number,
  height: number,
  pixelBox: PixelBox,
  areaPixels: number,
): MaskQualityMetrics {
  const bboxArea = Math.max(1, pixelBox.width * pixelBox.height);
  const fillRatio = areaPixels / bboxArea;
  const ds = analyzeDownsampledMask(bits, width, height);

  if (!ds) {
    return {
      fillRatio: 0,
      roughness: 99,
      holeCount: 0,
      significantComponents: 0,
      mainComponentRatio: 0,
      centerFillRatio: 0,
      largestInteriorHoleRatio: 0,
      defectReasons: ["LOW_FILL"],
      defective: true,
    };
  }

  const defectReasons: MaskDefectReason[] = [];
  if (fillRatio < 0.16) defectReasons.push("LOW_FILL");
  if (ds.roughness >= 22.0) defectReasons.push("HIGH_ROUGHNESS");
  if (ds.holeCount >= 60 && ds.roughness >= 16.0) defectReasons.push("POROUS_HOLES");
  if (ds.clusteredPinholes) defectReasons.push("CLUSTERED_PINHOLES");
  if (inspectMaskDebris(bits, width, height, pixelBox)) defectReasons.push("LOWER_MASK_DEBRIS");

  const sigCount = ds.significantComponents.length;
  const fractured =
    (sigCount >= 2 && ds.mainComponentRatio <= 0.88) ||
    (sigCount >= 3 && ds.mainComponentRatio <= 0.92) ||
    (sigCount >= 2 && ds.secondComponentRatio >= 0.05 && ds.topTwoGapRatio >= 0.04);
  if (fractured) {
    defectReasons.push("DISCONNECTED_COMPONENTS");
  }

  // Never mark a single-component hollow product (e.g. headphones, closed headband, ring) defective
  // purely from binary mask geometry; only flag LARGE_CENTER_VOID here when coupled with fracture.
  // Single-component enclosed giant holes are verified against RGB exterior background in turntable-drafts.ts.
  if (fractured && ds.centerFillRatio < 0.30) {
    defectReasons.push("LARGE_CENTER_VOID");
  }

  return {
    fillRatio: Number(fillRatio.toFixed(4)),
    roughness: Number(ds.roughness.toFixed(2)),
    holeCount: ds.holeCount,
    significantComponents: sigCount,
    mainComponentRatio: Number(ds.mainComponentRatio.toFixed(4)),
    centerFillRatio: Number(ds.centerFillRatio.toFixed(4)),
    largestInteriorHoleRatio: Number(ds.largestInteriorHoleRatio.toFixed(4)),
    defectReasons,
    defective: defectReasons.length > 0,
  };
}

function findComponentInteriorAnchor(
  ds: DownsampledMaskAnalysis,
  comp: DownsampledComponent,
  boxX0: number,
  boxY0: number,
  boxX1: number,
  boxY1: number,
): NormalizedPoint | null {
  const cw = comp.maxX - comp.minX + 3;
  const ch = comp.maxY - comp.minY + 3;
  const dist = new Int32Array(cw * ch).fill(-1);
  const queue = new Int32Array(cw * ch);
  let head = 0;
  let tail = 0;

  for (let ly = 0; ly < ch; ly++) {
    const my = comp.minY + ly - 1;
    for (let lx = 0; lx < cw; lx++) {
      const mx = comp.minX + lx - 1;
      const inComp = mx >= 0 && my >= 0 && mx < ds.dw && my < ds.dh && ds.labels[my * ds.dw + mx] === comp.id;
      if (!inComp) {
        const idx = ly * cw + lx;
        dist[idx] = 0;
        queue[tail++] = idx;
      }
    }
  }

  let bestDist = 0;
  let bestX = -1;
  let bestY = -1;
  while (head < tail) {
    const cur = queue[head++]!;
    const lx = cur % cw;
    const ly = (cur / cw) | 0;
    const nextD = dist[cur]! + 1;
    for (const [nx, ny] of [
      [lx - 1, ly],
      [lx + 1, ly],
      [lx, ly - 1],
      [lx, ly + 1],
    ]) {
      if (nx! < 0 || ny! < 0 || nx! >= cw || ny! >= ch) continue;
      const nIdx = ny! * cw + nx!;
      if (dist[nIdx] !== -1) continue;
      dist[nIdx] = nextD;
      queue[tail++] = nIdx;
      const mx = comp.minX + nx! - 1;
      const my = comp.minY + ny! - 1;
      if (mx >= boxX0 && mx <= boxX1 && my >= boxY0 && my <= boxY1 && nextD > bestDist) {
        bestDist = nextD;
        bestX = mx;
        bestY = my;
      }
    }
  }

  if (bestX < 0 || bestY < 0) return null;
  return {
    x: Number(Math.max(0, Math.min(1, (bestX + 0.5) / ds.dw)).toFixed(4)),
    y: Number(Math.max(0, Math.min(1, (bestY + 0.5) / ds.dh)).toFixed(4)),
    label: 1,
  };
}

/**
 * Plans deterministic positive repair points for a pure-box mask that suffered multi-part fracture
 * or a large enclosed center void: 1 pole-of-inaccessibility point deep inside the missing gap +
 * up to 2 interior anchor points on existing major components so SAM 2 unites rather than flips.
 */
export function planBoxRepairPrompts(
  bits: Uint8Array,
  width: number,
  height: number,
  promptBox: NormalizedBox,
  quality: MaskQualityMetrics,
): BoxRepairPlan | null {
  const hasFracture = quality.defectReasons.includes("DISCONNECTED_COMPONENTS");
  const hasCenterVoid =
    quality.defectReasons.includes("LARGE_CENTER_VOID") ||
    (quality.significantComponents === 1 && quality.largestInteriorHoleRatio >= 0.18 && quality.fillRatio < 0.48);
  if (!hasFracture && !hasCenterVoid) return null;

  const ds = analyzeDownsampledMask(bits, width, height);
  if (!ds) return null;

  const px0 = Math.max(0, Math.min(ds.dw - 1, Math.floor(Math.min(promptBox.xMin, promptBox.xMax) * ds.dw)));
  const px1 = Math.max(0, Math.min(ds.dw - 1, Math.ceil(Math.max(promptBox.xMin, promptBox.xMax) * ds.dw) - 1));
  const py0 = Math.max(0, Math.min(ds.dh - 1, Math.floor(Math.min(promptBox.yMin, promptBox.yMax) * ds.dh)));
  const py1 = Math.max(0, Math.min(ds.dh - 1, Math.ceil(Math.max(promptBox.yMin, promptBox.yMax) * ds.dh) - 1));
  const pW = Math.max(1, px1 - px0 + 1);
  const pH = Math.max(1, py1 - py0 + 1);

  const innerPx0 = Math.min(px1, px0 + Math.floor(pW * 0.08));
  const innerPx1 = Math.max(px0, px1 - Math.floor(pW * 0.08));
  const innerPy0 = Math.min(py1, py0 + Math.floor(pH * 0.08));
  const innerPy1 = Math.max(py0, py1 - Math.floor(pH * 0.08));

  const mW = ds.maxX - ds.minX + 1;
  const mH = ds.maxY - ds.minY + 1;
  const sx0 = Math.max(innerPx0, ds.minX + Math.floor(mW * 0.08));
  const sx1 = Math.min(innerPx1, ds.maxX - Math.floor(mW * 0.08));
  const sy0 = Math.max(innerPy0, ds.minY + Math.floor(mH * 0.08));
  const sy1 = Math.min(innerPy1, ds.maxY - Math.floor(mH * 0.08));
  if (sx1 < sx0 || sy1 < sy0) return null;

  // Multi-source BFS distance from all foreground pixels in O(dw * dh).
  const distToFg = new Int32Array(ds.dw * ds.dh).fill(-1);
  const queue = new Int32Array(ds.dw * ds.dh);
  let head = 0;
  let tail = 0;
  for (let i = 0; i < ds.small.length; i++) {
    if (ds.small[i]) {
      distToFg[i] = 0;
      queue[tail++] = i;
    }
  }
  while (head < tail) {
    const cur = queue[head++]!;
    const cx = cur % ds.dw;
    const cy = (cur / ds.dw) | 0;
    const nextD = distToFg[cur]! + 1;
    for (const [nx, ny] of [
      [cx - 1, cy],
      [cx + 1, cy],
      [cx, cy - 1],
      [cx, cy + 1],
    ]) {
      if (nx! < 0 || ny! < 0 || nx! >= ds.dw || ny! >= ds.dh) continue;
      const nIdx = ny! * ds.dw + nx!;
      if (distToFg[nIdx] !== -1) continue;
      distToFg[nIdx] = nextD;
      queue[tail++] = nIdx;
    }
  }

  let gapX = -1;
  let gapY = -1;

  if (!hasFracture && hasCenterVoid && ds.largestHoleId > 0) {
    // Single-component giant enclosed hole: pick deepest pixel inside the largest hole.
    let bestD = 0;
    for (let y = sy0; y <= sy1; y++) {
      const hy = y - ds.minY + 1;
      if (hy < 1 || hy >= ds.bh - 1) continue;
      for (let x = sx0; x <= sx1; x++) {
        const hx = x - ds.minX + 1;
        if (hx < 1 || hx >= ds.bw - 1) continue;
        if (ds.holeLabels[hy * ds.bw + hx] !== ds.largestHoleId) continue;
        const d = distToFg[y * ds.dw + x]!;
        if (d > bestD) {
          bestD = d;
          gapX = x;
          gapY = y;
        }
      }
    }
  } else {
    // Multi-component fracture: precompute foreground & distinct significant component spans per row/col.
    const sigIds = new Set(ds.significantComponents.map(c => c.id));
    const rowMinX = new Int32Array(ds.dh).fill(ds.dw);
    const rowMaxX = new Int32Array(ds.dh).fill(-1);
    const rowFirstSig = new Int32Array(ds.dh);
    const rowLastSig = new Int32Array(ds.dh);
    const colMinY = new Int32Array(ds.dw).fill(ds.dh);
    const colMaxY = new Int32Array(ds.dw).fill(-1);
    const colFirstSig = new Int32Array(ds.dw);
    const colLastSig = new Int32Array(ds.dw);

    for (let y = ds.minY; y <= ds.maxY; y++) {
      const row = y * ds.dw;
      for (let x = ds.minX; x <= ds.maxX; x++) {
        const label = ds.labels[row + x]!;
        if (!label) continue;
        if (x < rowMinX[y]!) rowMinX[y] = x;
        if (x > rowMaxX[y]!) rowMaxX[y] = x;
        if (y < colMinY[x]!) colMinY[x] = y;
        if (y > colMaxY[x]!) colMaxY[x] = y;
        if (sigIds.has(label)) {
          if (!rowFirstSig[y]) rowFirstSig[y] = label;
          rowLastSig[y] = label;
          if (!colFirstSig[x]) colFirstSig[x] = label;
          colLastSig[x] = label;
        }
      }
    }

    const maskMidX = (ds.minX + ds.maxX) / 2;
    const maskMidY = (ds.minY + ds.maxY) / 2;
    const midX0 = Math.floor(ds.minX + mW * 0.25);
    const midX1 = Math.ceil(ds.minX + mW * 0.75);
    const midY0 = Math.floor(ds.minY + mH * 0.25);
    const midY1 = Math.ceil(ds.minY + mH * 0.75);

    // Tiered selection: prefer empty pixels directly between distinct significant components, then doubly bracketed,
    // then singly bracketed, then central fallback — maximizing distance from nearest foreground edge.
    let bestTier = 0;
    let bestScore = -1;
    for (let y = sy0; y <= sy1; y++) {
      const row = y * ds.dw;
      const hBracket = rowMaxX[y]! > rowMinX[y]!;
      const hDistinct = hBracket && rowFirstSig[y]! > 0 && rowLastSig[y]! > 0 && rowFirstSig[y] !== rowLastSig[y];
      for (let x = sx0; x <= sx1; x++) {
        if (ds.small[row + x]) continue;
        const d = distToFg[row + x]!;
        if (d <= 0) continue;
        const inH = hBracket && x > rowMinX[y]! && x < rowMaxX[y]!;
        const vBracket = colMaxY[x]! > colMinY[x]!;
        const inV = vBracket && y > colMinY[x]! && y < colMaxY[x]!;
        const vDistinct = inV && colFirstSig[x]! > 0 && colLastSig[x]! > 0 && colFirstSig[x] !== colLastSig[x];
        const inHDistinct = inH && hDistinct;

        let tier = 0;
        if (inHDistinct || vDistinct) tier = 4;
        else if (inH && inV) tier = 3;
        else if (inH || inV) tier = 2;
        else if (x >= midX0 && x <= midX1 && y >= midY0 && y <= midY1) tier = 1;
        if (tier === 0) continue;

        const centerBias = 1 - Math.min(1, Math.hypot(x - maskMidX, y - maskMidY) / Math.max(1, Math.hypot(mW, mH)));
        const score = d + centerBias * 0.5;
        if (tier > bestTier || (tier === bestTier && score > bestScore)) {
          bestTier = tier;
          bestScore = score;
          gapX = x;
          gapY = y;
        }
      }
    }
  }

  if (gapX < 0 || gapY < 0) return null;
  const gapPoint: NormalizedPoint = {
    x: Number(Math.max(0, Math.min(1, (gapX + 0.5) / ds.dw)).toFixed(4)),
    y: Number(Math.max(0, Math.min(1, (gapY + 0.5) / ds.dh)).toFixed(4)),
    label: 1,
  };

  const prompts: NormalizedPoint[] = [gapPoint];
  for (const comp of ds.significantComponents.slice(0, 2)) {
    const anchor = findComponentInteriorAnchor(ds, comp, px0, py0, px1, py1);
    if (anchor) prompts.push(anchor);
  }
  return { gapPoint, prompts };
}

export function measureOutsideBoxRatio(
  bits: Uint8Array,
  width: number,
  height: number,
  box: NormalizedBox,
  padRatio = 0.08,
): number {
  const bx0 = Math.min(box.xMin, box.xMax);
  const bx1 = Math.max(box.xMin, box.xMax);
  const by0 = Math.min(box.yMin, box.yMax);
  const by1 = Math.max(box.yMin, box.yMax);
  const bw = bx1 - bx0;
  const bh = by1 - by0;
  const xMin = Math.max(0, Math.floor((bx0 - bw * padRatio) * width));
  const xMax = Math.min(width - 1, Math.ceil((bx1 + bw * padRatio) * width));
  const yMin = Math.max(0, Math.floor((by0 - bh * padRatio) * height));
  const yMax = Math.min(height - 1, Math.ceil((by1 + bh * padRatio) * height));

  let total = 0;
  let outside = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const yOut = y < yMin || y > yMax;
    for (let x = 0; x < width; x++) {
      if (!bits[row + x]) continue;
      total++;
      if (yOut || x < xMin || x > xMax) outside++;
    }
  }
  return total > 0 ? outside / total : 1;
}

export function maskIntersectionCount(aBits: Uint8Array, bBits: Uint8Array): number {
  const len = Math.min(aBits.length, bBits.length);
  let count = 0;
  for (let i = 0; i < len; i++) {
    if (aBits[i] && bBits[i]) count++;
  }
  return count;
}

/**
 * Builds a deterministic pixel union of an initial fractured mask and a complementary retry mask
 * (e.g. when SAM 2 flipped to segment only the missing middle part). Strictly gated so it only
 * succeeds when the retry mask bridges/touches existing components inside the box and yields a
 * clean non-defective, non-background unified silhouette.
 */
export function tryBuildBridgeUnionMask(
  initialBits: Uint8Array,
  repairedBits: Uint8Array,
  width: number,
  height: number,
  promptBox: NormalizedBox,
  initialQuality: MaskQualityMetrics,
  cfg: TurntableFilterConfig = DEFAULT_FILTER_CONFIG,
): { data: Uint8Array; pixelBox: PixelBox; areaPixels: number; areaRatio: number; quality: MaskQualityMetrics } | null {
  const initDs = analyzeDownsampledMask(initialBits, width, height);
  if (!initDs || initDs.significantComponents.length < 1) return null;

  // Verify repaired mask touches >= 2 distinct significant components (for fractured masks)
  // or directly touches the single component (for enclosed hole fill).
  const sigIds = new Set(initDs.significantComponents.map(c => c.id));
  const touchedComps = new Set<number>();
  const gap = Math.max(2, Math.min(5, Math.round(Math.min(initDs.dw, initDs.dh) * 0.02)));

  for (let y = 0; y < initDs.dh; y++) {
    const sy = Math.min(height - 1, Math.floor((y * height) / initDs.dh));
    const sRow = sy * width;
    for (let x = 0; x < initDs.dw; x++) {
      const sx = Math.min(width - 1, Math.floor((x * width) / initDs.dw));
      if (!repairedBits[sRow + sx]) continue;
      for (let dy = -gap; dy <= gap; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= initDs.dh) continue;
        const lRow = ny * initDs.dw;
        for (let dx = -gap; dx <= gap; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= initDs.dw) continue;
          const lbl = initDs.labels[lRow + nx]!;
          if (lbl && sigIds.has(lbl)) touchedComps.add(lbl);
        }
      }
    }
  }

  const requiredTouch = initDs.significantComponents.length >= 2 ? 2 : 1;
  if (touchedComps.size < requiredTouch) return null;

  const unionData = new Uint8Array(width * height);
  for (let i = 0; i < unionData.length; i++) {
    if (initialBits[i] || repairedBits[i]) unionData[i] = 255;
  }
  const uStats = analyzeBinaryMask(unionData, width, height, cfg.maskThreshold);
  if (!uStats.pixelBox || uStats.areaPixels === 0) return null;
  if (isBackgroundMask(uStats as { areaRatio: number; edgeCoverage: EdgeCoverage; pixelBox: PixelBox }, width, height, cfg)) {
    return null;
  }
  if (measureOutsideBoxRatio(uStats.bits, width, height, promptBox, 0.08) > 0.20) {
    return null;
  }
  const uQuality = inspectMaskQuality(uStats.bits, width, height, uStats.pixelBox, uStats.areaPixels);
  if (uQuality.defective) return null;
  if (
    initialQuality.significantComponents >= 2 &&
    uQuality.significantComponents >= initialQuality.significantComponents
  ) {
    return null;
  }

  return {
    data: unionData,
    pixelBox: uStats.pixelBox,
    areaPixels: uStats.areaPixels,
    areaRatio: uStats.areaRatio,
    quality: uQuality,
  };
}

function masksTouch(a: AnalyzedMask, b: AnalyzedMask, width: number, height: number, gap = 4): boolean {
  const ax0 = a.pixelBox.x - gap;
  const ay0 = a.pixelBox.y - gap;
  const ax1 = a.pixelBox.x + a.pixelBox.width - 1 + gap;
  const ay1 = a.pixelBox.y + a.pixelBox.height - 1 + gap;
  const bx0 = b.pixelBox.x;
  const by0 = b.pixelBox.y;
  const bx1 = b.pixelBox.x + b.pixelBox.width - 1;
  const by1 = b.pixelBox.y + b.pixelBox.height - 1;
  const ox0 = Math.max(0, Math.max(ax0, bx0));
  const oy0 = Math.max(0, Math.max(ay0, by0));
  const ox1 = Math.min(width - 1, Math.min(ax1, bx1));
  const oy1 = Math.min(height - 1, Math.min(ay1, by1));
  if (ox1 < ox0 || oy1 < oy0) return false;

  const step = Math.max(1, Math.floor(Math.min(width, height) / 256));
  for (let y = oy0; y <= oy1; y += step) {
    const bRow = y * width;
    for (let x = ox0; x <= ox1; x += step) {
      if (!b.bits[bRow + x]) continue;
      for (let dy = -gap; dy <= gap; dy += Math.max(1, Math.floor(gap / 2))) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        const aRow = ny * width;
        for (let dx = -gap; dx <= gap; dx += Math.max(1, Math.floor(gap / 2))) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          if (a.bits[aRow + nx]) return true;
        }
      }
    }
  }
  return false;
}

export function isBackgroundMask(
  item: Pick<AnalyzedMask, "areaRatio" | "edgeCoverage" | "pixelBox">,
  width: number,
  height: number,
  cfg: TurntableFilterConfig = DEFAULT_FILTER_CONFIG,
): boolean {
  const ec = item.edgeCoverage;
  const touchedEdges = [ec.top, ec.bottom, ec.left, ec.right].filter(v => v >= 0.05).length;
  const oppositePairTouched = (ec.top >= 0.3 && ec.bottom >= 0.3) || (ec.left >= 0.3 && ec.right >= 0.3);
  const fullWidthBand = item.pixelBox.width / width >= 0.92 && ec.left >= 0.05 && ec.right >= 0.05;
  const fullHeightBand = item.pixelBox.height / height >= 0.92 && ec.top >= 0.05 && ec.bottom >= 0.05;
  return (
    (item.areaRatio >= cfg.bgAreaRatioThreshold && touchedEdges >= cfg.bgMinTouchedEdges) ||
    (item.areaRatio >= 0.55 && oppositePairTouched) ||
    fullWidthBand ||
    fullHeightBand
  );
}

/**
 * Proposes up to 2 merged whole-object masks when SAM 2 auto-segment splits a multi-tone product
 * (e.g. blue figurine head + yellow torso, or two-tone packaging box) into touching non-overlapping parts.
 */
export function findAdjacentMergeCandidates(
  masks: BinaryMaskInput[],
  ctx: FilterContext,
  overrides?: Partial<TurntableFilterConfig>,
): { id: string; sourceIds: string[]; data: Uint8Array }[] {
  const cfg: TurntableFilterConfig = { ...DEFAULT_FILTER_CONFIG, ...overrides };
  const { width, height } = ctx;
  const parts: AnalyzedMask[] = [];

  for (const mask of masks) {
    if (mask.width !== width || mask.height !== height) continue;
    const stats = analyzeBinaryMask(mask.data, width, height, cfg.maskThreshold);
    if (!stats.pixelBox || stats.areaRatio < cfg.fragmentAbsoluteAreaRatio) continue;
    const quality = inspectMaskQuality(stats.bits, width, height, stats.pixelBox, stats.areaPixels);
    if (quality.defective) continue;
    const analyzed: AnalyzedMask = {
      id: mask.id,
      bits: stats.bits,
      pixelBox: stats.pixelBox,
      areaPixels: stats.areaPixels,
      areaRatio: stats.areaRatio,
      edgeCoverage: stats.edgeCoverage,
      quality,
      kind: "primary",
      subCandidateIds: [],
      collapsed: false,
    };
    if (isBackgroundMask(analyzed, width, height, cfg)) continue;
    parts.push(analyzed);
  }

  if (parts.length < 2) return [];
  parts.sort((a, b) => b.areaPixels - a.areaPixels || a.id.localeCompare(b.id));
  const topParts = parts.slice(0, 8);
  const gap = Math.max(3, Math.min(8, Math.round(Math.min(width, height) * 0.005)));

  const proposals: { id: string; sourceIds: string[]; data: Uint8Array; score: number }[] = [];
  for (let i = 0; i < topParts.length; i++) {
    for (let j = i + 1; j < topParts.length; j++) {
      const a = topParts[i]!;
      const b = topParts[j]!;
      if (maskIoU(a, b, width).iou >= 0.15) continue;
      if (!masksTouch(a, b, width, height, gap)) continue;

      const mergedData = new Uint8Array(width * height);
      for (let k = 0; k < mergedData.length; k++) {
        if (a.bits[k] || b.bits[k]) mergedData[k] = 255;
      }
      const mStats = analyzeBinaryMask(mergedData, width, height, 128);
      if (!mStats.pixelBox || mStats.areaRatio > 0.62) continue;
      if (isBackgroundMask({ areaRatio: mStats.areaRatio, edgeCoverage: mStats.edgeCoverage, pixelBox: mStats.pixelBox }, width, height, cfg)) {
        continue;
      }
      const mQuality = inspectMaskQuality(mStats.bits, width, height, mStats.pixelBox, mStats.areaPixels);
      if (mQuality.defective || mQuality.fillRatio < 0.25) continue;

      // Avoid merging if an existing single mask already covers nearly the same union.
      const alreadyExists = parts.some(p => {
        let inter = 0;
        for (let k = 0; k < mStats.bits.length; k++) if (p.bits[k] && mStats.bits[k]) inter++;
        const union = p.areaPixels + mStats.areaPixels - inter;
        return union > 0 && inter / union >= 0.85;
      });
      if (alreadyExists) continue;

      const mergedH = mStats.pixelBox.height / height;
      const aH = a.pixelBox.height / height;
      const bH = b.pixelBox.height / height;
      let score = mQuality.fillRatio;
      if (ctx.primaryHeightRatio !== undefined) {
        const mergedErr = Math.abs(mergedH - ctx.primaryHeightRatio);
        const bestPartErr = Math.min(Math.abs(aH - ctx.primaryHeightRatio), Math.abs(bH - ctx.primaryHeightRatio));
        if (mergedErr >= bestPartErr) continue;
        score += 1 - Math.min(1, mergedErr / Math.max(0.05, ctx.primaryHeightRatio));
      }
      proposals.push({
        id: `merge-${i}-${j}`,
        sourceIds: [a.id, b.id],
        data: mergedData,
        score,
      });
    }
  }

  proposals.sort((a, b) => b.score - a.score);
  return proposals.slice(0, 2).map(({ id, sourceIds, data }) => ({ id, sourceIds, data }));
}

function intersectionPixels(a: AnalyzedMask, b: AnalyzedMask, width: number): number {
  const x0 = Math.max(a.pixelBox.x, b.pixelBox.x);
  const y0 = Math.max(a.pixelBox.y, b.pixelBox.y);
  const x1 = Math.min(a.pixelBox.x + a.pixelBox.width - 1, b.pixelBox.x + b.pixelBox.width - 1);
  const y1 = Math.min(a.pixelBox.y + a.pixelBox.height - 1, b.pixelBox.y + b.pixelBox.height - 1);
  if (x1 < x0 || y1 < y0) return 0;
  let count = 0;
  for (let y = y0; y <= y1; y++) {
    const rowOffset = y * width;
    for (let x = x0; x <= x1; x++) {
      if (a.bits[rowOffset + x] && b.bits[rowOffset + x]) count++;
    }
  }
  return count;
}

function maskIoU(a: AnalyzedMask, b: AnalyzedMask, width: number): { inter: number; iou: number } {
  const inter = intersectionPixels(a, b, width);
  if (inter === 0) return { inter: 0, iou: 0 };
  const union = a.areaPixels + b.areaPixels - inter;
  return { inter, iou: union > 0 ? inter / union : 0 };
}

function bboxExpandRatio(a: PixelBox, b: PixelBox): number {
  const minW = Math.max(1, Math.min(a.width, b.width));
  const minH = Math.max(1, Math.min(a.height, b.height));
  const dxLeft = Math.abs(a.x - b.x) / minW;
  const dxRight = Math.abs(a.x + a.width - (b.x + b.width)) / minW;
  const dyTop = Math.abs(a.y - b.y) / minH;
  const dyBottom = Math.abs(a.y + a.height - (b.y + b.height)) / minH;
  return Math.max(dxLeft, dxRight, dyTop, dyBottom);
}

/**
 * Pure deterministic candidate mask filter (no IO).
 * All comparisons operate in the single image's upright pixel coordinate space.
 * Never selects by centeredness, largest area, or single-edge contact, and never auto-merges disjoint parts.
 */
export function filterCandidates(
  masks: BinaryMaskInput[],
  ctx: FilterContext,
  overrides?: Partial<TurntableFilterConfig>,
): FilterDecision {
  const cfg: TurntableFilterConfig = { ...DEFAULT_FILTER_CONFIG, ...overrides };
  const { width, height } = ctx;

  // Step 1: Preprocess and drop empty/tiny noise masks.
  const items: AnalyzedMask[] = [];
  for (const mask of masks) {
    if (mask.width !== width || mask.height !== height) continue;
    const stats = analyzeBinaryMask(mask.data, width, height, cfg.maskThreshold);
    if (!stats.pixelBox || stats.areaRatio < cfg.minValidAreaRatio) continue;
    const quality = inspectMaskQuality(stats.bits, width, height, stats.pixelBox, stats.areaPixels);
    items.push({
      id: mask.id,
      bits: stats.bits,
      pixelBox: stats.pixelBox,
      areaPixels: stats.areaPixels,
      areaRatio: stats.areaRatio,
      edgeCoverage: stats.edgeCoverage,
      quality,
      kind: quality.defective ? "fragment" : "primary",
      subCandidateIds: [],
      collapsed: false,
      ...(ctx.appearanceScores?.has(mask.id) ? { appearanceScore: ctx.appearanceScores.get(mask.id) } : {}),
    });
  }

  if (!items.length) {
    return { candidates: [], needsAttention: true, attentionReason: "NO_VALID_MASK" };
  }

  // Sort by area descending for deterministic comparisons.
  items.sort((a, b) => b.areaPixels - a.areaPixels || a.id.localeCompare(b.id));

  // Step 2: Demote full-frame background masks, full-width wall/tabletop bands, and suspicious multi-object macro masks BEFORE nesting.
  for (const item of items) {
    if (isBackgroundMask(item, width, height, cfg)) {
      item.kind = "background";
    }
  }

  for (const large of items) {
    if (large.kind === "background") continue;
    const spanW = large.pixelBox.width / width;
    const spanH = large.pixelBox.height / height;
    const bboxArea = Math.max(1, large.pixelBox.width * large.pixelBox.height);
    const fillRatio = large.areaPixels / bboxArea;
    if (spanW < cfg.multiObjectGapRatio && spanH < cfg.multiObjectGapRatio && fillRatio >= 0.45) continue;

    const contained = items.filter(
      s =>
        s.id !== large.id &&
        s.kind !== "background" &&
        s.areaPixels < large.areaPixels &&
        s.areaRatio >= cfg.fragmentAbsoluteAreaRatio &&
        intersectionPixels(s, large, width) / s.areaPixels >= 0.85,
    );
    let hasDisjointPair = false;
    for (let i = 0; i < contained.length && !hasDisjointPair; i++) {
      for (let j = i + 1; j < contained.length; j++) {
        if (maskIoU(contained[i]!, contained[j]!, width).iou < 0.05) {
          hasDisjointPair = true;
          break;
        }
      }
    }
    if (hasDisjointPair) {
      large.kind = "background";
    }
  }

  // Step 3: Near-duplicate folding while preserving significant contour protrusions (e.g. mug handle) as variants.
  for (let i = 0; i < items.length; i++) {
    const a = items[i]!;
    if (a.kind !== "primary" || a.collapsed) continue;
    const keptVariants: AnalyzedMask[] = [];
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j]!;
      if (b.kind !== "primary" || b.collapsed) continue;
      const { inter, iou } = maskIoU(a, b, width);
      if (iou < cfg.dedupeIouThreshold) continue;
      const diffA = (a.areaPixels - inter) / a.areaPixels;
      const diffB = (b.areaPixels - inter) / b.areaPixels;
      const expand = bboxExpandRatio(a.pixelBox, b.pixelBox);
      if (Math.max(diffA, diffB) >= cfg.protrusionDiffRatio || expand >= cfg.protrusionBboxExpandRatio) {
        // Deduplicate against already-kept variants of the same primary so duplicate no-handle contours fold cleanly.
        const dupOfVariant = keptVariants.some(v => {
          const vi = maskIoU(v, b, width);
          if (vi.iou < cfg.dedupeIouThreshold) return false;
          const vdA = (v.areaPixels - vi.inter) / v.areaPixels;
          const vdB = (b.areaPixels - vi.inter) / b.areaPixels;
          return Math.max(vdA, vdB) < cfg.protrusionDiffRatio && bboxExpandRatio(v.pixelBox, b.pixelBox) < cfg.protrusionBboxExpandRatio;
        });
        if (dupOfVariant) {
          b.collapsed = true;
        } else {
          b.kind = "variant";
          b.variantOf = a.id;
          keptVariants.push(b);
        }
      } else {
        b.collapsed = true;
      }
    }
  }

  // Step 4: Nest sub-parts (e.g. logo on mug body) under enclosing whole-object candidate,
  // and classify near-whole nested contours (80% < relArea, missing protruding handle) as switchable variants.
  const activePrimaries = items.filter(c => c.kind === "primary" && !c.collapsed);
  for (const small of activePrimaries) {
    let parent: AnalyzedMask | undefined;
    let parentRelArea = 0;
    for (const large of activePrimaries) {
      if (large.id === small.id || large.areaPixels <= small.areaPixels) continue;
      const inter = intersectionPixels(small, large, width);
      const coverage = inter / small.areaPixels;
      const relArea = small.areaPixels / large.areaPixels;
      if (coverage >= cfg.subCoverageThreshold) {
        if (!parent || large.areaPixels < parent.areaPixels) {
          parent = large;
          parentRelArea = relArea;
        }
      }
    }
    if (parent) {
      if (parentRelArea <= cfg.subMaxAreaRatio) {
        small.kind = "sub";
        small.parentCandidateId = parent.id;
        parent.subCandidateIds.push(small.id);
      } else {
        small.kind = "variant";
        small.variantOf = parent.id;
      }
    }
  }

  // Step 5: Demote fragments and make default selection / attention decision.
  for (const item of items) {
    if (item.kind !== "primary" || item.collapsed) continue;
    const tooSmallAbs = item.areaRatio < cfg.fragmentAbsoluteAreaRatio;
    const tooShortRel =
      ctx.primaryHeightRatio !== undefined &&
      item.pixelBox.height / height < ctx.primaryHeightRatio * cfg.fragmentHeightRatioOfPrimary;
    if (tooSmallAbs || tooShortRel) {
      item.kind = "fragment";
    }
  }

  const kept = items.filter(item => !item.collapsed);
  const primaries = kept.filter(item => item.kind === "primary");
  const hasFragments = kept.some(item => item.kind === "fragment");
  const hasDefectiveOnly = primaries.length === 0 && kept.some(item => item.quality.defective);

  const primaryRankScore = (item: AnalyzedMask): number => {
    const colorSim = item.appearanceScore ?? 0;
    let heightMatch = 0.5;
    if (ctx.primaryHeightRatio !== undefined && ctx.primaryHeightRatio > 0) {
      const ratio = (item.pixelBox.height / height) / ctx.primaryHeightRatio;
      heightMatch = Math.max(0, 1 - Math.abs(1 - ratio));
    }
    return colorSim * 0.72 + heightMatch * 0.28;
  };

  if (ctx.appearanceScores && primaries.length > 1) {
    primaries.sort((a, b) => primaryRankScore(b) - primaryRankScore(a) || b.areaPixels - a.areaPixels);
  }

  const kindOrder: Record<TurntableCandidateKind, number> = { primary: 0, variant: 1, sub: 2, fragment: 3, background: 4 };
  const primaryOrder = new Map(primaries.map((p, idx) => [p.id, idx]));
  const orderedKept = [...kept].sort((a, b) => {
    const ka = kindOrder[a.kind];
    const kb = kindOrder[b.kind];
    if (ka !== kb) return ka - kb;
    if (a.kind === "primary" && b.kind === "primary") {
      return (primaryOrder.get(a.id) ?? 999) - (primaryOrder.get(b.id) ?? 999);
    }
    return b.areaPixels - a.areaPixels || a.id.localeCompare(b.id);
  });

  const candidates: FilteredCandidate[] = orderedKept.map(item => ({
    id: item.id,
    pixelBox: item.pixelBox,
    areaPixels: item.areaPixels,
    areaRatio: item.areaRatio,
    kind: item.kind,
    ...(item.parentCandidateId ? { parentCandidateId: item.parentCandidateId } : {}),
    ...(item.variantOf ? { variantOf: item.variantOf } : {}),
    subCandidateIds: item.subCandidateIds,
    edgeCoverage: item.edgeCoverage,
    ...(item.appearanceScore !== undefined ? { appearanceScore: Number(item.appearanceScore.toFixed(3)) } : {}),
  }));

  if (primaries.length === 1) {
    const only = primaries[0]!;
    if (only.appearanceScore !== undefined && only.appearanceScore < 0.25) {
      return {
        candidates,
        selectedCandidateId: only.id,
        needsAttention: true,
        attentionReason: "APPEARANCE_MISMATCH",
      };
    }
    const ec = only.edgeCoverage;
    const heavyEdges = [ec.top, ec.bottom, ec.left, ec.right].filter(v => v >= cfg.truncatedEdgeCoverage).length;
    const heightCompressed =
      ctx.primaryHeightRatio !== undefined && only.pixelBox.height / height < ctx.primaryHeightRatio * 0.55;
    if (heavyEdges >= 2 || (heavyEdges >= 1 && heightCompressed)) {
      return {
        candidates,
        selectedCandidateId: only.id,
        needsAttention: true,
        attentionReason: "TRUNCATED",
      };
    }
    return {
      candidates,
      selectedCandidateId: only.id,
      needsAttention: false,
    };
  }

  if (primaries.length >= 2) {
    // When primary reference appearance is known and top candidate clearly dominates with strong similarity, auto-pick cleanly.
    if (ctx.appearanceScores) {
      const top = primaries[0]!;
      const second = primaries[1]!;
      const topSim = top.appearanceScore ?? 0;
      const secondSim = second.appearanceScore ?? 0;
      const hRatio = ctx.primaryHeightRatio ? (top.pixelBox.height / height) / ctx.primaryHeightRatio : 1;
      if (topSim >= 0.65 && topSim - secondSim >= 0.25 && hRatio >= 0.48 && hRatio <= 1.55) {
        return {
          candidates,
          selectedCandidateId: top.id,
          needsAttention: false,
        };
      }
    }
    return {
      candidates,
      needsAttention: true,
      attentionReason: "MULTIPLE_OBJECTS",
    };
  }

  return {
    candidates,
    needsAttention: true,
    attentionReason: hasDefectiveOnly ? "MASK_DEFECTIVE" : hasFragments ? "ONLY_FRAGMENTS" : "NO_VALID_MASK",
  };
}
