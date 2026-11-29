import type { FrameVisualBox } from "./turntable-frame-quality.js";

type Color = [number, number, number];
interface Pigment { u: number; v: number; chroma: number; peak: number }
export interface ReferenceDetail {
  material: Pigment;
  surround: Pigment;
  width: number;
  height: number;
}

function pigment(r: number, g: number, b: number): Pigment {
  const u = 2 * r - g - b, v = Math.sqrt(3) * (g - b);
  const norm = Math.hypot(u, v) || 1;
  return { u: u / norm, v: v / norm, chroma: Math.max(r, g, b) - Math.min(r, g, b), peak: Math.max(r, g, b) };
}

// Chromatic direction survives shading better than a fixed RGB tolerance.
function hasPigment(rgb: Uint8Array, i: number, p: Pigment): boolean {
  const r = rgb[i]!, g = rgb[i + 1]!, b = rgb[i + 2]!;
  const peak = Math.max(r, g, b), chroma = peak - Math.min(r, g, b);
  if (chroma < Math.max(20, p.chroma * 0.35) || peak > p.peak + 94 || peak < p.peak * 0.32) return false;
  const u = 2 * r - g - b, v = Math.sqrt(3) * (g - b), dot = u * p.u + v * p.v;
  return dot > 0 && dot * dot > 0.89 * (u * u + v * v);
}

function padded(b: FrameVisualBox, pad: number, w: number, h: number): FrameVisualBox {
  const x = Math.max(0, Math.min(w, Math.floor(b.x - pad))), y = Math.max(0, Math.min(h, Math.floor(b.y - pad)));
  return {
    x, y, width: Math.max(0, Math.min(w, Math.ceil(b.x + b.width + pad)) - x),
    height: Math.max(0, Math.min(h, Math.ceil(b.y + b.height + pad)) - y)
  };
}

function inside(x: number, y: number, b: FrameVisualBox): boolean {
  return x >= b.x && y >= b.y && x < b.x + b.width && y < b.y + b.height;
}

// Vote for a contrasting coloured inlay against its local coloured surround. A plain
// surface, an isolated neutral label or white canvas supplies no relocatable colour pair.
function materialPair(rgb: Uint8Array, w: number, h: number, box: FrameVisualBox): ReferenceDetail | null {
  const outer = padded(box, Math.max(3, Math.min(box.width, box.height) * 0.37), w, h);
  const bins = 24, count = Array.from({ length: 2 }, () => new Float32Array(bins));
  const sums: Color[][] = Array.from({ length: 2 }, () => Array.from({ length: bins }, () => [0, 0, 0]));
  const totals = [0, 0];
  for (let y = outer.y; y < outer.y + outer.height; y++) for (let x = outer.x; x < outer.x + outer.width; x++) {
    const j = 3 * (y * w + x), r = rgb[j]!, g = rgb[j + 1]!, b = rgb[j + 2]!;
    if (Math.max(r, g, b) - Math.min(r, g, b) < 30) continue;
    const region = inside(x, y, box) ? 0 : 1;
    const angle = Math.atan2(Math.sqrt(3) * (g - b), 2 * r - g - b);
    const hue = (Math.round(angle * bins / (2 * Math.PI)) + bins) % bins;
    // Smooth over a bin boundary without allowing all of a neighbouring pigment to vote.
    for (const d of [-1, 0, 1]) {
      const bin = (hue + d + bins) % bins, weight = d === 0 ? 1 : 0.35;
      count[region]![bin]! += weight;
      const color = sums[region]![bin]!;
      color[0] += r * weight;
      color[1] += g * weight;
      color[2] += b * weight;
    }
    totals[region]!++;
  }
  if (Math.min(...totals) < 12) return null;
  let best = -1, bestScore = 0;
  for (let bin = 0; bin < bins; bin++) {
    const fraction = count[0]![bin]! / totals[0]!, exterior = count[1]![bin]! / totals[1]!;
    const score = fraction - exterior;
    if (fraction >= 0.18 && exterior < 0.19 && score > bestScore) { best = bin; bestScore = score; }
  }
  if (best < 0 || bestScore < 0.14) return null;
  const outside = count[1]!.indexOf(Math.max(...count[1]!));
  if (count[1]![outside]! / totals[1]! < 0.30) return null;
  function mean(region: number, bin: number): Pigment {
    const n = count[region]![bin]!, c = sums[region]![bin]!;
    return pigment(c[0] / n, c[1] / n, c[2] / n);
  }
  const material = mean(0, best), surround = mean(1, outside);
  if (material.u * surround.u + material.v * surround.v > 0.82) return null;
  return { material, surround, width: box.width, height: box.height };
}

