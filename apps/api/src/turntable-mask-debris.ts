import type { PixelBox } from "./turntable-filter.js";

// Three samples per axis preserve small islands without locking to a stripe's phase.
function sampleOffsets(origin: number, length: number, cells: number): Int32Array {
  return Int32Array.from({ length: cells * 3 }, (_, i) => origin + Math.floor((i + 0.5) * length / (cells * 3)));
}

/** Detect scattered or striped reflections extending below an otherwise solid product. */
export function inspectMaskDebris(bits: Uint8Array, width: number, height: number, pixelBox: PixelBox): boolean {
  const box = pixelBox;
  if (box.width < 12 || box.height < 16 || bits.length !== width * height ||
      box.x < 0 || box.y < 0 || box.x + box.width > width || box.y + box.height > height) return false;

  const scale = Math.min(1, 256 / Math.max(box.width, box.height));
  const w = Math.round(box.width * scale);
  const h = Math.round(box.height * scale);
  if (w < 12 || h < 16) return false;
  const xs = sampleOffsets(box.x, box.width, w);
  const ys = sampleOffsets(box.y, box.height, h);
  const grid = new Uint8Array(w * h);
  const rowArea = new Uint16Array(h);
  const rowRuns = new Uint16Array(h);
  const fragmentedEntries = new Uint16Array(w);
  let area = 0;
  let fragmentedRows = 0;
  let previousLeft = w;
  let previousRight = -1;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    let count = 0;
    let runs = 0;
    let first = -1, second = w, penultimate = -1, last = -1;
    for (let x = 0; x < w; x++) {
      let votes = 0;
      for (let j = 0; j < 3; j++) {
        const offset = ys[y * 3 + j]! * width;
        for (let k = 0; k < 3; k++) votes += bits[offset + xs[x * 3 + k]!]!;
      }
      if (votes < 5) continue;
      grid[row + x] = 1;
      if (last < 0 || last < x - 1) runs++;
      if (count === 0) first = x;
      if (count === 1) second = x;
      penultimate = last;
      last = x;
      count++;
    }
    area += count;
    rowArea[y] = count;
    rowRuns[y] = runs;

    if (y < Math.floor(h * 0.60)) continue;
    // The external contour ignores enclosed holes, the gap between feet, and isolated edge pixels.
    if (runs >= 4 && count < 0.8 * (last - first + 1)) {
      fragmentedRows++;
      for (let x = second; x <= penultimate; x++) {
        if (x < previousLeft || x > previousRight) fragmentedEntries[x] = fragmentedEntries[x]! + 1;
      }
    }
    previousLeft = second;
    previousRight = penultimate;
  }

  // An attached reflection can contain substantial foreground. Require both a repeatedly broken
  // outline across its width and sparse, fragmented rows. Solid stepped or ribbed bases lack the latter.
  const brokenColumns = fragmentedEntries.reduce((n, entries) => n + Number(entries >= 3), 0);
  if (fragmentedRows >= Math.max(4, h * 0.02) && brokenColumns >= Math.max(4, w * 0.12)) return true;

  // A detached reflection can be less than 1% of the foreground yet stretch the bounding box.
  // Long solid feet or a small number of separate parts don't repeatedly break along both axes.
  let tail = 0;
  let accumulated = 0;
  while (tail < h && accumulated < area * 0.99) accumulated += rowArea[tail++]!;
  if (h - tail < Math.max(5, h * 0.10)) return false;
  let left = w, right = -1, bottom = tail - 1;
  let splitRows = 0;
  const tailRuns = new Uint16Array(w);
  for (let y = tail; y < h; y++) {
    if (rowRuns[y]! >= 2) splitRows++;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!grid[i]) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      bottom = y;
      if (y === tail || !grid[i - w]) tailRuns[x] = tailRuns[x]! + 1;
    }
  }
  const span = right - left + 1;
  const depth = bottom - tail + 1;
  const tailArea = area - accumulated;
  const splitColumns = tailRuns.reduce((n, runs) => n + Number(runs >= 2), 0);
  return depth >= h * 0.10 && span >= w * 0.20 && tailArea >= 12 &&
    tailArea < 0.12 * span * depth && splitRows >= 4 && splitColumns >= Math.max(3, w * 0.025);
}
