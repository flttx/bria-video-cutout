import type { FastifyReply, FastifyRequest } from "fastify";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { AppError } from "./errors.js";

export function assertOwner(owner: string | undefined, principal: string): void {
  if (owner && owner !== principal) {
    throw new AppError("NOT_FOUND", "未找到本地记录。", 404);
  }
}

export async function sendRangeFile(
  request: FastifyRequest,
  reply: FastifyReply,
  file: string,
  contentType: string,
  disposition?: string,
) {
  const size = (await stat(file)).size;
  reply.type(contentType).header("Accept-Ranges", "bytes");
  if (disposition) reply.header("Content-Disposition", disposition);
  let start = 0;
  let end = size - 1;
  if (request.headers.range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
    if (!match || (!match[1] && !match[2])) {
      return reply.code(416).header("Content-Range", `bytes */${size}`).send();
    }
    if (!match[1]) start = Math.max(0, size - Number(match[2]));
    else {
      start = Number(match[1]);
      if (match[2]) end = Math.min(size - 1, Number(match[2]));
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
      return reply.code(416).header("Content-Range", `bytes */${size}`).send();
    }
    reply.code(206).header("Content-Range", `bytes ${start}-${end}/${size}`);
  }
  return reply.header("Content-Length", end - start + 1).send(createReadStream(file, { start, end }));
}