const principalAxes = [[1, 0], [0, 1], [1, 1], [-1, 1]] as const;

const directions = Array.from({ length: 12 }, (_, index) => {
  const angle = index * Math.PI / 12;
  return [Math.cos(angle), Math.sin(angle)] as const;
});

function takeComponent(mask: Uint8Array, width: number, height: number, seed: number): number[] {
  const pixels = [seed];
  mask[seed] = 0;
  for (let head = 0; head < pixels.length; head++) {
    const i = pixels[head]!, x = i % width, y = Math.floor(i / width);
    for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
      for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
        const next = ny * width + nx;
        if (!mask[next]) continue;
        mask[next] = 0;
        pixels.push(next);
      }
    }
  }
  return pixels;
}

// Continuous specular streaks can cast several oblique line votes. A repeated cut
// also has disconnected bright fragments, each bracketed by the tracked material.
function hasEnclosedHighlights(material: Uint8Array, levels: Uint8Array, width: number, height: number,
  radius: number, area: number): boolean {
  const enclosed = new Uint8Array(material.length);
  let lit = 0;
  for (let y = radius; y < height - radius; y++) for (let x = radius; x < width - radius; x++) {
    const i = y * width + x;
    if (material[i] || levels[i]! < 60) continue;
    for (const [dx, dy] of principalAxes) {
      let before = false, after = false;
      for (let d = 1; d <= radius; d++) {
        const offset = (dy * width + dx) * d;
        before ||= Boolean(material[i - offset]);
        after ||= Boolean(material[i + offset]);
      }
      if (before && after) {
        lit++;
        enclosed[i] = 1;
        break;
      }
    }
  }
  if (lit < Math.max(8, area * 0.05)) return false;
  let patches = 0;
  for (let i = 0; i < enclosed.length; i++) {
    if (!enclosed[i] || takeComponent(enclosed, width, height, i).length < 3) continue;
    if (++patches === 2) return true;
  }
  return false;
}

// A repeated cut produces distinct parallel strips of light passing through the pigment.
// Count pixels supported by the same pigment on both sides of the strip normal, then
// require an occupied run along the tangent on two separate intercepts.
function repeatedCuts(rgb: Uint8Array, w: number, h: number, box: FrameVisualBox, p: Pigment): boolean {
  const size = Math.min(box.width, box.height);
  if (size < 5) return false;
  const radius = Math.max(3, Math.min(8, Math.round(Math.max(box.width, box.height) * 0.15)));
  const b = padded(box, radius, w, h), colors = new Uint8Array(b.width * b.height), levels = new Uint8Array(colors.length);
  let area = 0, sumX = 0, sumY = 0, sumXX = 0, sumXY = 0, sumYY = 0;
  for (let y = 0; y < b.height; y++) for (let x = 0; x < b.width; x++) {
    const i = y * b.width + x, j = 3 * ((y + b.y) * w + x + b.x);
    levels[i] = Math.min(rgb[j]!, rgb[j + 1]!, rgb[j + 2]!);
    if (!hasPigment(rgb, j, p)) continue;
    colors[i] = 1;
    area++;
    sumX += x; sumY += y;
    sumXX += x * x; sumXY += x * y; sumYY += y * y;
  }
  const highlightRadius = Math.max(2, Math.min(6, Math.round(size * 0.14)));
  if (!area || !hasEnclosedHighlights(colors, levels, b.width, b.height, highlightRadius, area)) return false;
  // A tilted, foreshortened inlay has a much smaller tangent width than its
  // axis-aligned bounding box. Estimate the projection from its colour covariance.
  const mx = sumX / area, my = sumY / area;
  const xx = sumXX / area - mx * mx, xy = sumXY / area - mx * my, yy = sumYY / area - my * my;
  for (const [tx, ty] of directions) {
    const rows = new Map<number, Set<number>>();
    const tangentWidth = Math.max(1, 4 * Math.sqrt(Math.max(0, tx * tx * xx + 2 * tx * ty * xy + ty * ty * yy)));
    const minRun = Math.max(3, Math.ceil(tangentWidth * 0.17));
    for (let y = radius; y < b.height - radius; y++) for (let x = radius; x < b.width - radius; x++) {
      const k = y * b.width + x, light = levels[k]!;
      if (light < 55 || colors[k]) continue;
      let prev = 255, next = 255;
      for (let d = 1; d <= radius; d++) {
        const stride = Math.round(d * tx) * b.width - Math.round(d * ty);
        if (colors[k - stride]) prev = Math.min(prev, levels[k - stride]!);
        if (colors[k + stride]) next = Math.min(next, levels[k + stride]!);
        if (light - Math.max(prev, next) < 36) continue;
        const t = Math.round(x * tx + y * ty), n = Math.round(-x * ty + y * tx);
        let row = rows.get(n);
        if (!row) {
          row = new Set();
          rows.set(n, row);
        }
        row.add(t);
        break;
      }
    }
    const lines: { n: number; span: Set<number> }[] = [];
    // Join neighbouring intercepts to tolerate antialiasing and small rotations.
    for (const [n, row] of rows) {
      const values = new Set([...row, ...(rows.get(n + 1) ?? [])]);
      const extent = Math.max(...values) - Math.min(...values) + 1;
      if (values.size >= minRun && values.size / extent >= 0.35) lines.push({ n, span: values });
    }
    // Both bright runs must cross a common tangent and have intact material between them.
    const separation = Math.max(3, Math.max(box.width, box.height) * 0.13);
    for (const a of lines) for (const z of lines) {
      const distance = z.n - a.n;
      if (distance < separation || distance > Math.max(box.width, box.height) * 0.75) continue;
      for (const t of a.span) {
        if (!z.span.has(t) && !z.span.has(t - 1) && !z.span.has(t + 1)) continue;
        for (let normal = a.n + 2; normal <= z.n - 1; normal++) {
          const x = Math.round(t * tx - normal * ty), y = Math.round(t * ty + normal * tx);
          if (x >= 0 && x < b.width && y >= 0 && y < b.height && colors[y * b.width + x]) return true;
        }
      }
    }
  }
  return false;
}

