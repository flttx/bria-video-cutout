import type { FrameVisualBox } from "./turntable-frame-quality.js";
/**
 * Look for a hard rectangular cutout in a neutral contact shadow. Both sides of the
 * bottom edge must be neutral, with a vertical step at an end. A gradual shadow,
 * a sloped toe edge or differently coloured product pixels do not satisfy those tests.
 */
export function detectShadowGap(rgb: Uint8Array, w: number, h: number, body: FrameVisualBox): FrameVisualBox[] {
  const scale = Math.max(1, Math.round(w / 360));
  const left = Math.max(3 * scale, Math.floor(body.x - body.width * 0.08));
  const right = Math.min(w - 3 * scale, Math.ceil(body.x + body.width * 1.08));
  const top = Math.max(4 * scale, Math.floor(body.y + body.height * 0.76));
  const bottom = Math.min(h - 3 * scale, Math.ceil(body.y + body.height * 1.10));
  function neutral(x: number, y: number) {
    const p = 3 * (y * w + x), r = rgb[p]!, g = rgb[p + 1]!, b = rgb[p + 2]!;
    return Math.max(r, g, b) - Math.min(r, g, b) <= 16 ? (r + 2 * g + b) / 4 : -1;
  }
  function bottomStep(x: number, y: number) {
    const a = neutral(x, y - scale), b = neutral(x, y + scale), c = neutral(x, y + 2 * scale);
    return a >= 140 && b >= 75 && c >= 65 && a - b >= 13 && a - c >= 15 && Math.abs(b - c) < 13;
  }
  function sideHeight(x: number, y: number, direction: number) {
    let count = 0;
    for (let step = 1; step <= 16 && y - step * scale >= 0; step++) {
      const inside = neutral(x + direction * scale, y - step * scale);
      const outside = neutral(x - direction * 2 * scale, y - step * scale);
      if (inside < 135 || outside < 65 || inside - outside < 13)
        break;
      count++;
    }
    return count * scale;
  }
  function reachesFloor(x: number, y: number) {
    let last = neutral(x, y + 2 * scale);
    const end = Math.min(h - 1, y + Math.max(25 * scale, Math.round(body.height * 0.23)));
    let brightest = last;
    for (let row = y + 4 * scale; row <= end; row += 2 * scale) {
      const v = neutral(x, row);
      if (v < 75 || Math.abs(v - last) > 13)
        return false;
      brightest = Math.max(brightest, v);
      last = v;
    }
    return brightest > 225;
  }
  const minWidth = Math.max(7 * scale, Math.round(body.width * 0.035));
  const maxWidth = Math.max(minWidth * 2, Math.round(body.width * 0.50));
  const hits: FrameVisualBox[] = [];
  for (let y = top; y < bottom; y += scale) {
    for (let x = left; x < right;) {
      if (!bottomStep(x, y)) {
        x += scale;
        continue;
      }
      const start = x;
      do {
        x += scale;
      } while (x < right && bottomStep(x, y));
      const length = x - start;
      if (length < minWidth || length > maxWidth)
        continue;
      let rise = 0, corners = 0;
      for (const side of [1, -1]) {
        const end = side === 1 ? start : x - scale;
        let ht = 0;
        for (let adjust = -scale; adjust <= scale; adjust += scale) {
          const edge = end + adjust;
          if (edge - 2 * scale >= 0 && edge + 2 * scale < w)
            ht = Math.max(ht, sideHeight(edge, y, side));
        }
        if (ht >= 3 * scale)
          corners++;
        rise = Math.max(rise, ht);
      }
      if (!corners || (corners === 1 && rise < 5 * scale))
        continue;
      const tests = [0.25, 0.5, 0.75].map(t => Math.floor(start + t * (length - 1)));
      if (tests.filter(col => reachesFloor(col, y)).length < 2 ||
        tests.filter(col => neutral(col, y - scale) - neutral(col, y + 2 * scale) >= 24).length < 2)
        continue;
      const candidate = { x: start, y: y - rise, width: length, height: rise + scale };
      const duplicate = hits.some(b => Math.abs(b.x - start) <= 3 * scale && Math.abs(b.y + b.height - y) <= 4 * scale);
      if (!duplicate)
        hits.push(candidate);
    }
  }
  return hits;
}
