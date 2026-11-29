// Coordinates are half-open rectangles in the original video raster, frames are zero-based.
export function expandFrameLabels(clip, width, height) {
  const labels = [];
  for (const range of clip.frames) {
    if (range.first !== labels.length || !Number.isInteger(range.last) || range.last < range.first ||
        range.last >= clip.frameCount || !["good", "defect", "uncertain"].includes(range.verdict)) {
      throw new Error("Incomplete or overlapping frame labels in " + clip.name);
    }
    const issues = range.issues ?? [];
    if ((range.verdict === "defect" && !issues.length) || (range.verdict === "good" && issues.length)) {
      throw new Error("Inconsistent visual verdict in " + clip.name);
    }
    for (const issue of issues) {
      const [x0, y0, x1, y1] = issue.box;
      if (typeof issue.kind !== "string" || !issue.kind || !issue.box.every(Number.isInteger) ||
          issue.box.length !== 4 || x0 < 0 || y0 < 0 || x1 > width || y1 > height || x1 <= x0 || y1 <= y0) {
        throw new Error("Invalid annotated region in " + clip.name);
      }
    }
    while (labels.length <= range.last) labels.push({ verdict: range.verdict, issues, note: range.note ?? "" });
  }
  if (labels.length !== clip.frameCount) throw new Error("Missing final frame labels in " + clip.name);
  return labels;
}

function overlapScore(a, b) {
  const overlap = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
    Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const area = box => (box[2] - box[0]) * (box[3] - box[1]);
  const small = Math.min(area(a), area(b)), large = Math.max(area(a), area(b));
  const iou = overlap / (small + large - overlap);
  // Allow hand-drawn boxes to include several small dots, but never match a whole-frame alarm
  // to a tiny foot defect just because it lies somewhere inside the alarm.
  return iou >= 0.12 || (overlap >= 0.5 * small && large <= 10 * small) ? iou : 0;
}

export function compareFrame(label, findings) {
  if (label.verdict === "uncertain") return { outcome: "uncertain", missed: [], extra: [] };
  const options = label.issues.map(expected => findings.map((actual, i) =>
    ({ i, score: expected.kind === actual.kind ? overlapScore(expected.box, actual.box) : 0 }))
    .filter(match => match.score > 0).sort((a, b) => b.score - a.score));
  const owners = new Map();
  function assign(index, visited) {
    for (const { i } of options[index]) {
      if (visited.has(i)) continue;
      visited.add(i);
      if (!owners.has(i) || assign(owners.get(i), visited)) {
        owners.set(i, index);
        return true;
      }
    }
    return false;
  }
  const missed = label.issues.filter((_, i) => !assign(i, new Set())).map(issue => issue.kind);
  const extra = findings.filter((_, i) => !owners.has(i)).map(issue => issue.kind);
  let outcome;
  if (label.verdict === "good") outcome = extra.length ? "falseAlarm" : "clear";
  else if (!owners.size) outcome = "miss";
  else outcome = missed.length ? "partial" : "hit";
  return { outcome, missed, extra };
}
