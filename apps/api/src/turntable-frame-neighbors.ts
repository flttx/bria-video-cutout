import type { FrameVisualBox } from "./turntable-frame-quality.js";
interface PoseFrame {
  rgb: Uint8Array;
  outside: Uint8Array;
  satellite: Uint8Array;
  satelliteCount: number;
  bottom: number;
  top: number;
}
export interface TransientRemnant {
  kind: "background-remnant" | "reflection";
  box: FrameVisualBox;
}
/** Small auxiliary raster for comparing nearby poses. The principal detector sees the larger raster. */
export function prepareNeighborFrame(original: Uint8Array, width: number, height: number): PoseFrame {
  if (width % 2 || height % 2 || original.length !== width * height * 3)
    throw new RangeError("Even RGB frame dimensions required");
  const w = width / 2, h = height / 2, n = w * h, rgb = new Uint8Array(n * 3);
  const light = new Uint8Array(n), neutral = new Uint8Array(n);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x, p = 3 * (2 * y * width + 2 * x);
      for (let c = 0; c < 3; c++)
        rgb[3 * i + c] = Math.round((original[p + c]! + original[p + c + 3]! +
          original[p + c + 3 * width]! + original[p + c + 3 * width + 3]!) / 4);
      const r = rgb[3 * i]!, g = rgb[3 * i + 1]!, b = rgb[3 * i + 2]!;
      light[i] = (r + 2 * g + b) / 4;
      neutral[i] = Number(Math.max(r, g, b) - Math.min(r, g, b) <= 17 && light[i]! >= 70);
    }
  // Smooth, neutral floor shadow is part of the exterior, including its darker centre.
  const outside = new Uint8Array(n), queue = new Int32Array(n);
  let end = 0;
  for (let i = 0; i < n; i++) {
    if (neutral[i] && (i < w || i >= n - w || !(i % w) || i % w === w - 1)) {
      outside[i] = 1;
      queue[end++] = i;
    }
  }
  for (let k = 0; k < end; k++) {
    const i = queue[k]!, x = i % w;
    for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
      if (j >= 0 && j < n && !outside[j] && neutral[j] && Math.abs(light[i]! - light[j]!) <= 18) {
        outside[j] = 1;
        queue[end++] = j;
      }
    }
  }
  let top = h, bottom = 0;
  for (let y = 0; y < h; y++) {
    let count = 0;
    for (let x = 0; x < w; x++)
      if (!outside[y * w + x] && light[y * w + x]! < 222)
        count++;
    if (count >= Math.max(3, w * 0.027)) {
      top = Math.min(top, y);
      bottom = y;
    }
  }
  // A printed mark or moving silhouette edge normally remains joined to the product.
  // Look for separate dark fragments in the actual current frame, not just in a frame difference.
  const satellite = new Uint8Array(n), visited = new Uint8Array(n);
  let satelliteCount = 0;
  for (let i = 0; i < n; i++) {
    if (outside[i] || visited[i])
      continue;
    queue[0] = i;
    visited[i] = 1;
    let length = 1, dark = 0;
    for (let k = 0; k < length; k++) {
      const p = queue[k]!, x = p % w;
      if (light[p]! < 170 && neutral[p])
        dark++;
      if (light[p]! < 65)
        dark++;
      for (const j of [x ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w]) {
        if (j >= 0 && j < n && !visited[j] && !outside[j]) {
          visited[j] = 1;
          queue[length++] = j;
        }
      }
    }
    if (!dark || length > Math.max(18, n * 0.0009))
      continue;
    satelliteCount++;
    for (let k = 0; k < length; k++)
      satellite[queue[k]!] = 1;
  }
  return { rgb, outside, satellite, satelliteCount, top, bottom };
}
function rgbDifference(a: Uint8Array, p: number, b: Uint8Array, q: number): number {
  return Math.max(Math.abs(a[p]! - b[q]!), Math.abs(a[p+1]! - b[q+1]!), Math.abs(a[p+2]! - b[q+2]!));
}

