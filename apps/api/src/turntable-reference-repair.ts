import { createHash } from "node:crypto";
import type { Store } from "./store.js";
import type { TurntableDraftRecord, TurntableViewRecord } from "./turntable-drafts.js";
import { analyzeBinaryMask, inspectMaskQuality } from "./turntable-filter.js";
import { readDownsampledRgb, readMaskGrayBuffer } from "./turntable-compose.js";
import { integral, labelCores, mean, propagate } from "./turntable-mask-grid.js";
import { cutPhotoContour } from "./turntable-contour-cut.js";

interface Rgb { rgb: Uint8Array; width: number; height: number }
interface Reference { photo: Rgb; mask: Uint8Array; width: number; height: number }

// Estimate foreground and background colour distributions independently. Neighbouring colours
// contribute to each bin to accommodate different lighting between photographs.
function palette(counts: Float32Array, levels = 16): Float32Array {
  let p = counts;
  for (let stride = 1; stride < counts.length; stride *= levels) {
    const next = new Float32Array(counts.length);
    for (let i = 0; i < next.length; i++) {
      const c = Math.floor(i / stride) % levels;
      next[i] = (p[i]! * 2 + (c ? p[i - stride]! : 0) + (c + 1 < levels ? p[i + stride]! : 0)) / 4;
    }
    p = next;
  }
  return p;
}

function colorBin(rgb: Uint8Array, i: number): number {
  return ((rgb[i * 3]! >> 4) << 8) + ((rgb[i * 3 + 1]! >> 4) << 4) + (rgb[i * 3 + 2]! >> 4);
}

function chromaticityBin(rgb: Uint8Array, i: number): number {
  const red = rgb[3 * i]!, green = rgb[3 * i + 1]!;
  const total = Math.max(1, red + green + rgb[3 * i + 2]!);
  return Math.min(47, Math.floor(48 * red / total)) + 48 * Math.min(47, Math.floor(48 * green / total));
}

function localCoverage(mask: Uint8Array, w: number, h: number, radius: number, threshold: number): Uint8Array {
  const sums = integral(Float32Array.from(mask), w, h);
  return Uint8Array.from(mask, (_, i) => Number(mean(sums, w, h, i % w, Math.floor(i / w), radius) >= threshold));
}

function fillEnclosed(mask: Uint8Array, w: number): Uint8Array {
  // Pad the field before labelling so the exterior is a single component, even at image corners.
  const h = mask.length / w, stride = w + 2;
  const inverse = new Uint8Array(stride * (h + 2)).fill(1);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) inverse[(y + 1) * stride + x + 1] = 1 - mask[y * w + x]!;
  }
  const { labels } = labelCores(inverse, stride);
  return Uint8Array.from(mask, (_, i) => Number(labels[(Math.floor(i / w) + 1) * stride + i % w + 1] !== labels[0]));
}

// Refine the approximate outline against nearby interior/exterior colours in this pose.
// Only the narrow band between trusted seeds can change, including at toes and nose tips.
function snapBoundary(mask: Uint8Array, photo: Rgb, r: number): Uint8Array {
  const { width: w, height: h, rgb } = photo;
  const inside = localCoverage(mask, w, h, r, 1);
  const near = localCoverage(mask, w, h, r + 2, 0.00001);
  const radius = 3 * r + 1;
  const result = new Uint8Array(mask);
  for (let i = 0; i < mask.length; i++) {
    if (inside[i] || !near[i]) continue;
    const x = i % w, y = Math.floor(i / w);
    const scores = [[Infinity, Infinity, Infinity], [Infinity, Infinity, Infinity]];
    for (let yy = Math.max(0, y - radius); yy <= Math.min(h - 1, y + radius); yy++) {
      for (let xx = Math.max(0, x - radius); xx <= Math.min(w - 1, x + radius); xx++) {
        const p = yy * w + xx;
        if (!inside[p] && near[p]) continue;
        const nearest = scores[inside[p]!]!;
        let cost = 2 * ((xx - x) ** 2 + (yy - y) ** 2);
        for (let ch = 0; ch < 3; ch++) cost += (rgb[3 * p + ch]! - rgb[3 * i + ch]!) ** 2;
        if (cost >= nearest[2]!) continue;
        nearest[2] = cost;
        if (nearest[2]! < nearest[1]!) [nearest[2], nearest[1]] = [nearest[1]!, nearest[2]!];
        if (nearest[1]! < nearest[0]!) [nearest[1], nearest[0]] = [nearest[0]!, nearest[1]!];
      }
    }
    const bg = scores[0]!.reduce((a, b) => a + b, 0), fg = scores[1]!.reduce((a, b) => a + b, 0);
    if (fg * 1.5 + 150 < bg) result[i] = 1;
    if (bg * 1.5 + 150 < fg) result[i] = 0;
  }
  const { main, labels } = labelCores(result, w);
  return Uint8Array.from(labels, id => Number(id === main && main !== 0));
}

