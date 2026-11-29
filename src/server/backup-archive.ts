import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGzip, gunzip } from "node:zlib";
import { BACKUP_JSON_LIMIT, BACKUP_UPLOAD_LIMIT } from "@/lib/backup-format";
import { readBodyBytes } from "./api";
import { AppError } from "./errors";

const decompress = promisify(gunzip);

const backupState = globalThis as typeof globalThis & {
  interviewActiveBackupUsers?: Set<string>;
};

export async function withBackupOperation<T>(
  userId: string,
  action: () => Promise<T>,
) {
  const activeUsers = (backupState.interviewActiveBackupUsers ??= new Set());
  if (activeUsers.has(userId)) {
    throw new AppError(429, "当前账号已有备份操作正在处理，请稍候。");
  }
  if (activeUsers.size >= 2) {
    throw new AppError(429, "当前备份任务较多，请稍后重试。");
  }
  activeUsers.add(userId);
  try {
    return await action();
  } finally {
    activeUsers.delete(userId);
  }
}

export async function readBackupPayload(request: Request): Promise<unknown> {
  let bytes = await readBodyBytes(
    request,
    BACKUP_UPLOAD_LIMIT,
    "备份文件超过 20 MiB 的上传上限。",
  );
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try {
      bytes = await decompress(bytes, { maxOutputLength: BACKUP_JSON_LIMIT });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
        throw new AppError(413, "备份解压后超过 64 MiB 的恢复上限。");
      }
      throw new AppError(400, "备份压缩包无法解压，请确认文件完整。");
    }
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new AppError(400, "备份内容无法解析，请确认文件完整。");
  }
}

function* boundedJson(
  parts: Iterable<string>,
  compressed: boolean,
): Generator<Buffer> {
  let size = 0;
  for (const part of parts) {
    const bytes = Buffer.from(part);
    size += bytes.length;
    if (size > (compressed ? BACKUP_JSON_LIMIT : BACKUP_UPLOAD_LIMIT)) {
      throw new AppError(
        413,
        compressed
          ? "个人备份超过 64 MiB 的恢复上限，请使用部署端数据库备份。"
          : "JSON 备份超过 20 MiB，请使用压缩备份导出。",
      );
    }
    yield bytes;
  }
}

export async function encodeBackup(
  parts: Iterable<string>,
  compressed: boolean,
  signal: AbortSignal,
) {
  const input = boundedJson(parts, compressed);
  if (!compressed) return Buffer.concat([...input]);

  const chunks: Buffer[] = [];
  let size = 0;
  await pipeline(
    Readable.from(input),
    createGzip(),
    new Writable({
      write(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > BACKUP_UPLOAD_LIMIT) {
          callback(
            new AppError(
              413,
              "压缩备份超过 20 MiB 的上传上限，请使用部署端数据库备份。",
            ),
          );
          return;
        }
        chunks.push(chunk);
        callback();
      },
    }),
    { signal },
  );
  // Check both sizes before sending a downloadable file.
  return Buffer.concat(chunks, size);
}
