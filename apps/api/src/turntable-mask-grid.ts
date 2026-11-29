export function integral(values: Float32Array, w: number, h: number): Float64Array {
  const stride = w + 1;
  const sums = new Float64Array(stride * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    for (let x = 0; x < w; x++) {
      rowSum += values[y * w + x]!;
      sums[(y + 1) * stride + x + 1] = sums[y * stride + x + 1]! + rowSum;
    }
  }
  return sums;
}

export function mean(sums: Float64Array, w: number, h: number, x: number, y: number, r: number): number {
  const x0 = Math.max(0, x - r), y0 = Math.max(0, y - r);
  const x1 = Math.min(w, x + r + 1), y1 = Math.min(h, y + r + 1);
  const stride = w + 1;
  const sum = sums[y1 * stride + x1]! - sums[y1 * stride + x0]! - sums[y0 * stride + x1]! + sums[y0 * stride + x0]!;
  return sum / ((x1 - x0) * (y1 - y0));
}

export function labelCores(core: Uint8Array, w: number): { labels: Int32Array; main: number; area: number } {
  const labels = new Int32Array(core.length);
  const queue = new Int32Array(core.length);
  let count = 0, main = 0, area = 0;
  for (let start = 0; start < core.length; start++) {
    if (!core[start] || labels[start]) continue;
    const label = ++count;
    let size = 1;
    queue[0] = start;
    labels[start] = label;
    for (let index = 0; index < size; index++) {
      const i = queue[index]!;
      for (const neighbor of [i - w, i + w, i % w === 0 ? -1 : i - 1, i % w === w - 1 ? -1 : i + 1]) {
        if (core[neighbor] && !labels[neighbor]) {
          labels[neighbor] = label;
          queue[size++] = neighbor;
        }
      }
    }
    if (size > area) { area = size; main = label; }
  }
  return { labels, main, area };
}

// Approximate shortest paths weighted by edges in the source photograph.
// The two seed maps compete in ambiguous regions. Uniform colors propagate cheaply.
export function propagate(d: Float32Array, dx: Float32Array, dy: Float32Array, w: number, h: number): void {
  for (let pass = 0; pass < 4; pass++) {
    for (let i = 0; i < d.length; i++) {
      if (i % w) d[i] = Math.min(d[i]!, d[i - 1]! + dx[i]!);
      if (i >= w) d[i] = Math.min(d[i]!, d[i - w]! + dy[i]!);
    }
    for (let i = d.length - 1; i >= 0; i--) {
      if (i % w < w - 1) d[i] = Math.min(d[i]!, d[i + 1]! + dx[i + 1]!);
      if (i < (h - 1) * w) d[i] = Math.min(d[i]!, d[i + w]! + dy[i + w]!);
    }
  }
}
