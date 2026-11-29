import { detectShadowGap } from "./turntable-shadow-gap.js";
import { extractReferenceDetail, matchReferenceDetail, type ReferenceDetail } from "./turntable-reference-detail.js";

/** Pixel coordinates refer to the supplied RGB24 raster. Boxes use an exclusive right/bottom edge. */
export interface FrameVisualBox { x: number; y: number; width: number; height: number }
export interface FrameVisualFinding {
  kind: "INTERIOR_HOLES" | "LOWER_DEBRIS" | "SHADOW_GAP" | "START_VIEW_MISMATCH";
  box: FrameVisualBox;
}
interface Component extends FrameVisualBox {
  area: number; cx: number; cy: number; sample: number; perimeter: number; sharpEdges: number;
}
interface BandObservation { box: FrameVisualBox; material: number[]; surround: number[]; strong: boolean; nearWhiteFraction: number }
interface RasterFeatures {
  box: FrameVisualBox | null;
  descriptor: Uint8Array;
  cavities: Component[];
  findings: FrameVisualFinding[];
  bands: BandObservation[];
}

function unionBox(parts: FrameVisualBox[]): FrameVisualBox {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const p of parts) {
    left = Math.min(left, p.x); top = Math.min(top, p.y);
    right = Math.max(right, p.x + p.width); bottom = Math.max(bottom, p.y + p.height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function clampBox(x0: number, y0: number, x1: number, y1: number, w: number, h: number): FrameVisualBox {
  const x = Math.max(0, Math.min(w, Math.floor(x0))), y = Math.max(0, Math.min(h, Math.floor(y0)));
  return { x, y, width: Math.max(0, Math.min(w, Math.ceil(x1)) - x), height: Math.max(0, Math.min(h, Math.ceil(y1)) - y) };
}

// Run-length components avoid flooding the entire white canvas one pixel at a time.
// Four-connectivity keeps neighbouring white pinholes separate across a diagonal coloured boundary.
function components(mask: Uint8Array, depth: Uint8Array, w: number, h: number, roi: FrameVisualBox, diagonals = false): Component[] {
  const right = roi.x + roi.width, bottom = roi.y + roi.height;
  const result: Component[] = [];
  const parent: number[] = [];
  function root(id: number): number {
    while (parent[id] !== id) {
      parent[id] = parent[parent[id]!]!;
      id = parent[id]!;
    }
    return id;
  }
  interface Run { x: number; end: number; y: number; id: number }
  const runs: Run[] = [];
  let previous: Run[] = [];
  for (let y = roi.y; y < bottom; y++) {
    const row: Run[] = [];
    let prev = 0;
    for (let x = roi.x; x < right;) {
      if (!mask[y * w + x]) { x++; continue; }
      const left = x++;
      while (x < right && mask[y * w + x]) x++;
      const adjacent = diagonals ? 1 : 0;
      while (prev < previous.length && previous[prev]!.end <= left - adjacent) prev++;
      let id = -1;
      for (let j = prev; j < previous.length && previous[j]!.x < x + adjacent; j++) {
        const other = root(previous[j]!.id);
        if (id < 0) id = other;
        else parent[other] = id;
      }
      if (id < 0) { id = parent.length; parent.push(id); }
      const run = { x: left, end: x, y, id };
      row.push(run); runs.push(run);
    }
    previous = row;
  }
  const byId = new Map<number, Component>();
  for (const run of runs) {
    const id = root(run.id), { x, end, y } = run;
    let c = byId.get(id);
    if (!c) {
      c = { x, y, width: end - x, height: 1, area: 0, cx: 0, cy: 0, sample: y * w + x, perimeter: 0, sharpEdges: 0 };
      byId.set(id, c); result.push(c);
    }
    const priorEnd = c.x + c.width;
    c.x = Math.min(c.x, x); c.width = Math.max(priorEnd, end) - c.x; c.height = y + 1 - c.y;
    c.area += end - x; c.cx += (x + end - 1) * (end - x) / 2; c.cy += y * (end - x);
    for (let col = x; col < end; col++) {
      const i = y * w + col, level = depth[i]!;
      for (const offset of [-1, 1, -w, w]) {
        if ((offset === -1 && col === 0) || (offset === 1 && col === w - 1)) continue;
        const j = i + offset;
        if (j < 0 || j >= w * h || mask[j]) continue;
        c.perimeter++;
        if (Math.abs(level - depth[j]!) >= 15) c.sharpEdges++;
      }
    }
  }
  for (const c of result) { c.cx /= c.area; c.cy /= c.area; }
  return result;
}

function digest(rgb: Uint8Array, w: number, h: number): Uint8Array {
  const cols = Math.min(72, w), rows = Math.min(128, h), out = new Uint8Array(cols * rows * 3);
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    const i = 3 * (Math.floor((y + 0.5) * h / rows) * w + Math.floor((x + 0.5) * w / cols));
    const j = 3 * (y * cols + x);
    out[j] = rgb[i]!; out[j + 1] = rgb[i + 1]!; out[j + 2] = rgb[i + 2]!;
  }
  return out;
}

function distance(a: Uint8Array, b: Uint8Array): number {
  let total = 0, count = 0;
  for (let i = 0; i < a.length; i += 3) {
    if (Math.min(a[i]!, a[i + 1]!, a[i + 2]!, b[i]!, b[i + 1]!, b[i + 2]!) > 236) continue;
    total += Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!);
    count++;
  }
  return count ? total / (3 * count) : 0;
}

