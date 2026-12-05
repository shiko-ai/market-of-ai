import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { HarnessTurnResult, HarnessTurnToolCall, HarnessTurnUsage } from "@vortex-of-ai/ai-law-contracts";
import { isPathWithin, readJsonlWindow } from "@vortex-of-ai/ai-tide-core";
import { checkNativeSessionId } from "@vortex-of-ai/ai-tide-core/adapter";
import { defaultAntigravityDataDir } from "./location.js";
import { antigravitySubmittedText, parseRow } from "./transcript-file.js";
import { isUniqueUnlinkedResult, plannerToolCalls, takeGenericToolResult, type PendingToolCall } from "./transcript-tools.js";

const MAX_NATIVE_BYTES = 32 * 1024 * 1024;
const CURSOR_WINDOW_BYTES = 512 * 1024;
const SOURCE = "antigravity_native_transcript_planner_steps";
type Row = Record<string, unknown>;
type Step = { row: Row; step: number; line?: number };
type Evidence = Pick<HarnessTurnResult, "observedModel" | "turnUsage" | "toolObservable" | "toolCalls">;
type Cursor = {
  offset: number; lastStep: number; prefixOffset: number; prefixDigest: string;
  device: number; inode: number; lines?: number;
};
export type AntigravityTurnInput = "USER_INPUT" | "SYSTEM_MESSAGE";

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function hash(buffer: Buffer): string { return createHash("sha256").update(buffer).digest("hex"); }

async function readBytes(fd: FileHandle, start: number, end: number): Promise<Buffer> {
  const bytes = Buffer.alloc(end - start);
  for (let read = 0; read < bytes.length;) {
    const { bytesRead } = await fd.read(bytes, read, bytes.length - read, start + read);
    if (!bytesRead) throw new Error("Antigravity transcript changed during read.");
    read += bytesRead;
  }
  return bytes;
}

async function withFullTranscript<T>(
  conversationId: string,
  dataDir: string | undefined,
  read: (fd: FileHandle, info: Stats) => Promise<T>,
): Promise<T | undefined> {
  const root = join(dataDir ?? defaultAntigravityDataDir(), "brain");
  if (!(await lstat(root)).isDirectory()) return;
  const canonicalRoot = await realpath(root);
  const file = join(canonicalRoot, checkNativeSessionId(conversationId), ".system_generated", "logs", "transcript_full.jsonl");
  if (!isPathWithin(canonicalRoot, file) || await realpath(file) !== file) return;
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await fd.stat();
    if (!info.isFile()) return;
    const value = await read(fd, info);
    const current = await lstat(file);
    if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino ||
        current.size !== info.size || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs ||
        await realpath(file) !== file) return;
    return value;
  } finally {
    await fd.close();
  }
}

export async function readAntigravityNativeCursor(conversationId: string, dataDir?: string): Promise<Cursor | undefined> {
  return withFullTranscript(conversationId, dataDir, async (fd, info) => {
    const offset = info.size;
    if (!offset || (await readBytes(fd, offset - 1, offset))[0] !== 10) return;
    let window = await readJsonlWindow(fd, offset, CURSOR_WINDOW_BYTES);
    if (!window.lines.length) window = await readJsonlWindow(fd, offset, MAX_NATIVE_BYTES);
    const last = window.lines.at(-1);
    const lastStep = last && integer(parseRow(last.text)?.step_index);
    if (!last || lastStep === undefined) return;
    const prefixOffset = window.previousEnd === 0 ? 0 : last.offset;
    const prefixDigest = hash(await readBytes(fd, prefixOffset, offset));
    return {
      offset, lastStep, prefixOffset, prefixDigest, device: info.dev, inode: info.ino,
      ...(window.previousEnd === 0 ? { lines: window.lines.length } : {}),
    };
  });
}

function asCursor(value: unknown): Cursor | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const cursor = value as Partial<Cursor>;
  if (integer(cursor.offset) === undefined || integer(cursor.lastStep) === undefined ||
      integer(cursor.prefixOffset) === undefined || integer(cursor.device) === undefined || integer(cursor.inode) === undefined ||
      typeof cursor.prefixDigest !== "string" || !/^[0-9a-f]{64}$/.test(cursor.prefixDigest) ||
      (cursor.lines !== undefined && integer(cursor.lines) === undefined)) return;
  const typed = cursor as Cursor;
  const length = typed.offset - typed.prefixOffset;
  return length > 0 && length <= MAX_NATIVE_BYTES ? typed : undefined;
}

function nativeSteps(bytes: Buffer, lastStep: number, previousLines?: number): Step[] | undefined {
  if (!bytes.length || bytes.at(-1) !== 10) return;
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const steps: Step[] = [];
  for (const [index, raw] of text.slice(0, -1).split("\n").entries()) {
    const row = parseRow(raw);
    const step = integer(row?.step_index);
    if (!row || step === undefined || step <= lastStep) return;
    steps.push({ row, step, ...(previousLines === undefined ? {} : { line: previousLines + index + 1 }) });
    lastStep = step;
  }
  return steps;
}