export function extractReferenceDetail(rgb: Uint8Array, width: number, height: number, holeBoxes: FrameVisualBox[]): ReferenceDetail[] {
  const details: ReferenceDetail[] = [];
  for (const input of holeBoxes) {
    const box = padded(input, 0, width, height);
    if (Math.min(box.width, box.height) < 5 || Math.max(box.width, box.height) > Math.min(width, height) * 0.34) continue;
    const detail = materialPair(rgb, width, height, box);
    if (detail && repeatedCuts(rgb, width, height, box, detail.material)) details.push(detail);
  }
  return details;
}

function pigmentRegions(rgb: Uint8Array, w: number, h: number, detail: ReferenceDetail): FrameVisualBox[] {
  // Quantize into small adjacent tiles to keep separate lobes connected over a narrow cut.
  const cell = Math.max(2, Math.min(5, Math.round(Math.min(detail.width, detail.height) * 0.13)));
  const cols = Math.ceil(w / cell), rows = Math.ceil(h / cell), grid = new Uint8Array(cols * rows);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (hasPigment(rgb, 3 * (y * w + x), detail.material)) grid[Math.floor(y / cell) * cols + Math.floor(x / cell)] = 1;
  }
  const boxes: FrameVisualBox[] = [];
  for (let i = 0; i < grid.length; i++) {
    if (!grid[i]) continue;
    const tiles = takeComponent(grid, cols, rows, i);
    if (tiles.length < 3) continue;
    let x0 = cols, y0 = rows, x1 = 0, y1 = 0;
    for (const tile of tiles) {
      const x = tile % cols, y = Math.floor(tile / cols);
      x0 = Math.min(x0, x); x1 = Math.max(x1, x);
      y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    const box = { x: x0 * cell, y: y0 * cell, width: Math.min(w, (x1 + 1) * cell) - x0 * cell, height: Math.min(h, (y1 + 1) * cell) - y0 * cell };
    const growth = Math.max(detail.width, detail.height);
    if (Math.min(box.width, box.height) < Math.max(5, growth * 0.16) ||
      Math.max(box.width, box.height) > growth * 2.85 || Math.max(box.width, box.height) < growth * 0.5) continue;
    const outer = padded(box, Math.max(cell, Math.min(box.width, box.height) * 0.20), w, h);
    let surround = 0, count = 0;
    for (let y = outer.y; y < outer.y + outer.height; y += 2) for (let x = outer.x; x < outer.x + outer.width; x += 2) {
      if (inside(x, y, box)) continue;
      count++;
      if (hasPigment(rgb, 3 * (y * w + x), detail.surround)) surround++;
    }
    if (count && surround / count >= 0.20) boxes.push(box);
  }
  return boxes;
}

export function matchReferenceDetail(rgb: Uint8Array, width: number, height: number, anchors: ReferenceDetail[]): FrameVisualBox[] {
  const findings: FrameVisualBox[] = [];
  for (const detail of anchors) for (const box of pigmentRegions(rgb, width, height, detail)) {
    if (findings.some(b => inside(box.x + box.width / 2, box.y + box.height / 2, b))) continue;
    if (repeatedCuts(rgb, width, height, box, detail.material)) findings.push(box);
  }
  return findings;
}