function overlapping(a: FrameVisualBox, b: FrameVisualBox): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

// A narrow broken band can open directly into the white background, so enclosed-hole
// counting misses it. A band has similar coloured material on both sides of a bright trough
// in saturation. Require several locally parallel fragments; a single specular streak is common.
function brightBands(rgb: Uint8Array, w: number, h: number, box: FrameVisualBox, depth: Uint8Array): BandObservation[] {
  const results: BandObservation[] = [];
  const radius = Math.max(2, Math.min(7, Math.round(Math.min(box.width, box.height) * 0.022)));
  const strip = new Uint8Array(w * h);
  for (const [nx, ny] of [[0, 1], [1, 0]] as const) {
    strip.fill(0);
    for (let y = Math.max(radius + 1, box.y); y < Math.min(h - radius - 1, box.y + box.height); y++) {
      for (let x = Math.max(radius + 1, box.x); x < Math.min(w - radius - 1, box.x + box.width); x++) {
        const i = y * w + x, p = i * 3;
        const floor = 255 - depth[i]!;
        if (floor < 83) continue;
        for (let span = Math.max(2, radius - 2); span <= radius + 1; span++) {
          const shift = span * 3 * (nx + ny * w), a = p - shift, b = p + shift;
          const loA = Math.min(rgb[a]!, rgb[a + 1]!, rgb[a + 2]!), loB = Math.min(rgb[b]!, rgb[b + 1]!, rgb[b + 2]!);
          const darkSide = Math.max(loA, loB);
          const meanSide = Math.max(rgb[a]! + rgb[a + 1]! + rgb[a + 2]!, rgb[b]! + rgb[b + 1]! + rgb[b + 2]!) / 3;
          if (darkSide > 69 || meanSide > 102 || floor - darkSide < 46) continue;
          const satA = Math.max(rgb[a]!, rgb[a + 1]!, rgb[a + 2]!) - loA;
          const satB = Math.max(rgb[b]!, rgb[b + 1]!, rgb[b + 2]!) - loB;
          if (Math.min(satA, satB) < 23) continue;
          if (Math.max(Math.abs(rgb[a]! - rgb[b]!), Math.abs(rgb[a + 1]! - rgb[b + 1]!), Math.abs(rgb[a + 2]! - rgb[b + 2]!)) > 75) continue;
          strip[i] = span;
          break;
        }
      }
    }
    const measured = strip.slice();
    const along = ny ? 1 : w;
    const span = Math.max(2, radius);
    for (let y = box.y; y < box.y + box.height - nx * span; y++) for (let x = box.x; x < box.x + box.width - ny * span; x++) {
      const i = y * w + x;
      if (!strip[i] || strip[i + along]) continue;
      for (let j = 2; j <= span; j++) {
        if (!strip[i + along * j]) continue;
        for (let k = 1; k < j; k++) strip[i + along * k] = 1;
        break;
      }
    }
    const fragments = components(strip, depth, w, h, box, true).filter(c => {
      const length = ny ? c.width : c.height, thickness = ny ? c.height : c.width;
      return length >= 2 && length >= thickness * 1.4 && thickness <= radius * 2;
    });
    for (const line of fragments) {
      const near = fragments.filter(other => Math.abs(line.cx - other.cx) < box.width * 0.16 &&
        Math.abs(line.cy - other.cy) < box.height * 0.14);
      const across = (c: Component) => ny ? c.cy : c.cx;
      const along = (c: Component) => ny ? c.cx : c.cy;
      const parallel = near.some(other => other !== line && Math.abs(across(other) - across(line)) >= Math.max(2, radius * 0.7) &&
        Math.abs(along(other) - along(line)) < ((ny ? line.width + other.width : line.height + other.height) / 2 + radius * 2));
      if (!parallel) continue;
      const region = unionBox(near);
      if (results.some(b => overlapping(b.box, region))) continue;
      const long = near.filter(c => (ny ? c.width : c.height) >= Math.max(9, Math.min(box.width, box.height) * 0.22) &&
        (ny ? c.width / c.height : c.height / c.width) >= 7 && c.area >= c.width * c.height * 0.80);
      const longParallel = long.length >= 3;
      if (!longParallel && Math.max(region.width, region.height) > Math.min(box.width, box.height) * 0.46) continue;
      const material = [0, 0, 0], surround = [0, 0, 0];
      let samples = 0, nearWhite = 0;
      for (let y = region.y; y < region.y + region.height; y++) for (let x = region.x; x < region.x + region.width; x++) {
        const i = y * w + x, d = measured[i]!;
        if (!d) continue;
        if (depth[i]! < 70) nearWhite++;
        const shift = d * 3 * (nx + ny * w);
        for (let k = 0; k < 3; k++) material[k] = material[k]! + (rgb[3*i-shift+k]! + rgb[3*i+shift+k]!) * 0.5;
        samples++;
      }
      if (!samples) continue;
      for (let k = 0; k < 3; k++) material[k] = material[k]! / samples;
      const m = (material[0]! + material[1]! + material[2]!) / 3;
      const hue = material.map(v => v - m), norm = Math.hypot(...hue);
      let otherPigment = 0, inspected = 0;
      const pad = Math.max(radius * 2, Math.min(box.width, box.height) * 0.07);
      const context = clampBox(region.x - pad, region.y - pad, region.x + region.width + pad, region.y + region.height + pad, w, h);
      for (let y = context.y; y < context.y + context.height; y += 2) for (let x = context.x; x < context.x + context.width; x += 2) {
        const p = 3 * (y * w + x), r = rgb[p]!, g = rgb[p+1]!, b = rgb[p+2]!, mean = (r + g + b) / 3;
        inspected++;
        if (Math.max(r,g,b) - Math.min(r,g,b) < 55 || mean < m + 22) continue;
        const proj = (r-mean)*hue[0]! + (g-mean)*hue[1]! + (b-mean)*hue[2]!;
        if (proj > 0.92 * norm * Math.hypot(r-mean, g-mean, b-mean)) continue;
        surround[0] = surround[0]! + r; surround[1] = surround[1]! + g; surround[2] = surround[2]! + b; otherPigment++;
      }
      if (!longParallel && otherPigment < inspected * 0.23) continue;
      for (let k = 0; k < 3; k++) surround[k] = surround[k]! / Math.max(1, otherPigment);
      const substantial = near.filter(c => (ny ? c.width : c.height) >= Math.max(4, radius));
      const nearWhiteFraction = nearWhite / samples;
      const strong = (longParallel && Math.max(...material) - Math.min(...material) >= 42) ||
        (substantial.length >= 3 && samples >= 18 && nearWhiteFraction >= 0.40);
      results.push({ box: region, material, surround, strong, nearWhiteFraction });
    }
  }
  return results;
}

