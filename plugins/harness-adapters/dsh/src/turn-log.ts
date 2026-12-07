import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import type { HarnessReadHistoryOptions } from "@vortex-of-ai/ai-law-contracts";
import { isPathWithin } from "@vortex-of-ai/ai-tide-core";
import { dshSessionId, sessionsRoot } from "./history.js";
import { asRecord } from "./shared.js";

const MAX_LOG_BYTES = 32 * 1024 * 1024;
const V4_LOG = "session.v4.jsonl.zstd";

export interface DshLogEvent {
  type: string;
  seq: number;
  data: Record<string, unknown>;
}

interface Snapshot {
  bytes: Buffer;
  dev: number;
  ino: number;
}

export interface DshPriorEvents {
  lastBoundary?: DshLogEvent;
  assistantIds: ReadonlySet<unknown>;
  toolIds: ReadonlySet<unknown>;
}

export interface DshLogBaseline {
  size: number;
  digest: string;
  eventCount: number;
  prior: DshPriorEvents;
  dev: number;
  ino: number;
}

// Node's Zstandard decoder stops at the first frame. Read frame and block lengths
// per RFC 8878 so a magic sequence inside a block cannot split the transcript.
function frameEnd(bytes: Buffer, start: number): number {
  if (bytes.readUInt32LE(start) !== 0xfd2fb528) throw new Error("Invalid Zstandard frame");
  const descriptor = bytes.readUInt8(start + 4);
  const singleSegment = (descriptor & 0x20) !== 0;
  const sizeFlag = descriptor >> 6;
  const contentSizeBytes = sizeFlag === 0 ? Number(singleSegment) : 1 << sizeFlag;
  const dictionaryIdBytes = [0, 1, 2, 4][descriptor & 3];
  let offset = start + 5 + Number(!singleSegment) + dictionaryIdBytes + contentSizeBytes;
  let lastBlock = false;
  while (!lastBlock) {
    const block = bytes.readUIntLE(offset, 3);
    const type = (block >> 1) & 3;
    if (type === 3) throw new Error("Invalid Zstandard block");
    offset += 3 + (type === 1 ? 1 : block >> 3);
    lastBlock = (block & 1) !== 0;
  }
  if (descriptor & 4) offset += 4;
  if (offset > bytes.length) throw new Error("Incomplete Zstandard frame");
  return offset;
}

export function decompressDshLines(bytes: Buffer): string[] {
  const frames: Buffer[] = [];
  let remaining = MAX_LOG_BYTES;
  for (let start = 0; start < bytes.length;) {
    const end = frameEnd(bytes, start);
    if (!remaining) throw new Error("DeepSeek Harness log exceeded the decode limit");
    const frame = zstdDecompressSync(bytes.subarray(start, end), { maxOutputLength: remaining });
    remaining -= frame.length;
    frames.push(frame);
    start = end;
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(frames));
  if (!text.endsWith("\n")) throw new Error("Incomplete DeepSeek Harness log");
  return text.slice(0, -1).split("\n");
}

function decodeSession(bytes: Buffer, sessionId: string): DshLogEvent[] {
  const [header, ...rows] = decompressDshLines(bytes);
  const session = asRecord(JSON.parse(header));
  if (session?.type !== "session" || session.version !== 4 || session.id !== sessionId) {
    throw new Error("DeepSeek Harness log identity does not match");
  }
  return decodeEvents(rows, 0);
}

function decodeEvents(rows: string[], start: number): DshLogEvent[] {
  return rows.map((row, index) => {
    const seq = start + index;
    const event = asRecord(JSON.parse(row));
    if (event?.seq !== seq || typeof event.type !== "string") throw new Error("Invalid DeepSeek Harness event sequence");
    return { seq, type: event.type, data: asRecord(event.data) ?? {} };
  });
}

async function locate(root: string, id: string): Promise<string | null> {
  const info = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return null;
  if (!info.isDirectory()) throw new Error("Invalid DeepSeek Harness sessions directory");
  const canonical = await realpath(root);
  const matches: string[] = [];
  for (const workspace of await readdir(canonical, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue;
    const dir = join(canonical, workspace.name);
    for (const session of await readdir(dir, { withFileTypes: true })) {
      if (session.name !== id && session.name !== `session-${id}`) continue;
      if (!session.isDirectory()) throw new Error("Invalid DeepSeek Harness session directory");
      matches.push(join(dir, session.name));
    }
  }
  if (!matches.length) return null;
  if (matches.length !== 1) throw new Error("Ambiguous DeepSeek Harness log");
  const file = join(matches[0], V4_LOG);
  const resolved = await realpath(file);
  if (resolved !== file || !isPathWithin(canonical, resolved)) throw new Error("Invalid DeepSeek Harness log path");
  return file;
}

async function snapshot(options: HarnessReadHistoryOptions): Promise<Snapshot | null> {
  const id = dshSessionId(options.nativeSessionId);
  const file = await locate(sessionsRoot(options), id);
  if (!file) return null;
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_LOG_BYTES) throw new Error("Invalid DeepSeek Harness log size");
    const bytes = Buffer.alloc(info.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("DeepSeek Harness log was truncated");
      offset += bytesRead;
    }
    const current = await lstat(file);
    if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino ||
        current.size !== info.size || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs ||
        await realpath(file) !== file) throw new Error("DeepSeek Harness log changed while being read");
    return { bytes, dev: info.dev, ino: info.ino };
  } finally {
    await fd.close();
  }
}

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

export async function readDshLogBaseline(options: HarnessReadHistoryOptions): Promise<DshLogBaseline | null> {
  const log = await snapshot(options);
  if (!log) return null;
  const events = decodeSession(log.bytes, options.nativeSessionId);
  const prior: DshPriorEvents = {
    lastBoundary: events.filter(event => event.type === "turn/start" || event.type === "turn/end").at(-1),
    assistantIds: new Set(events.filter(event => event.type === "assistant/message").map(event => asRecord(event.data.message)?.id)),
    toolIds: new Set(events.filter(event => event.type === "tool/call").map(event => event.data.callId)),
  };
  return { size: log.bytes.length, digest: sha256(log.bytes), eventCount: events.length, prior, dev: log.dev, ino: log.ino };
}

export async function readDshLogAppend(options: HarnessReadHistoryOptions, before: DshLogBaseline | null) {
  const log = await snapshot(options);
  if (!log) return;
  if (!before) {
    return { prior: { assistantIds: new Set(), toolIds: new Set() }, appended: decodeSession(log.bytes, options.nativeSessionId) };
  }
  if (log.dev !== before.dev || log.ino !== before.ino || log.bytes.length <= before.size ||
      sha256(log.bytes.subarray(0, before.size)) !== before.digest) return;
  return { prior: before.prior, appended: decodeEvents(decompressDshLines(log.bytes.subarray(before.size)), before.eventCount) };
}