function odds(fg: Float32Array, bg: Float32Array): Float32Array {
  const totalF = fg.reduce((a, b) => a + b, 0), totalB = bg.reduce((a, b) => a + b, 0);
  return Float32Array.from(fg, (value, i) => ((value + 0.05) / totalF) / ((bg[i]! + 0.1) / totalB));
}

// Strong colour matches supply seeds only. Compete across edges in the target photo to find
// the extent of the object and recover newly visible features such as an eye or a dark seam.
export function restoreSolidSubjectFromViews(
  mask: Uint8Array, width: number, height: number, photo: Rgb, references: Reference[],
  allowDisjoint: boolean,
): Uint8Array | null {
  const { width: w, height: h, rgb } = photo;
  if (references.length < 2 || w < 32 || h < 32 || Math.max(w, h) > 512 ||
      rgb.length !== w * h * 3 || mask.length !== width * height) return null;
  const foreground = new Float32Array(4096), background = new Float32Array(4096);
  const fgChroma = new Float32Array(48 * 48), bgChroma = new Float32Array(48 * 48);
  let minArea = 1, maxArea = 0;
  for (const ref of references) {
    let count = 0;
    for (let y = 0; y < ref.photo.height; y++) {
      const row = Math.floor((y + 0.5) * ref.height / ref.photo.height) * ref.width;
      for (let x = 0; x < ref.photo.width; x++) {
        const on = ref.mask[row + Math.floor((x + 0.5) * ref.width / ref.photo.width)]! >= 128;
        const hist = on ? foreground : background;
        const index = y * ref.photo.width + x;
        const bin = colorBin(ref.photo.rgb, index);
        hist[bin] = hist[bin]! + 1;
        const chroma = on ? fgChroma : bgChroma;
        const key = chromaticityBin(ref.photo.rgb, index);
        chroma[key] = chroma[key]! + 1;
        if (on) count++;
      }
    }
    const fraction = count / (ref.photo.width * ref.photo.height);
    minArea = Math.min(minArea, fraction);
    maxArea = Math.max(maxArea, fraction);
  }
  const fg = palette(foreground), ratio = odds(fg, palette(background));
  const chromaOdds = odds(palette(fgChroma, 48), palette(bgChroma, 48));
  const minSamples = fg.reduce((a, b) => a + b, 0) * 0.00015;
  const distinctive = (bin: number) => ratio[bin]! >= 3 && fg[bin]! >= minSamples;
  let reliableFg = 0, totalFg = 0, selectedBg = 0, totalBg = 0;
  for (let bin = 0; bin < 4096; bin++) {
    totalFg += foreground[bin]!;
    totalBg += background[bin]!;
    if (distinctive(bin)) { reliableFg += foreground[bin]!; selectedBg += background[bin]!; }
  }
  if (reliableFg < totalFg * 0.65 || selectedBg > totalBg * 0.12) return null;
  const bins = Uint16Array.from({ length: w * h }, (_, i) => colorBin(rgb, i));
  const strong = Uint8Array.from(bins, bin => Number(distinctive(bin)));
  const r = Math.max(1, Math.round(Math.min(w, h) * 0.01));
  const opened = localCoverage(localCoverage(strong, w, h, r, 1), w, h, r, 0.00001);
  const closeRadius = Math.max(2, Math.round(r * 1.75));
  const closed = localCoverage(localCoverage(opened, w, h, closeRadius, 0.00001), w, h, closeRadius, 1);
  const { labels, main, area } = labelCores(closed, w);
  if (!main || area < minArea * w * h * 0.4 || area > maxArea * w * h * 2.4) return null;
  const sizes = new Map<number, number>();
  let overlap = 0, original = 0;
  const originalInGrid = new Uint8Array(w * h);
  for (let i = 0; i < labels.length; i++) {
    const id = labels[i]!;
    if (id && id !== main) sizes.set(id, (sizes.get(id) ?? 0) + 1);
    const y = Math.floor((Math.floor(i / w) + 0.5) * height / h);
    const x = Math.floor((i % w + 0.5) * width / w);
    if (mask[y * width + x]! >= 128) {
      originalInGrid[i] = 1;
      original++;
      if (id === main) overlap++;
    }
  }
  for (const size of sizes.values()) if (size > area * 0.35) return null;
  if (!original || (!allowDisjoint && overlap < Math.min(area, original) * 0.45)) return null;
  let result = fillEnclosed(Uint8Array.from(labels, id => Number(id === main)), w);
  const dx = new Float32Array(w * h), dy = new Float32Array(w * h);
  function edge(a: number, b: number): number {
    let delta = 0;
    for (let ch = 0; ch < 3; ch++) delta += Math.abs(rgb[a * 3 + ch]! - rgb[b * 3 + ch]!);
    return 1 + delta * delta / 14;
  }
  for (let i = 0; i < bins.length; i++) {
    if (i % w) dx[i] = edge(i, i - 1);
    if (i >= w) dy[i] = edge(i, i - w);
  }
  // On the second pass the target's own exterior supplies background samples around the contour.
  for (let pass = 0; pass < 2; pass++) {
    const core = localCoverage(result, w, h, Math.max(1, r - 1), 1);
    const near = localCoverage(core, w, h, r * 7, 0.00001);
    const inside = new Float32Array(4096), outside = new Float32Array(4096);
    for (let i = 0; i < bins.length; i++) {
      const bin = bins[i]!;
      if (core[i]) inside[bin] = inside[bin]! + 1;
      if (!near[i]) outside[bin] = outside[bin]! + 1;
    }
    const localOdds = odds(palette(inside), palette(outside));
    const fgDistance = Float32Array.from(core, on => on ? 0 : 1e8);
    const bgDistance = Float32Array.from(near, (on, i) =>
      !on || (pass === 1 && !core[i] && localOdds[bins[i]!]! < 0.25 && ratio[bins[i]!]! < 3) ? 0 : 1e8);
    propagate(fgDistance, dx, dy, w, h);
    propagate(bgDistance, dx, dy, w, h);
    result = fillEnclosed(Uint8Array.from(fgDistance, (d, i) => Number(d < bgDistance[i]!)), w);
  }
  // Lightness can change between poses. Use colour proportions to trim the external table and
  // shelf without cutting through enclosed details. Keep thin features supported by the SAM mask.
  const chroma = Float32Array.from(bins, (_, i) => chromaOdds[chromaticityBin(rgb, i)]!);
  const supported = fillEnclosed(Uint8Array.from(result, (on, i) =>
    Number(on && chroma[i]! >= 0.35 && (chroma[i]! >= 2 || ratio[bins[i]!]! >= 0.7))), w);
  const trimRadius = r + 1;
  const compact = localCoverage(localCoverage(supported, w, h, trimRadius, 1), w, h, trimRadius, 0.00001);
  const joined = localCoverage(localCoverage(compact, w, h, closeRadius, 0.00001), w, h, closeRadius, 1);
  const silhouette = Uint8Array.from(result, (on, i) =>
    Number(on && (joined[i] || (supported[i] && originalInGrid[i] && chroma[i]! >= 1))));
  let maskGrid = snapBoundary(localCoverage(silhouette, w, h, Math.max(1, Math.floor(r / 2)), 0.5), photo, r);
  // With no useful overlap in the original mask, a shaded limb can be absent from the RGB
  // silhouette. Recover connected foreground hues within a limited band of the current outline.
  if (allowDisjoint && overlap < Math.min(area, original) * 0.15) {
    const near = localCoverage(maskGrid, w, h, r * 10, 0.00001);
    const core = localCoverage(maskGrid, w, h, r * 3, 1);
    const fgLocal = new Float32Array(4096), bgLocal = new Float32Array(4096);
    for (let i = 0; i < bins.length; i++) {
      const k = bins[i]!;
      if (core[i]) fgLocal[k] = fgLocal[k]! + 1;
      if (!near[i]) bgLocal[k] = bgLocal[k]! + 1;
    }
    const localRatio = odds(palette(fgLocal), palette(bgLocal));
    const logVote = (odds: number) => Math.max(-4, Math.min(4, Math.log(odds)));
    const votes = Float32Array.from(maskGrid, (on, i) => (on ? 0.7 : -1.5) +
      logVote(chroma[i]!) * 0.8 + logVote(localRatio[bins[i]!]!) * 0.7 + logVote(ratio[bins[i]!]!) * 0.2);
    let outline = cutPhotoContour(rgb, w, core, near, votes);
    // A smooth strip that continues beyond the search band has no observed exterior edge.
    // Revoke just that expansion. Keep independently supported growth on the other limbs.
    const growth = labelCores(Uint8Array.from(outline, (on, i) => Number(on && !maskGrid[i])), w);
    const escaping = new Set<number>();
    for (let i = 0; i < near.length; i++) {
      const id = growth.labels[i]!;
      if (!id) continue;
      const x = i % w;
      for (const j of [i - w, i + w, x ? i - 1 : -1, x < w - 1 ? i + 1 : -1]) {
        if (j < 0 || j >= near.length || near[j]) continue;
        if (edge(i, j) < 35) escaping.add(id);
      }
    }
    if (escaping.size) {
      const escaped = Uint8Array.from(growth.labels, id => Number(escaping.has(id)));
      const fgDistance = Float32Array.from(core, on => on ? 0 : 1e8);
      const bgDistance = Float32Array.from(escaped, on => on ? 0 : 1e8);
      propagate(fgDistance, dx, dy, w, h);
      propagate(bgDistance, dx, dy, w, h);
      const neighborhood = localCoverage(escaped, w, h, r * 5, 0.00001);
      for (let i = 0; i < near.length; i++) {
        if (!neighborhood[i]) {
          near[i] = core[i] = outline[i]!;
        } else if (escaped[i]) {
          near[i] = 0;
        } else {
          votes[i] = 2 * logVote((bgDistance[i]! + 2) / (fgDistance[i]! + 2)) + Math.max(-1, Math.min(1, votes[i]!));
        }
      }
      outline = cutPhotoContour(rgb, w, core, near, votes);
      const interior = localCoverage(outline, w, h, Math.max(1, Math.floor(r / 2)), 1);
      for (let i = 0; i < outline.length; i++) {
        if (neighborhood[i] && !interior[i] && chroma[i]! < 1 &&
            bgDistance[i]! * 1.3 + 1 < fgDistance[i]!) outline[i] = 0;
      }
    }
    const component = labelCores(outline, w);
    maskGrid = fillEnclosed(Uint8Array.from(component.labels, id => Number(id === component.main)), w);
  }
  // Bilinear alpha at the output boundary prevents a staircase when returning to source resolution.
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    const sy = Math.max(0, (y + 0.5) * h / height - 0.5), y0 = Math.min(h - 1, Math.floor(sy));
    const row = y0 * w, next = Math.min(h - 1, y0 + 1) * w, fy = sy - y0;
    for (let x = 0; x < width; x++) {
      const sx = Math.max(0, (x + 0.5) * w / width - 0.5), x0 = Math.min(w - 1, Math.floor(sx));
      const x1 = Math.min(w - 1, x0 + 1), fx = sx - x0;
      const top = maskGrid[row + x0]! * (1 - fx) + maskGrid[row + x1]! * fx;
      const bottom = maskGrid[next + x0]! * (1 - fx) + maskGrid[next + x1]! * fx;
      out[y * width + x] = Math.round(255 * (top * (1 - fy) + bottom * fy));
    }
  }
  return out;
}

