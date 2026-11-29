import { cutPhotoContour } from "./turntable-contour-cut.js";
import { integral, mean, labelCores, propagate } from "./turntable-mask-grid.js";

interface RgbImage {
  rgb: Uint8Array;
  width: number;
  height: number;
}

// Pool neighboring RGB bins so minor lighting variation does not flip the foreground vote.
function smoothPalette(counts: Uint32Array): Float32Array {
  let a: Float32Array = Float32Array.from(counts);
  for (const stride of [1, 32, 1024]) {
    const b = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) {
      const coordinate = Math.floor(i / stride) % 32;
      for (let d = -2; d <= 2; d++) {
        if (coordinate + d >= 0 && coordinate + d < 32) b[i] = b[i]! + a[i + d * stride]! * (3 - Math.abs(d));
      }
    }
    a = b;
  }
  return a;
}

/** Returns a full-size corrected grayscale mask, or null when the evidence is insufficient. */
export function repairTurntableMask(mask: Uint8Array, width: number, height: number, source: RgbImage): Uint8Array | null {
  if (mask.length !== width * height || source.rgb.length !== source.width * source.height * 3) return null;
  const scale = Math.min(1, 512 / Math.max(width, height), source.width / width, source.height / height);
  const w = Math.round(width * scale), h = Math.round(height * scale), n = w * h;
  if (w < 24 || h < 24) return null;
  const raw = new Float32Array(n), edges = new Float32Array(n);
  const rgb = new Uint8Array(n * 3);
  const r = Math.max(2, Math.round(Math.max(w, h) * 0.009));
  let rawArea = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const sourceOffset = (Math.floor((y + 0.5) * source.height / h) * source.width +
        Math.floor((x + 0.5) * source.width / w)) * 3;
      for (let c = 0; c < 3; c++) rgb[i * 3 + c] = source.rgb[sourceOffset + c]!;
      let sum = 0;
      for (let yy = 0; yy < 3; yy++) {
        const row = Math.floor((y + (yy + 0.5) / 3) * height / h) * width;
        for (let xx = 0; xx < 3; xx++) sum += mask[row + Math.floor((x + (xx + 0.5) / 3) * width / w)]!;
      }
      raw[i] = sum / (9 * 255);
      rawArea += raw[i]!;
      edges[i] = (x ? Math.abs(raw[i]! - raw[i - 1]!) : 0) + (y ? Math.abs(raw[i]! - raw[i - w]!) : 0);
    }
  }
  const coverage = integral(raw, w, h), edgeDensity = integral(edges, w, h);
  const core = new Uint8Array(n), noise = new Float32Array(n);
  const fg = new Float32Array(n).fill(1e8), bg = new Float32Array(n).fill(1e8);
  let noisyPixels = 0;
  for (let i = 0; i < n; i++) {
    const x = i % w, y = Math.floor(i / w);
    const localCoverage = mean(coverage, w, h, x, y, r);
    core[i] = Number(localCoverage > 0.975 && raw[i]! > 0.95);
    if (localCoverage < 0.003 && raw[i]! < 0.05) bg[i] = 0;
    if (mean(edgeDensity, w, h, x, y, r + 2) * (2 * r + 5) > 2.25) {
      noise[i] = 1;
      noisyPixels++;
    }
  }
  if (noisyPixels < Math.max(12, rawArea * 0.002)) return null;
  const { labels, main, area } = labelCores(core, w);
  if (!main || area < Math.max(32, rawArea * 0.32)) return null;
  const noisyArea = integral(noise, w, h);
  const classes = new Uint16Array(n);
  const fgCounts = new Uint32Array(32768), bgCounts = new Uint32Array(32768);
  let fgSamples = 0, bgSamples = 0;
  for (let i = 0; i < n; i++) {
    const x = i % w, y = Math.floor(i / w);
    const bin = (rgb[i * 3]! >> 3) + 32 * (rgb[i * 3 + 1]! >> 3) + 1024 * (rgb[i * 3 + 2]! >> 3);
    classes[i] = bin;
    if (labels[i] === main && mean(noisyArea, w, h, x, y, r * 2) < 0.02) {
      fgCounts[bin] = fgCounts[bin]! + 1;
      fgSamples++;
    } else if (bg[i] === 0 && mean(coverage, w, h, x, y, r * 5) > 0.008) {
      bgCounts[bin] = bgCounts[bin]! + 1;
      bgSamples++;
    }
  }
  const fgPalette = smoothPalette(fgCounts), bgPalette = smoothPalette(bgCounts);
  const dx = new Float32Array(n), dy = new Float32Array(n);
  const uncertain = new Uint8Array(n), learned = new Int8Array(n), samples = new Int8Array(n);
  function edgeCost(a: number, b: number): number {
    let change = 0;
    for (let c = 0; c < 3; c++) change = Math.max(change, Math.abs(rgb[a * 3 + c]! - rgb[b * 3 + c]!));
    return 1 + change * change / 32;
  }
  for (let i = 0; i < n; i++) {
    const x = i % w, y = Math.floor(i / w);
    const nearNoise = mean(noisyArea, w, h, x, y, r * 4) > 0.005;
    const bin = classes[i]!;
    const f = fgPalette[bin]!, b = bgPalette[bin]!;
    const foregroundColor = f >= 200 && f * bgSamples > 12 * (b + 5) * fgSamples;
    const backgroundColor = b >= 200 && b * fgSamples > 12 * (f + 5) * bgSamples;
    if (nearNoise && bg[i] === 0 && mean(coverage, w, h, x, y, r * 3) > 0.015) bg[i] = 1e8;
    uncertain[i] = Number(nearNoise);
    learned[i] = foregroundColor ? 1 : backgroundColor ? -1 : 0;
    if ((labels[i] === main && !(nearNoise && backgroundColor)) || (core[i] && !nearNoise)) {
      fg[i] = 0;
      samples[i] = 1;
    } else if (bg[i] === 0 && !(nearNoise && foregroundColor)) {
      samples[i] = -1;
    }
    if (x) dx[i] = edgeCost(i, i - 1);
    if (y) dy[i] = edgeCost(i, i - w);
  }
  for (let i = 0; i < n; i++) {
    if (!uncertain[i] || !learned[i]) continue;
    const x = i % w, y = Math.floor(i / w);
    let nearestFg = 255, nearestBg = 255;
    const step = Math.max(2, r - 1);
    for (let yy = Math.max(0, y - r * 6); yy <= Math.min(h - 1, y + r * 6); yy += step) {
      for (let xx = Math.max(0, x - r * 6); xx <= Math.min(w - 1, x + r * 6); xx += step) {
        const j = yy * w + xx;
        if (!samples[j]) continue;
        let delta = 0;
        for (let c = 0; c < 3; c++) delta = Math.max(delta, Math.abs(rgb[i * 3 + c]! - rgb[j * 3 + c]!));
        const cost = delta + (Math.abs(x - xx) + Math.abs(y - yy)) * 0.22;
        if (samples[j]! > 0) nearestFg = Math.min(nearestFg, cost);
        else nearestBg = Math.min(nearestBg, cost);
      }
    }
    if (learned[i] === 1 && nearestFg < 28 && nearestFg + 7 < nearestBg) {
      fg[i] = 0;
      bg[i] = 1e8;
    } else if (learned[i] === -1 && nearestBg < 26 && nearestBg + 8 < nearestFg) {
      bg[i] = 0;
    }
  }
  // A similarly colored patch elsewhere in the photo (for example furniture behind the product)
  // is not evidence by itself. Trace smooth color changes out from stable subject pixels.
  const supported = new Uint8Array(n), queue = new Int32Array(n);
  let end = 0;
  for (let i = 0; i < n; i++) {
    if (samples[i] === 1 && learned[i] === 1) { supported[i] = 1; queue[end++] = i; }
  }
  for (let k = 0; k < end; k++) {
    const i = queue[k]!;
    for (const j of [i - w, i + w, i % w ? i - 1 : -1, i % w < w - 1 ? i + 1 : -1]) {
      if (j < 0 || j >= n || supported[j] || learned[j] === -1) continue;
      const x = j % w, y = Math.floor(j / w);
      if (raw[j]! < 0.1 && (!uncertain[j] || mean(coverage, w, h, x, y, r * 2) < 0.07)) continue;
      if (!learned[j] && raw[j]! < 0.6 && mean(coverage, w, h, x, y, r) < 0.55) continue;
      if (Math.max(Math.abs(rgb[i * 3]! - rgb[j * 3]!), Math.abs(rgb[i * 3 + 1]! - rgb[j * 3 + 1]!),
        Math.abs(rgb[i * 3 + 2]! - rgb[j * 3 + 2]!)) > 22) continue;
      supported[j] = 1;
      queue[end++] = j;
    }
  }
  for (let i = 0; i < n; i++) {
    if (supported[i] && uncertain[i] && (learned[i] === 1 || raw[i]! > 0.5)) { fg[i] = 0; bg[i] = 1e8; }
  }
  // A continuous surface may traverse dark and bright shades also seen on the background.
  // Its own connected photo patch can identify those shades even when the global palette cannot.
  const visited = new Uint8Array(n);
  for (let start = 0; start < n; start++) {
    if (visited[start]) continue;
    let length = 1, positive = 0, negative = 0;
    queue[0] = start;
    visited[start] = 1;
    for (let k = 0; k < length; k++) {
      const i = queue[k]!;
      if (samples[i] === 1) positive++;
      if (samples[i] === -1) negative++;
      const x = i % w;
      for (const j of [i - w, i + w, x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1]) {
        if (j < 0 || j >= n || visited[j]) continue;
        const cost = j === i - w ? dy[i]! : j === i + w ? dy[j]! : j < i ? dx[i]! : dx[j]!;
        if (cost > 4.125) continue; // up to ten RGB levels between adjacent source pixels
        visited[j] = 1;
        queue[length++] = j;
      }
    }
    if (positive < Math.max(8, length * 0.08) || positive < 25 * (negative + 1)) continue;
    for (let k = 0; k < length; k++) {
      const i = queue[k]!;
      if (!uncertain[i] || mean(coverage, w, h, i % w, Math.floor(i / w), r * 4) < 0.06) continue;
      supported[i] = 1;
      fg[i] = 0;
      bg[i] = 1e8;
    }
  }
  propagate(fg, dx, dy, w, h);
  propagate(bg, dx, dy, w, h);
  for (let i = 0; i < n; i++) {
    // Local dark detail enclosed by the subject has high edge cost from the photograph's background.
    // A reflection continuous with the exterior can be reached cheaply in that same color.
    if (uncertain[i] && learned[i] === -1 && !core[i] && bg[i]! < 105 && fg[i]! > 10 &&
        bg[i]! < fg[i]! * 4) bg[i] = 0;
  }
  propagate(bg, dx, dy, w, h);

  const correction = new Int8Array(n);
  let changed = 0, removed = 0, removedSimilar = 0, added = 0;
  for (let i = 0; i < n; i++) {
    const x = i % w, y = Math.floor(i / w);
    const nearNoise = mean(noisyArea, w, h, x, y, r * 4) > 0.004;
    const interior = (learned[i] === 1 || supported[i]) && fg[i]! * 2 + 7 < bg[i]! &&
      mean(coverage, w, h, x, y, r * 2) > 0.7;
    // Only discard an isolated foreground trace far from any credible interior when the source
    // very strongly agrees with the background. All other changes stay near repeated mask edges.
    if (!nearNoise && !interior && !(raw[i]! > 0 && fg[i]! > 45 && bg[i]! * 5 + 12 < fg[i]!) &&
        !(labels[i] === main && bg[i]! > 55)) continue;
    if (fg[i]! * 1.15 + 1 < bg[i]!) correction[i] = 1;
    else if (bg[i]! * 1.15 + 1 < fg[i]!) correction[i] = -1;
    if (correction[i]! > 0) added += 1 - raw[i]!;
    else if (correction[i]! < 0) {
      removed += raw[i]!;
      if (learned[i] === 1) removedSimilar += raw[i]!;
    }
  }
  if (Math.max(added, removed) < 1 || removedSimilar > rawArea * 0.02 ||
      removed > rawArea * 0.28 || added > rawArea * 0.28) return null;

  // A few unsampled reflection pixels can still stretch the native crop. Remove only tiny
  // detached islands with weak subject evidence. Keep a margin around supported limbs and edges.
  const proposed = Uint8Array.from(correction, (action, i) => Number(action > 0 || (!action && raw[i]! >= 0.5)));
  const components = labelCores(proposed, w);
  const originalComponents = labelCores(Uint8Array.from(raw, a => Number(a >= 0.5)), w);
  const sizes = new Uint32Array(n + 1), votes = new Uint32Array(n + 1);
  const originalSizes = new Uint32Array(n + 1), retained = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const originalId = originalComponents.labels[i]!;
    if (originalId) {
      originalSizes[originalId] = originalSizes[originalId]! + 1;
    }
    const id = components.labels[i]!;
    if (!id) continue;
    sizes[id] = sizes[id]! + 1;
    if (learned[i] === 1 && fg[i]! * 2 + 8 < bg[i]!) votes[id] = votes[id]! + 1;
  }
  const keep = Float32Array.from(components.labels, id => Number(id > 0 &&
    (sizes[id]! >= Math.max(20, rawArea * 0.0015) || (sizes[id]! >= 4 && votes[id]! > sizes[id]! * 0.70))));
  const neighborhood = integral(keep, w, h);
  for (let i = 0; i < n; i++) {
    if (!mean(neighborhood, w, h, i % w, Math.floor(i / w), 2)) correction[i] = -1;
  }
  // The competition above can leave an open white slit where two materials meet. Place the
  // final cut along photo edges within a thin band. Stable interiors, true openings and the
  // rest of the original silhouette remain fixed outside the band.
  const coreSeeds = new Uint8Array(n), searchBand = new Uint8Array(n), vote = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = i % w, y = Math.floor(i / w);
    const local = mean(neighborhood, w, h, x, y, r + 1);
    if (!uncertain[i]) {
      coreSeeds[i] = searchBand[i] = keep[i]!;
      continue;
    }
    coreSeeds[i] = Number(local > 0.996);
    searchBand[i] = Number(local > 0.02);
    const shape = Math.log((local + 0.03) / (1.03 - local));
    const distance = Math.log((bg[i]! + 6) / (fg[i]! + 6));
    vote[i] = 1.6 * shape + Math.max(-2, Math.min(2, distance)) +
      (keep[i] ? 1 : -1) + learned[i]! * 0.7;
  }
  const outline = cutPhotoContour(rgb, w, coreSeeds, searchBand, vote);
  for (let i = 0; i < n; i++) {
    if (uncertain[i]) correction[i] = outline[i] ? 1 : -1;
    const id = originalComponents.labels[i]!;
    if (id && correction[i]! >= 0) retained[id] = retained[id]! + 1;
  }
  // Reject a polished outline that removed a substantial original piece.
  if (originalSizes.some((size, id) => size > rawArea * 0.08 && retained[id]! < size * 0.65)) return null;
  const out = new Uint8Array(mask);
  for (let y = 0; y < height; y++) {
    const fy = Math.max(0, (y + 0.5) * h / height - 0.5), y0 = Math.floor(fy);
    const row = y0 * w, nextRow = Math.min(h - 1, y0 + 1) * w, wy = fy - y0;
    for (let x = 0; x < width; x++) {
      const fx = Math.max(0, (x + 0.5) * w / width - 0.5), x0 = Math.floor(fx), x1 = Math.min(w - 1, x0 + 1);
      const a = correction[row + x0]!, b = correction[row + x1]!;
      const c = correction[nextRow + x0]!, d = correction[nextRow + x1]!;
      const i = y * width + x, original = mask[i]!;
      if (a === b && a === c && a === d) {
        if (!a) continue;
        out[i] = a > 0 ? 255 : 0;
      } else {
        const wx = fx - x0;
        const top = (a < 0 ? 0 : a > 0 ? 255 : original) * (1 - wx) + (b < 0 ? 0 : b > 0 ? 255 : original) * wx;
        const bottom = (c < 0 ? 0 : c > 0 ? 255 : original) * (1 - wx) + (d < 0 ? 0 : d > 0 ? 255 : original) * wx;
        out[i] = Math.round(top * (1 - wy) + bottom * wy);
      }
      if (out[i] !== original) changed++;
    }
  }
  return changed ? out : null;
}