function stableSurround(rgb: Uint8Array, baseline: Uint8Array, c: Component, w: number, h: number): boolean {
  let samples = 0, close = 0;
  const pad = Math.max(2, Math.round(Math.sqrt(c.area) * 0.4));
  const region = clampBox(c.x - pad, c.y - pad, c.x + c.width + pad, c.y + c.height + pad, w, h);
  for (let y = region.y; y < region.y + region.height; y++) for (let x = region.x; x < region.x + region.width; x++) {
    if (y >= c.y && y < c.y + c.height && x >= c.x && x < c.x + c.width) continue;
    const p = (y * w + x) * 3;
    samples++;
    if (Math.max(Math.abs(rgb[p]! - baseline[p]!), Math.abs(rgb[p + 1]! - baseline[p + 1]!), Math.abs(rgb[p + 2]! - baseline[p + 2]!)) <= 20) close++;
  }
  return samples > 0 && close >= samples * 0.83;
}

// At an oblique angle only a few fragments of a seam remain bright. Recover the
// footprint of the interrupted material from matching pixels in that neighbourhood.
function interruptedMaterialBox(rgb: Uint8Array, w: number, h: number, band: BandObservation, subject: FrameVisualBox): FrameVisualBox {
  const pad = Math.max(3, Math.round(Math.min(subject.width, subject.height) * 0.075));
  const { x, y, width, height } = band.box;
  const roi = clampBox(x - pad, y - pad, x + width + pad, y + height + pad, w, h);
  const patches = new Uint8Array(roi.width * roi.height);
  for (let row = 0; row < roi.height; row++) for (let col = 0; col < roi.width; col++) {
    const p = ((roi.y + row) * w + roi.x + col) * 3;
    if (band.material.every((v, k) => Math.abs(v - rgb[p+k]!) < 56)) patches[row * roi.width + col] = 1;
  }
  const parts = components(patches, patches, roi.width, roi.height, { x: 0, y: 0, width: roi.width, height: roi.height }, true);
  const around = clampBox(x - 3, y - 3, x + width + 3, y + height + 3, w, h);
  const boxes = parts.filter(p => p.area >= 3).map(p => ({ x: roi.x + p.x, y: roi.y + p.y, width: p.width, height: p.height }))
    .filter(p => overlapping(p, around));
  return unionBox([band.box, ...boxes]);
}