function samePose(a: PoseFrame, b: PoseFrame, w: number): boolean {
  let common = 0, stable = 0, either = 0;
  for (let y = Math.min(a.top, b.top); y <= Math.max(a.bottom, b.bottom); y += 2)
    for (let x = 1; x < w; x += 2) {
      const i = y * w + x;
      if (a.outside[i] && b.outside[i])
        continue;
      either++;
      if (a.outside[i] || b.outside[i])
        continue;
      common++;
      const delta = rgbDifference(a.rgb,3*i,b.rgb,3*i);
      if (delta < 14)
        stable++;
    }
  return common >= 100 && stable > 0.50 * common && common > 0.66 * either;
}
function containsSpeckField(points: Uint8Array, satellite: Uint8Array, w: number, h: number, referenceDebris: boolean): boolean {
  const visited = new Uint8Array(points.length), stack = new Int32Array(points.length);
  const specks: {x:number; y:number}[] = [];
  for (let i = 0; i < points.length; i++) {
    if (!points[i] || visited[i])
      continue;
    stack[0] = i;
    visited[i] = 1;
    let end = 1, dark = 0, x0 = w, x1 = 0, y0 = h, y1 = 0;
    for (let k = 0; k < end; k++) {
      const p = stack[k]!, x = p % w, y = Math.floor(p / w);
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
      if (points[p] === 2 && satellite[p])
        dark++;
      for (const j of [x ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w]) {
        if (j >= 0 && j < points.length && points[j] && !visited[j]) {
          visited[j] = 1;
          stack[end++] = j;
        }
      }
    }
    if (dark && end <= 25 && x1 - x0 <= 6 && y1 - y0 <= 5) {
      const x = (x0+x1)/2, y = (y0+y1)/2;
      specks.push({x,y});
    }
  }
  // Dispersed spots alone are weaker evidence than a compact field, but can confirm
  // remnants independently observed beneath the feet in the nearest frozen reference.
  return referenceDebris && specks.length >= 5 ||
    specks.some(a => specks.filter(b => Math.abs(b.x-a.x) <= w*0.14 && Math.abs(b.y-a.y) <= w*0.08).length >= 5);
}
function groupRemnants(points: Uint8Array, w: number, h: number, floor: number): TransientRemnant[] {
  const step = Math.max(3, Math.round(w / 44)), cols = Math.ceil(w / step), rows = Math.ceil(h / step);
  const result: TransientRemnant[] = [];
  for (const lower of [false, true]) {
    const buckets = new Map<number, number[]>();
    for (let y = 0; y < h; y++) {
      if ((y >= floor) !== lower)
        continue;
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (!points[i])
          continue;
        const key = Math.floor(y / step) * cols + Math.floor(x / step);
        let list = buckets.get(key);
        if (!list) {
          list = [];
          buckets.set(key, list);
        }
        list.push(i);
      }
    }
    while (buckets.size) {
      const start = buckets.keys().next().value!;
      const cluster = [start], pixels: number[] = [];
      for (let k = 0; k < cluster.length; k++) {
        const key = cluster[k]!, list = buckets.get(key);
        if (!list)
          continue;
        buckets.delete(key);
        for (const p of list)
          pixels.push(p);
        const bx = key % cols, by = Math.floor(key / cols);
        for (let y = Math.max(0, by - 1); y <= Math.min(rows - 1, by + 1); y++)
          for (let x = Math.max(0, bx - 1); x <= Math.min(cols - 1, bx + 1); x++) {
            if (buckets.has(y * cols + x))
              cluster.push(y * cols + x);
          }
      }
      if (pixels.length < Math.max(8, w * 0.06))
        continue;
      let x0 = w, y0 = h, x1 = 0, y1 = 0;
      for (const i of pixels) {
        const x = i % w, y = Math.floor(i / w);
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
      }
      const width = x1 - x0 + 1, height = y1 - y0 + 1;
      if (width < 4 || height < 3 || width * height < 24)
        continue;
      result.push({ kind: lower ? "reflection" : "background-remnant", box: { x: x0, y: y0, width, height } });
    }
  }
  return result;
}
/** Compare only near-stationary views in either direction, including the opening and ending.
 * A remnant must replace smooth exterior in another frame while the retained product aligns. */
export function findTransientRemnants(frames: PoseFrame[], index: number, w: number, h: number, horizon: number, previous: TransientRemnant[] = [], referenceDebris = false): TransientRemnant[] {
  const current = frames[index]!, points = new Uint8Array(w * h);
  if (current.satelliteCount < 5 && !previous.length)
    return [];
  let used = 0, comparisonBottom = current.bottom;
  for (let j = Math.max(0, index - horizon); j <= Math.min(frames.length - 1, index + horizon); j++) {
    const other = frames[j]!;
    if (j === index || !samePose(current, other, w))
      continue;
    const pair = new Uint8Array(w * h);
    for (let y = Math.max(2, Math.min(current.top, other.top) - 1); y < h - 2; y++)
      for (let x = 2; x < w - 2; x++) {
        const i = y * w + x;
        if (current.outside[i] || !other.outside[i])
          continue;
        if (!other.outside[i - 2] || !other.outside[i + 2] || !other.outside[i - 2 * w] || !other.outside[i + 2 * w])
          continue;
        const p = 3 * i;
        const darkening = Math.max(other.rgb[p]! - current.rgb[p]!, other.rgb[p + 1]! - current.rgb[p + 1]!, other.rgb[p + 2]! - current.rgb[p + 2]!);
        if (darkening < 34)
          continue;
        const radius = Math.max(3, Math.round(w * 0.035));
        let movingEdge = false;
        for (let yy = Math.max(0, y - radius); yy <= Math.min(h - 1, y + radius) && !movingEdge; yy += 2) {
          for (let xx = Math.max(0, x - radius); xx <= Math.min(w - 1, x + radius); xx += 2) {
            const q = (yy * w + xx) * 3;
            if (other.outside[q / 3])
              continue;
            if (rgbDifference(other.rgb,q,current.rgb,p) < 30) {
              movingEdge = true;
              break;
            }
          }
        }
        if (!movingEdge) {
          const red = current.rgb[p]!, green = current.rgb[p + 1]!, blue = current.rgb[p + 2]!;
          pair[i] = Math.max(red, green, blue) - Math.min(red, green, blue) < 35 && Math.min(red, green, blue) < 155 ? 2 : 1;
        }
      }
    if (!containsSpeckField(pair, current.satellite, w, h, referenceDebris)) {
      if (!previous.length || index === 0)
        continue;
      const last = frames[index - 1]!;
      const stable = new Uint8Array(pair.length);
      for (const { box } of previous) {
        for (let y = box.y; y < box.y + box.height; y++)
          for (let x = box.x; x < box.x + box.width; x++) {
            const i = y * w + x, p = 3 * i;
            if (pair[i] && !last.outside[i] && rgbDifference(current.rgb,p,last.rgb,p) < 25)
              stable[i] = 1;
          }
      }
      if (!stable.some(Boolean))
        continue;
      pair.set(stable);
    }
    used++;
    comparisonBottom = Math.min(comparisonBottom, other.bottom);
    for (let i = 0; i < points.length; i++)
      if (pair[i])
        points[i] = 1;
  }
  if (!used)
    return [];
  const floor = Math.round(comparisonBottom - 0.20 * (comparisonBottom - current.top));
  return groupRemnants(points, w, h, floor);
}
