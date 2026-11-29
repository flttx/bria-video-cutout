import { cutPhotoContour } from "./turntable-contour-cut.js";
import { propagate } from "./turntable-mask-grid.js";

export const NATIVE_CONTOUR_VERSION = 1;

/**
 * Refine only the uncertain band of a repaired mask. The analysis silhouette supplies the
 * interior/exterior seeds; the original photo supplies the actual edge and fractional alpha.
 */
export function refineNativeContour(coarse: Uint8Array, rgb: Uint8Array, w: number, h: number, original?: Uint8Array): Uint8Array {
  const n = w * h;
  if (rgb.length !== n * 3 || coarse.length !== n || (original && original.length !== n)) {
    throw new RangeError("Invalid native contour dimensions");
  }
  const r = Math.max(5, Math.min(64, Math.ceil(Math.max(w, h) / 512 * 12)));
  const reach = r + 2;
  const distance = new Int8Array(n);
  // Signed, truncated distance to the opposite class fits in one byte per native pixel.
  for (let i = 0; i < n; i++) {
    const on = coarse[i]! >= 128;
    const sign = on ? 1 : -1;
    const left = i % w ? sign * distance[i - 1]! : reach;
    const above = i >= w ? sign * distance[i - w]! : reach;
    distance[i] = sign * Math.max(1, Math.min(reach, left + 1, above + 1));
  }
  for (let i = n - 1; i >= 0; i--) {
    const sign = distance[i]! > 0 ? 1 : -1;
    const right = i % w < w - 1 ? sign * distance[i + 1]! : reach;
    const below = i < n - w ? sign * distance[i + w]! : reach;
    distance[i] = sign * Math.max(1, Math.min(sign * distance[i]!, right + 1, below + 1));
  }
  const block = Math.max(16, r * 2), columns = Math.ceil(w / block);
  const edited = new Uint8Array(columns * Math.ceil(h / block));
  if (original) {
    for (let y = 0; y < h; y++) {
      const row = Math.floor(y / block) * columns;
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (Math.abs(coarse[i]! - original[i]!) > 32) edited[row + Math.floor(x / block)] = 1;
      }
    }
  }
  const evidence = new Uint8Array(n);
  const active = new Uint8Array(n);
  const seeds = new Int32Array(10);
  const offsets = [-0.85, -0.42, 0, 0.42, 0.85];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x, d = distance[i]!;
      if (Math.abs(d) > r) continue;
      if (d >= 2 && (!original || original[i]! >= 128) &&
          ((distance[i - 1]! < d && distance[i + 1]! < d) ||
            (distance[i - w]! < d && distance[i + w]! < d))) continue;
      if (original) {
        let nearChange = false;
        for (let ty = Math.floor(Math.max(0, y - r) / block); ty <= Math.floor(Math.min(h - 1, y + r) / block); ty++) {
          for (let tx = Math.floor(Math.max(0, x - r) / block); tx <= Math.floor(Math.min(w - 1, x + r) / block); tx++) {
            if (edited[ty * columns + tx]) nearChange = true;
          }
        }
        if (!nearChange) continue;
      }
      active[i] = 1;
      evidence[i] = Math.round(255 * (0.5 + d / (2 * reach)));
      // The smoothed normal follows curved outlines and avoids the axes of the analysis grid.
      const step = Math.min(Math.max(2, Math.floor(r / 2)), x, w - x - 1, y, h - y - 1);
      const nx = distance[i + step]! - distance[i - step]!, ny = distance[i + step * w]! - distance[i - step * w]!;
      const norm = Math.hypot(nx, ny);
      if (norm < 1) continue;
      const ux = nx / norm, uy = ny / norm;
      seeds.fill(-1);
      for (let side = 0; side < 2; side++) {
        const s = side === 0 ? -1 : 1;
        for (let j = 0; j < offsets.length; j++) {
          const t = offsets[j]! * r;
          for (let a = 1; a <= r * 3 + 2; a += 2) {
            const xx = Math.round(x + ux * a * s - uy * t), yy = Math.round(y + uy * a * s + ux * t);
            if (xx < 0 || xx >= w || yy < 0 || yy >= h) break;
            const k = yy * w + xx;
            if (s * distance[k]! >= r) { seeds[side * 5 + j] = k; break; }
          }
        }
      }
      const ir = rgb[i * 3]!, ig = rgb[i * 3 + 1]!, ib = rgb[i * 3 + 2]!;
      let best = Infinity, alpha = coarse[i]! / 255;
      const prior = Math.max(0, Math.min(1, 0.5 + d / (2 * r)));
      for (let b = 0; b < 5; b++) {
        const bg = seeds[b]!;
        if (bg < 0) continue;
        const br = rgb[bg * 3]!, bgc = rgb[bg * 3 + 1]!, bb = rgb[bg * 3 + 2]!;
        const vr = ir - br, vg = ig - bgc, vb = ib - bb;
        for (let f = 5; f < 10; f++) {
          const fg = seeds[f]!;
          if (fg < 0) continue;
          const dr = rgb[fg * 3]! - br, dg = rgb[fg * 3 + 1]! - bgc, db = rgb[fg * 3 + 2]! - bb;
          const contrast = dr * dr + dg * dg + db * db;
          if (contrast < 320) continue;
          const a = Math.max(0, Math.min(1, (vr * dr + vg * dg + vb * db) / contrast));
          const error = (vr - a * dr) ** 2 + (vg - a * dg) ** 2 + (vb - a * db) ** 2;
          const cost = error + 38 * (a - prior) ** 2 + 6 * (offsets[b]! ** 2 + offsets[f - 5]! ** 2);
          if (cost >= best) continue;
          best = cost;
          alpha = a;
        }
      }
      // At a texture discontinuity a poor colour mixture is not reliable evidence to move the edge.
      if (best > 550) continue;
      active[i] = 2;
      const confidence = Math.min(1, (550 - best) / 300);
      evidence[i] = Math.round(evidence[i]! * (1 - confidence) + alpha * 255 * confidence);
    }
  }
  // Solve in overlapping tiles so the photograph's native dimensions do not dictate graph
  // memory. A connected contour suppresses isolated color matches in a textured background.
  const result = new Uint8Array(coarse);
  const tile = 160, halo = Math.ceil(r * 1.4) + 3;
  for (let top = 0; top < h; top += tile) {
    for (let left = 0; left < w; left += tile) {
      const right = Math.min(w, left + tile), bottom = Math.min(h, top + tile);
      let any = false;
      for (let y = top; !any && y < bottom; y++) any = active.subarray(y * w + left, y * w + right).includes(2);
      if (!any) continue;
      const x0 = Math.max(0, left - halo), y0 = Math.max(0, top - halo);
      const tw = Math.min(w, right + halo) - x0, th = Math.min(h, bottom + halo) - y0;
      const photo = new Uint8Array(tw * th * 3);
      const core = new Uint8Array(tw * th), band = new Uint8Array(tw * th), vote = new Float32Array(tw * th);
      for (let y = 0; y < th; y++) {
        const row = (y0 + y) * w + x0;
        photo.set(rgb.subarray(3 * row, 3 * (row + tw)), 3 * y * tw);
        for (let x = 0; x < tw; x++) {
          const i = row + x, j = y * tw + x;
          if (!active[i]) core[j] = band[j] = Number(coarse[i]! >= 128);
          else {
            band[j] = 1;
            vote[j] = 2.2 * (evidence[i]! / 127.5 - 1) + 0.3 * distance[i]! / r;
          }
        }
      }
      const fgDistance = Float32Array.from(core, on => on ? 0 : 1e8);
      const bgDistance = Float32Array.from(band, on => on ? 1e8 : 0);
      const dx = new Float32Array(tw * th), dy = new Float32Array(tw * th);
      for (let j = 0; j < dx.length; j++) {
        for (const delta of [1, tw]) {
          if (delta === 1 ? j % tw === 0 : j < tw) continue;
          const k = j - delta;
          const contrast = Math.max(Math.abs(photo[j * 3]! - photo[k * 3]!),
            Math.abs(photo[j * 3 + 1]! - photo[k * 3 + 1]!), Math.abs(photo[j * 3 + 2]! - photo[k * 3 + 2]!));
          (delta === 1 ? dx : dy)[j] = 1 + contrast * contrast / 3;
        }
      }
      propagate(fgDistance, dx, dy, tw, th);
      propagate(bgDistance, dx, dy, tw, th);
      for (let j = 0; j < vote.length; j++) {
        if (band[j] && !core[j]) vote[j] = vote[j]! * 0.5 +
          2 * Math.max(-4, Math.min(4, Math.log((bgDistance[j]! + 4) / (fgDistance[j]! + 4))));
      }
      const cut = cutPhotoContour(photo, tw, core, band, vote);
      for (let y = top; y < bottom; y++) {
        for (let x = left; x < right; x++) {
          const i = y * w + x;
          if (!active[i]) continue;
          // Antialias only the final pixel edge, with no translucent halo in the surrounding band.
          let sum = 0;
          for (let oy = -2; oy <= 2; oy++) {
            const sy = Math.max(0, Math.min(th - 1, y - y0 + oy));
            for (let ox = -2; ox <= 2; ox++) {
              const sx = Math.max(0, Math.min(tw - 1, x - x0 + ox));
              sum += cut[sy * tw + sx]! * (3 - Math.abs(ox)) * (3 - Math.abs(oy));
            }
          }
          const coverage = sum / 81;
          const colorShift = active[i] === 2 ? Math.max(-0.12, Math.min(0.12, evidence[i]! / 255 - coverage)) : 0;
          result[i] = Math.round(255 * (coverage + colorShift * 4 * coverage * (1 - coverage)));
        }
      }
    }
  }
  return result;
}