function rasterFeatures(rgb: Uint8Array, w: number, h: number): RasterFeatures {
  if (rgb.length !== w * h * 3) throw new RangeError("RGB24 frame dimensions do not match the supplied buffer");
  const n = w * h, depth = new Uint8Array(n), white = new Uint8Array(n), ink = new Uint8Array(n);
  const stride = w + 1, integral = new Uint32Array(stride * (h + 1));
  let area = 0, x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      const i = y * w + x, j = 3 * i;
      const d = 255 - Math.min(rgb[j]!, rgb[j + 1]!, rgb[j + 2]!);
      depth[i] = d;
      white[i] = Number(d <= 15);
      ink[i] = Number(d >= 45);
      if (d >= 64) { row++; area++; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = y; }
      integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1]! + row;
    }
  }
  const out: RasterFeatures = { box: null, descriptor: digest(rgb, w, h), cavities: [], findings: [], bands: [] };
  if (area < Math.max(16, n * 0.0004)) return out;
  const radius = Math.max(1, Math.round(Math.sqrt(area) * 0.019));
  const core = new Uint8Array(n);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const left = Math.max(0, x - radius), top = Math.max(0, y - radius);
    const right = Math.min(w, x + radius + 1), bottom = Math.min(h, y + radius + 1);
    const count = integral[bottom * stride + right]! - integral[bottom * stride + left]! - integral[top * stride + right]! + integral[top * stride + left]!;
    if (count >= 0.88 * (right - left) * (bottom - top)) core[y * w + x] = 1;
  }
  const subject = components(core, depth, w, h, clampBox(x0, y0, x1 + 1, y1 + 1, w, h)).sort((a, b) => b.area - a.area)[0];
  if (!subject) return out;
  const box = clampBox(subject.x - radius, subject.y - radius, subject.x + subject.width + radius, subject.y + subject.height + radius, w, h);
  out.box = box;
  const holeRoi = clampBox(box.x - 2 * radius, box.y - 2 * radius, box.x + box.width + 2 * radius, box.y + box.height + 2 * radius, w, h);
  const cavities = components(white, depth, w, h, holeRoi).filter(c =>
    c.x > holeRoi.x && c.y > holeRoi.y && c.x + c.width < holeRoi.x + holeRoi.width && c.y + c.height < holeRoi.y + holeRoi.height &&
    c.area <= Math.max(8, subject.area * 0.018) && c.sharpEdges >= Math.max(2, c.perimeter * 0.10));
  out.cavities = cavities;
  // Multiple small, hard-edged white islands inside one local patch are characteristic of a damaged matte.
  const fine = cavities.filter(c => c.area <= Math.max(5, subject.area * 0.0022));
  const reach = Math.max(6, Math.sqrt(subject.area) * 0.20);
  const groups: FrameVisualBox[] = [];
  for (const a of fine) {
    const near = fine.filter(b => Math.abs(a.cx - b.cx) <= reach && Math.abs(a.cy - b.cy) <= reach);
    if (near.length < 6) continue;
    const region = unionBox(near);
    const area = near.reduce((sum, c) => sum + c.area, 0);
    if (Math.max(region.width, region.height) > 8 * Math.min(region.width, region.height) ||
      area < Math.max(15, subject.area * 0.00035) || near.some(c => c.area > area * 0.62)) continue;
    const merged = groups.findIndex(b => overlapping(b, region));
    if (merged < 0) groups.push(region); else groups[merged] = unionBox([groups[merged]!, region]);
  }
  for (const region of groups) out.findings.push({ kind: "INTERIOR_HOLES", box: region });
  out.bands = brightBands(rgb, w, h, box, depth);
  for (const band of out.bands) {
    if (band.strong && !groups.some(b => overlapping(b, band.box))) out.findings.push({ kind: "INTERIOR_HOLES", box: band.box });
  }

  // Look beneath a dense, coloured/dark object core. Smooth contact shadows lack a field of
  // separate sharp specks; long simple leg strokes are not a field of fragmented reflection.
  const floor = box.y + box.height;
  const lower = clampBox(box.x - box.width * 0.32, floor + radius, box.x + box.width * 1.32, floor + box.height * 0.40, w, h);
  const bits = components(ink, depth, w, h, lower).filter(c =>
    c.area >= Math.max(2, subject.area * 0.00007) && c.area <= subject.area * 0.065 &&
    c.width <= box.width * 0.60 && c.height <= box.height * 0.25 && c.sharpEdges >= Math.max(3, c.perimeter * 0.19));
  for (const c of bits) {
    const neighbors = bits.filter(b => Math.abs(b.cx - c.cx) <= box.width * 0.38 && Math.abs(b.cy - c.cy) <= box.height * 0.15);
    const jagged = c.area >= subject.area * 0.0015 && c.perimeter / Math.sqrt(c.area) > 8.5;
    if (neighbors.length < 3 && !jagged) continue;
    const region = unionBox(neighbors);
    const prior = out.findings.find(f => f.kind === "LOWER_DEBRIS" && overlapping(f.box, region));
    if (prior) prior.box = unionBox([prior.box, region]); else out.findings.push({ kind: "LOWER_DEBRIS", box: region });
  }
  for (const region of detectShadowGap(rgb, w, h, box)) out.findings.push({ kind: "SHADOW_GAP", box: region });
  return out;
}

