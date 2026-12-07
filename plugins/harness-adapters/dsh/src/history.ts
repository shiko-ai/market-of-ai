import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import * as zlib from "node:zlib";
import {
  invalidArgument, unavailable,
  type HarnessEnvironmentSpec, type HarnessListNativeSessionsOptions, type HarnessNativeSessionSummary, type HarnessReadHistoryOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { isPathWithin } from "@vortex-of-ai/ai-tide-core";
import { checkNativeSessionId, pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import { asRecord, asString, DSH_TARGET_ID, dshEnv, nativeDshHome } from "./shared.js";
import { dateTime, mapDshSessionEvents } from "./transcript.js";

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const MAX_DECODED_BYTES = 32 * 1024 * 1024;

export function dshSessionId(value: unknown): string {
  const id = checkNativeSessionId(value);
  if (id.startsWith("-")) throw invalidArgument("Invalid DeepSeek Harness session ID.");
  return id;
}

export function decodeZstdJsonl(buffer: Buffer, maxFrames?: number): unknown[] {
  const decompress = (zlib as typeof zlib & { zstdDecompressSync?: (buf: Buffer) => Buffer }).zstdDecompressSync;
  if (typeof decompress !== "function") {
    throw unavailable("Compressed DeepSeek Harness history requires Node.js 22.15 or newer.");
  }
  const offsets: number[] = [];
  for (let pos = 0; pos < buffer.length;) {
    const idx = buffer.indexOf(ZSTD_MAGIC, pos);
    if (idx === -1) break;
    offsets.push(idx);
    if (maxFrames !== undefined && offsets.length > maxFrames) break;
    pos = idx + 4;
  }

  const events: unknown[] = [];
  let totalBytes = 0;
  const count = maxFrames !== undefined ? Math.min(offsets.length, maxFrames) : offsets.length;
  for (let i = 0; i < count; i++) {
    const start = offsets[i];
    const end = i + 1 < offsets.length ? offsets[i + 1] : buffer.length;
    let chunk: Buffer;
    try {
      chunk = decompress(buffer.subarray(start, end));
    } catch {
      continue;
    }
    totalBytes += chunk.length;
    if (totalBytes > MAX_DECODED_BYTES) {
      throw unavailable("DeepSeek Harness session log exceeded 32 MiB.");
    }
    for (const line of chunk.toString("utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        events.push(JSON.parse(trimmed));
      } catch {
        // Ignore malformed trailing lines from interrupted writes.
      }
    }
  }
  return events;
}

async function readSessionLogFile(sessionDir: string): Promise<{ path: string; events: unknown[]; mtimeIso?: string } | null> {
  const entries = await readdir(sessionDir).catch(() => []);
  const zstdFile = entries
    .filter((name) => /^session\.v\d+\.jsonl\.zstd$/.test(name))
    .sort()
    .at(-1);
  if (zstdFile) {
    const full = join(sessionDir, zstdFile);
    const [buf, info] = await Promise.all([readFile(full), stat(full)]);
    return { path: full, events: decodeZstdJsonl(buf), mtimeIso: info.mtime.toISOString() };
  }
  const plainFile = entries
    .filter((name) => /^session(?:\.v\d+)?\.jsonl$/.test(name))
    .sort()
    .at(-1);
  if (plainFile) {
    const full = join(sessionDir, plainFile);
    const [text, info] = await Promise.all([readFile(full, "utf8"), stat(full)]);
    const events: unknown[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try { events.push(JSON.parse(trimmed)); } catch {}
    }
    return { path: full, events, mtimeIso: info.mtime.toISOString() };
  }
  return null;
}

async function readSessionHeader(sessionDir: string): Promise<{ id: string; cwd?: string; createdAt?: string; updatedAt?: string } | null> {
  const entries = await readdir(sessionDir).catch(() => []);
  const zstdFile = entries
    .filter((name) => /^session\.v\d+\.jsonl\.zstd$/.test(name))
    .sort()
    .at(-1);
  if (zstdFile) {
    const full = join(sessionDir, zstdFile);
    const [buf, info] = await Promise.all([readFile(full), stat(full)]);
    const first = asRecord(decodeZstdJsonl(buf, 1)[0]);
    const id = asString(first?.id);
    if (!id) return null;
    return {
      id,
      cwd: asString(first?.cwd) ?? undefined,
      createdAt: dateTime(first?.createdAt),
      updatedAt: info.mtime.toISOString(),
    };
  }
  const plainFile = entries
    .filter((name) => /^session(?:\.v\d+)?\.jsonl$/.test(name))
    .sort()
    .at(-1);
  if (plainFile) {
    const full = join(sessionDir, plainFile);
    const [text, info] = await Promise.all([readFile(full, "utf8"), stat(full)]);
    const firstLine = text.split("\n").find((l) => l.trim().length > 0);
    if (!firstLine) return null;
    try {
      const first = asRecord(JSON.parse(firstLine));
      const id = asString(first?.id);
      if (!id) return null;
      return {
        id,
        cwd: asString(first?.cwd) ?? undefined,
        createdAt: dateTime(first?.createdAt),
        updatedAt: info.mtime.toISOString(),
      };
    } catch {
      return null;
    }
  }
  return null;
}

export function sessionsRoot(options: { environment?: HarnessReadHistoryOptions["environment"] }): string {
  const env = dshEnv(options.environment);
  return join(env.DSH_HOME ?? nativeDshHome(), "sessions");
}

async function findSessionDir(root: string, sessionId: string, regularOnly = false): Promise<string | null> {
  const targetNames = new Set([sessionId, `session-${sessionId}`]);
  for (const ws of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (regularOnly && !ws.isDirectory()) continue;
    const wsDir = join(root, ws.name);
    const children = await readdir(wsDir, { withFileTypes: true }).catch(() => []);
    for (const child of children) {
      if (targetNames.has(child.name) && (!regularOnly || child.isDirectory())) return join(wsDir, child.name);
    }
  }
  return null;
}

export async function findDshSessionFile(environment: HarnessEnvironmentSpec | undefined, nativeSessionId: string): Promise<string | null> {
  const root = sessionsRoot({ environment });
  if (!(await lstat(root).catch(() => undefined))?.isDirectory()) return null;
  const dir = await findSessionDir(root, dshSessionId(nativeSessionId), true);
  if (!dir) return null;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const logs = entries.flatMap(entry => {
    if (!entry.isFile()) return [];
    const compressed = /^session(?:\.v(\d+))?\.jsonl\.zstd$/.exec(entry.name);
    const match = compressed ?? /^session(?:\.v(\d+))?\.jsonl$/.exec(entry.name);
    return match ? [{ name: entry.name, version: Number(match[1] ?? 0), compressed: Boolean(compressed) }] : [];
  });
  const latest = logs.sort((a, b) => b.version - a.version || Number(a.compressed) - Number(b.compressed))[0];
  if (!latest) return null;
  const path = join(dir, latest.name);
  return (await lstat(path).catch(() => undefined))?.isFile() ? path : null;
}

export async function readDshHistory(options: HarnessReadHistoryOptions) {
  const id = dshSessionId(options.nativeSessionId);
  const root = sessionsRoot(options);
  const dir = await findSessionDir(root, id);
  if (!dir) throw unavailable(`DeepSeek Harness session "${id}" was not found.`);
  const log = await readSessionLogFile(dir);
  if (!log) throw unavailable(`DeepSeek Harness session "${id}" has no readable log.`);
  return pageHistory(mapDshSessionEvents(log.events), options);
}

export async function listDshSessions(options: HarnessListNativeSessionsOptions): Promise<HarnessNativeSessionSummary[]> {
  const limit = options.limit ?? 50;
  if (limit <= 0) return [];
  const root = sessionsRoot(options);
  const requested = options.cwd ? resolve(options.cwd) : undefined;
  const roots = requested ? [requested, await realpath(requested).catch(() => requested)] : [];

  const results: HarnessNativeSessionSummary[] = [];
  const workspaces = await readdir(root).catch(() => []);
  for (const ws of workspaces) {
    const wsDir = join(root, ws);
    const children = await readdir(wsDir).catch(() => []);
    for (const child of children) {
      if (!child.startsWith("session-")) continue;
      const header = await readSessionHeader(join(wsDir, child)).catch(() => null);
      if (!header) continue;
      if (roots.length && (!header.cwd || !isAbsolute(header.cwd) || !roots.some((r) => isPathWithin(r, header.cwd!)))) {
        continue;
      }
      results.push({
        targetId: DSH_TARGET_ID,
        nativeSessionId: header.id,
        cwd: header.cwd,
        createdAt: header.createdAt,
        updatedAt: header.updatedAt,
      });
    }
  }

  results.sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""));
  return results.slice(0, limit);
}
