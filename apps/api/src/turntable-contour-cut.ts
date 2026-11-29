// A minimum cut places the outline between fixed foreground and background. Neighbouring
// pixels of similar colour are expensive to separate, including across a shaded limb.
export function cutPhotoContour(rgb: Uint8Array, width: number, core: Uint8Array, band: Uint8Array, vote: Float32Array): Uint8Array {
  const n = core.length, nodes = new Int32Array(n).fill(-1);
  let count = 2;
  for (let i = 0; i < n; i++) if (band[i] && !core[i]) nodes[i] = count++;
  const head = new Int32Array(count).fill(-1);
  const to: number[] = [], next: number[] = [], capacity: number[] = [];
  const source = 0, sink = 1;
  function link(a: number, b: number, forward: number, reverse: number) {
    const k = to.length;
    to.push(b, a);
    capacity.push(forward, reverse);
    next.push(head[a]!, head[b]!);
    head[a] = k;
    head[b] = k + 1;
  }
  for (let i = 0; i < n; i++) {
    const node = nodes[i]!;
    if (node < 0) continue;
    let fg = Math.max(0, vote[i]!), bg = Math.max(0, -vote[i]!);
    const x = i % width;
    for (const j of [x ? i - 1 : -1, x < width - 1 ? i + 1 : -1, i - width, i + width]) {
      if (j < 0 || j >= n || (nodes[j]! >= 0 && j < i)) continue;
      let change = 0;
      for (let c = 0; c < 3; c++) change = Math.max(change, Math.abs(rgb[i * 3 + c]! - rgb[j * 3 + c]!));
      const weight = 0.7 + 36 / (1 + (change / 9) ** 2);
      if (nodes[j]! >= 0) link(node, nodes[j]!, weight, weight);
      else if (core[j]) fg += weight;
      else bg += weight;
    }
    if (fg > 0) link(source, node, fg, 0);
    if (bg > 0) link(node, sink, bg, 0);
  }
  const level = new Int32Array(count), cursor = new Int32Array(count), queue = new Int32Array(count);
  function buildLevels() {
    level.fill(-1);
    level[source] = 0;
    queue[0] = source;
    let end = 1;
    for (let k = 0; k < end; k++) {
      const v = queue[k]!;
      for (let e = head[v]!; e >= 0; e = next[e]!) {
        const u = to[e]!;
        if (capacity[e]! > 1e-5 && level[u] === -1) {
          level[u] = level[v]! + 1;
          queue[end++] = u;
        }
      }
    }
    return level[sink]! >= 0;
  }
  const path = new Int32Array(count);
  function augment(): boolean {
    let v = source, depth = 0;
    while (v !== sink) {
      const e = cursor[v]!;
      if (e < 0) {
        if (!depth) return false;
        const previous = path[--depth]!;
        v = to[previous ^ 1]!;
        cursor[v] = next[previous]!;
      } else if (level[to[e]!] === level[v]! + 1 && capacity[e]! > 1e-5) {
        path[depth++] = e;
        v = to[e]!;
      } else {
        cursor[v] = next[e]!;
      }
    }
    let flow = Infinity;
    for (let k = 0; k < depth; k++) flow = Math.min(flow, capacity[path[k]!]!);
    for (let k = 0; k < depth; k++) {
      const e = path[k]!;
      capacity[e] = capacity[e]! - flow;
      capacity[e ^ 1] = capacity[e ^ 1]! + flow;
    }
    return true;
  }
  while (buildLevels()) {
    cursor.set(head);
    while (augment()) { /* Exhaust this level graph. */ }
  }
  return Uint8Array.from(core, (on, i) => Number(on || (nodes[i]! >= 0 && level[nodes[i]!]! >= 0)));
}