function sum(planners: Step[], keys: string[]): number | undefined {
  let total = 0;
  for (const { row } of planners) {
    for (const key of keys) {
      const value = integer(row[key]);
      if (value === undefined) return;
      total += value;
    }
  }
  return integer(total);
}

function nativeUsage(planners: Step[], rows: Step[]): HarnessTurnUsage | undefined {
  if (rows.some(({ row }) => row.type === "CHECKPOINT")) return;
  const knownInput = planners.every(({ row }) => row.cache_write_tokens === undefined || row.cache_write_tokens === 0);
  const counters = {
    inputTokens: knownInput ? sum(planners, ["input_tokens", "cache_read_tokens"]) : undefined,
    cachedInputTokens: sum(planners, ["cache_read_tokens"]),
    outputTokens: sum(planners, ["output_tokens"]),
  };
  if (Object.values(counters).every(count => count === undefined)) return;
  return { source: SOURCE, responseIds: planners.map(({ step }) => `step-${step}`),
    ...Object.fromEntries(Object.entries(counters).filter(([, count]) => count !== undefined)) };
}

function nativeTools(rows: Step[]): HarnessTurnToolCall[] | undefined {
  let pending: PendingToolCall[] = [];
  let declaring: Step | undefined;
  const tools: HarnessTurnToolCall[] = [];
  const callIds = new Set<string>();
  const raw = rows.map(step => step.row);
  for (const [index, step] of rows.entries()) {
    const { row } = step;
    if (row.type === "PLANNER_RESPONSE") {
      if (pending.length) return;
      const batch = plannerToolCalls(row, `step-${step.step}`);
      if (!batch) return;
      for (const { part } of batch) {
        if (!part.callId || callIds.has(part.callId)) return;
        callIds.add(part.callId);
      }
      pending = batch;
      declaring = step;
    } else if (row.type === "GENERIC") {
      const result = takeGenericToolResult(row, pending, isUniqueUnlinkedResult(raw, index));
      if (!declaring || !result || !result.call.part.callId) return;
      tools.push({
        callId: result.call.part.callId, name: result.call.part.name, status: result.status,
        ...(declaring.line === undefined ? {} : { sourceLine: declaring.line }),
        ...(step.line === undefined ? {} : { outputLine: step.line }),
      });
    } else if (typeof row.type === "string" && row.type.startsWith("TOOL_")) return;
  }
  return pending.length ? undefined : tools;
}

function evidenceFor(steps: Step[], input: AntigravityTurnInput, payload: string): Evidence {
  const submitted = steps.filter(({ row }) => row.type === "USER_INPUT" || antigravitySubmittedText(row) !== undefined);
  if (submitted.length !== 1 || submitted[0].row.type !== input || antigravitySubmittedText(submitted[0].row) !== payload) return {};
  const after = steps.filter(({ step }) => step > submitted[0].step);
  const planners = after.filter(({ row }) => row.type === "PLANNER_RESPONSE");
  if (!planners.length || planners.some(({ row }) => row.status !== "DONE") ||
      steps.some(({ row, step }) => step < submitted[0].step && (row.type === "PLANNER_RESPONSE" || row.type === "GENERIC"))) return {};
  const model = planners[0].row.model;
  const observedModel = typeof model === "string" && model.trim() && planners.every(({ row }) => row.model === model) ? model : undefined;
  const usage = nativeUsage(planners, after);
  const tools = nativeTools(after);
  return {
    ...(observedModel ? { observedModel } : {}),
    ...(usage ? { turnUsage: usage } : {}),
    ...(tools ? { toolObservable: true, toolCalls: tools } : {}),
  };
}

export async function readAntigravityTurnEvidence(
  conversationId: string, dataDir: string | undefined, input: AntigravityTurnInput, payload: string, baseline: unknown,
): Promise<Evidence | undefined> {
  const cursor = asCursor(baseline);
  if (input === "SYSTEM_MESSAGE" && !cursor) return;
  return withFullTranscript(conversationId, dataDir, async (fd, info) => {
    const offset = cursor?.offset ?? 0;
    if (info.size <= offset || info.size - offset > MAX_NATIVE_BYTES) return;
    if (cursor && (cursor.device !== info.dev || cursor.inode !== info.ino ||
        cursor.prefixDigest !== hash(await readBytes(fd, cursor.prefixOffset, offset)))) return;
    const bytes = await readBytes(fd, offset, info.size);
    const steps = nativeSteps(bytes, cursor?.lastStep ?? -1, cursor ? cursor.lines : 0);
    return steps && evidenceFor(steps, input, payload);
  });
}