export async function repairFromDraftReference(
  store: Store, draft: TurntableDraftRecord, view: TurntableViewRecord, mask: Uint8Array, source: Rgb,
): Promise<Uint8Array | null> {
  const references: Reference[] = [];
  const seen = new Set<string>([createHash("sha256").update(source.rgb).digest("hex")]);
  // Two distinct, already selected and verified photographs are required before replacing a silhouette.
  for (const other of draft.views) {
    if (other.viewId === view.viewId || other.imageId === view.imageId || other.needsAttention || other.segmentState !== "ready") continue;
    const selected = other.candidates.find(c => c.candidateId === other.selectedCandidateId);
    if (!selected || selected.maskDefective || selected.locallyRepaired || selected.kind !== "primary") continue;
    const { width, height } = other.meta;
    const { data } = await readMaskGrayBuffer(store.path("turntable-drafts", draft.id, selected.maskFile), width, height);
    const st = analyzeBinaryMask(data, width, height);
    if (!st.pixelBox) continue;
    const q = inspectMaskQuality(st.bits, width, height, st.pixelBox, st.areaPixels);
    if (q.defective) continue;
    // Colour alone cannot distinguish a real handle/opening from missing material in a new pose.
    if (q.largestInteriorHoleRatio > 0.015 || q.fillRatio < 0.45) return null;
    const photo = await readDownsampledRgb(store.path("images", other.imageId, "source.png"), width, height, 512);
    const key = createHash("sha256").update(photo.rgb).digest("hex");
    if (seen.has(key)) continue;
    seen.add(key);
    references.push({ photo, mask: data, width, height });
    if (references.length === 2) break;
  }
  const allowDisjoint = !view.selectionPrompts || view.selectionPrompts.mode === "auto";
  return restoreSolidSubjectFromViews(mask, view.meta.width, view.meta.height, source, references, allowDisjoint);
}