export class TurntableFrameQualityAnalyzer {
  readonly referenceFindings: Record<string, FrameVisualFinding[]> = Object.create(null);
  private readonly references: { slotId: string; rgb: Uint8Array; features: RasterFeatures }[];
  private readonly referenceDetails: ReferenceDetail[];
  private readonly damagedBands: BandObservation[];
  private previous?: { rgb: Uint8Array; features: RasterFeatures; suspect: Component[] };
  private nextIndex = 0;

  constructor(references: { slotId: string; rgb: Uint8Array }[], readonly width: number, readonly height: number) {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 4 || height < 4) throw new RangeError("Invalid frame dimensions");
    this.references = references.map(({ slotId, rgb }) => {
      const features = rasterFeatures(rgb, width, height);
      this.referenceFindings[slotId] = features.findings;
      return { slotId, rgb: Uint8Array.from(rgb), features };
    });
    this.referenceDetails = this.references.flatMap(ref => extractReferenceDetail(ref.rgb, width, height,
      ref.features.findings.filter(f => f.kind === "INTERIOR_HOLES").map(f => f.box)));
    // Near-white cavities in the reference corroborate a torn band. An intact printed
    // detail or a natural specular edge can also produce short parallel light strokes.
    this.damagedBands = this.references.flatMap(({ features }) => features.bands.filter(band => {
      if (band.nearWhiteFraction < 0.40) return false;
      const box = band.box;
      const local = clampBox(box.x - 2, box.y - 2, box.x + box.width + 2, box.y + box.height + 2, width, height);
      return features.cavities.filter(c => overlapping(c, local)).length >= 4;
    }));
  }

  inspect(rgb: Uint8Array): { frameIndex: number; findings: FrameVisualFinding[]; closestReference: string | null } {
    const features = rasterFeatures(rgb, this.width, this.height);
    const frameIndex = this.nextIndex++, findings = [...features.findings];
    for (const band of features.bands) {
      if (band.strong || findings.some(f => f.kind === "INTERIOR_HOLES" && overlapping(f.box, band.box))) continue;
      const supported = this.damagedBands.some(anchor =>
        anchor.material.every((v, i) => Math.abs(v - band.material[i]!) < 43) &&
        anchor.surround.every((v, i) => Math.abs(v - band.surround[i]!) < 50));
      if (supported && features.box) findings.push({ kind: "INTERIOR_HOLES", box: interruptedMaterialBox(rgb, this.width, this.height, band, features.box) });
    }
    for (const box of matchReferenceDetail(rgb, this.width, this.height, this.referenceDetails)) {
      const existing = findings.find(f => f.kind === "INTERIOR_HOLES" && overlapping(f.box, box));
      if (existing) existing.box = unionBox([existing.box, box]);
      else findings.push({ kind: "INTERIOR_HOLES", box });
    }
    const ranked = this.references.map(r => ({ ...r, score: distance(features.descriptor, r.features.descriptor) })).sort((a, b) => a.score - b.score);
    const nearest = ranked[0], front = ranked.find(r => r.slotId === "front") ?? ranked.find(r => r.slotId === this.references[0]?.slotId);
    if (frameIndex === 0 && nearest && front && nearest !== front && nearest.score < 44 &&
        front.score - nearest.score > Math.max(9, front.score * 0.27) && features.box) {
      findings.push({ kind: "START_VIEW_MISMATCH", box: features.box });
    }
    const suspect: Component[] = [];
    const prior = this.previous && distance(features.descriptor, this.previous.features.descriptor) < 12
      ? this.previous : nearest && nearest.score < 12 ? { rgb: nearest.rgb, features: nearest.features, suspect: [] } : undefined;
    if (prior && features.box) {
      for (const c of features.cavities) {
        if (c.area < Math.max(4, features.box.width * features.box.height * 0.0004)) continue;
        const matches = (b: Component) => Math.hypot(b.cx - c.cx, b.cy - c.cy) <= Math.max(3, Math.sqrt(c.area) * 0.9) &&
          b.area > c.area * 0.45 && b.area < c.area * 2.2;
        // Genuine apertures/highlights carried by an otherwise near-identical reference are expected.
        if (nearest && nearest.score < 9 && nearest.features.cavities.some(matches)) continue;
        const wasDark = Math.min(prior.rgb[c.sample * 3]!, prior.rgb[c.sample * 3 + 1]!, prior.rgb[c.sample * 3 + 2]!) < 148;
        if (!prior.suspect.some(matches) && (!wasDark || c.sharpEdges < c.perimeter * 0.40 || prior.features.cavities.some(matches) ||
          !stableSurround(rgb, prior.rgb, c, this.width, this.height))) continue;
        suspect.push(c);
        if (!findings.some(f => f.kind === "INTERIOR_HOLES" && overlapping(f.box, c))) findings.push({ kind: "INTERIOR_HOLES", box: { x: c.x, y: c.y, width: c.width, height: c.height } });
      }
    }
    // The caller may reuse its decode buffer for the next frame.
    this.previous = { rgb: Uint8Array.from(rgb), features, suspect };
    return { frameIndex, findings, closestReference: nearest?.slotId ?? null };
  }
}
