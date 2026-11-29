import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

function encode(ffmpeg, data, format, width, height, outputOptions) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin", "-y",
      "-f", "rawvideo", "-pixel_format", format, "-video_size", width + "x" + height,
      "-i", "pipe:0", ...outputOptions], { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error("REVIEW_ENCODE_FAILED")));
    child.stdin.on("error", reject);
    child.stdin.end(data);
  });
}

// All panels retain the original field of view. Up to rounding, the only difference
// between the two white composites is the original versus returned gray alpha.
export async function stageReview(ffmpeg, root, entry, width, height, rgb, oldMask, newMask, digest) {
  const folder = `${entry.set}-${entry.role}/${digest}`;
  const target = join(root, folder);
  await mkdir(target, { recursive: true });
  const rowWidth = width * 3, panelStride = width * 3, half = rowWidth * height * 3;
  const sheet = Buffer.allocUnsafe(rowWidth * height * 2 * 3);
  for (let y = 0, p = 0; y < height; y++) {
    for (let x = 0; x < width; x++, p++) {
      const base = (y * rowWidth + x) * 3, delta = newMask[p] - oldMask[p];
      for (let c = 0; c < 3; c++) {
        const ch = rgb[p * 3 + c];
        sheet[base + c] = ch;
        sheet[base + panelStride + c] = 255 - Math.round((255 - ch) * oldMask[p] / 255);
        sheet[base + panelStride * 2 + c] = 255 - Math.round((255 - ch) * newMask[p] / 255);
        const tint = delta > 0 ? (c === 1 ? 255 : 0) : (c === 1 ? 0 : 255);
        sheet[half + base + c] = !delta ? Math.round(0.6 * ch) : Math.round(0.2 * ch + 0.8 * tint);
        sheet[half + base + panelStride + c] = oldMask[p];
        sheet[half + base + panelStride * 2 + c] = newMask[p];
      }
    }
  }
  await encode(ffmpeg, sheet, "rgb24", width * 3, height * 2, [
    "-frames:v", "1", "-update", "1", join(target, "comparison.png"),
    "-vf", "scale=1200:-2:flags=lanczos", "-frames:v", "1", "-q:v", "2", "-update", "1", join(target, "preview.jpg"),
    "-vf", `crop=${width}:${height}:${width * 2}:0`, "-frames:v", "1", "-update", "1", join(target, "after-white.png"),
  ]);
  await encode(ffmpeg, newMask, "gray", width, height, ["-frames:v", "1", "-update", "1", join(target, "after-mask.png")]);
  return folder;
}

export async function writeReviewIndex(root, rows) {
  if (!rows.length) return;
  // Case aliases and review notes originate from the repository's static reviewed manifest.
  await writeFile(join(root, "results.json"), JSON.stringify(rows.map(({ entry, folder, changed, visual, finalQuality, matchedReview }) => ({
    group: entry.set, role: entry.role, before: entry.expected, changedPixels: changed,
    visual, review: matchedReview?.note, gate: finalQuality.defective ? "block" : "allow",
    mask: folder + "/after-mask.png", white: folder + "/after-white.png", comparison: folder + "/comparison.png",
  })), null, 2));
  const panels = rows.map(({ entry, folder, matchedReview }) =>
    `<section><h2>${entry.set} / ${entry.role}</h2><p>修前：${entry.note}。${matchedReview ? "复核：" + matchedReview.note + "。" : ""}</p><a href="${folder}/comparison.png"><img loading="lazy" src="${folder}/preview.jpg" alt="六幅对照"></a><p><a href="${folder}/comparison.png">原尺寸对照</a> · <a href="${folder}/after-white.png">原尺寸白底商品图</a> · <a href="${folder}/after-mask.png">本次输出蒙版</a></p></section>`
  ).join("\n");
  await writeFile(join(root, "index.html"), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>转台蒙版离线复核</title>
<style>body{max-width:1200px;margin:2rem auto;font:16px/1.5 sans-serif;background:#fafafa;color:#151515}img{width:100%;height:auto}section{margin:2.5rem 0}</style>
<h1>转台蒙版离线复核</h1><p>上排从左到右为原图、修前白底、修后白底。下排为改动分布、修前蒙版、修后蒙版。绿色表示新增前景，洋红色表示移除前景。点图可查看原始分辨率。</p>${panels}</html>`);
}
