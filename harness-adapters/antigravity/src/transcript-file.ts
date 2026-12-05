import { existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { HarnessHistoryOptions, HarnessMessage, HarnessMessagePart, HarnessSessionMetrics } from "@vortex-of-ai/ai-law-contracts";
import { limitToolFields, readJsonlWindow } from "@vortex-of-ai/ai-tide-core";
import { buildSessionMetrics, checkNativeSessionId, limitHistory, mergeSessionMetrics, pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import { defaultAntigravityDataDir } from "./location.js";
import { isUniqueUnlinkedResult, plannerToolCalls, takeGenericToolResult, type PendingToolCall } from "./transcript-tools.js";

export type { PendingToolCall } from "./transcript-tools.js";

export function transcriptFile(nativeSessionId: string, dataDir = defaultAntigravityDataDir(), full?: boolean) {
  const logs = join(dataDir, "brain", checkNativeSessionId(nativeSessionId), ".system_generated", "logs");
  const fullFile = join(logs, "transcript_full.jsonl");
  return (full ?? existsSync(fullFile)) ? fullFile : join(logs, "transcript.jsonl");
}

const MAX_TRANSCRIPT_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_TRANSCRIPT_READ_BYTES = 32 * 1024 * 1024;
const KEEP_HEAD_BYTES = 512 * 1024;
const VISIBLE_FIELDS = [
  "step_index", "id", "created_at", "model", "type", "role", "text", "content",
  "reasoning", "thinking", "tool_calls", "status", "error",
  "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens",
] as const;

export function parseRow(line: string): Record<string, unknown> | undefined {
  try {
    const row: unknown = JSON.parse(line);
    if (row && typeof row === "object" && !Array.isArray(row)) return row as Record<string, unknown>;
  } catch {}
}

function string(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
function display(value: unknown) { return string(value) ?? JSON.stringify(value); }

export function antigravitySubmittedText(row: Record<string, unknown>): string | undefined {
  const content = string(row.content) ?? string(row.text) ?? "";
  if (row.type === "USER_INPUT") return (/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content)?.[1] ?? content).trim();
  if (row.type === "SYSTEM_MESSAGE") return /\[Message\][^\n]*?\scontent=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/.exec(content)?.[1]?.trim();
}

function transcriptId(row: Record<string, unknown>, offset: number): string {
  return string(row.id) ?? (typeof row.step_index === "number" ? `step-${row.step_index}` : `transcript-${offset}`);
}

function transcriptMessage(row: Record<string, unknown>, id: string, pending?: PendingToolCall[], allowUnlinked = false): HarnessMessage | undefined {
  const createdAt = string(row.created_at), modelId = string(row.model);
  const type = row.type;
  const content = string(row.content) ?? string(row.text) ?? "";
  if (pending && type !== "GENERIC" && type !== "PLANNER_RESPONSE") {
    for (const call of pending) call.single = false;
  }
  let role: HarnessMessage["role"] = row.role === "user" ? "user" : "assistant";
  let part: HarnessMessagePart;
  const parts: HarnessMessagePart[] = [];
  if (type === "USER_INPUT" || type === "SYSTEM_MESSAGE") {
    const text = antigravitySubmittedText(row);
    if (text !== undefined && pending) pending.length = 0;
    role = "user";
    part = { type: "text", text: text ?? "" };
  } else if (type === "PLANNER_RESPONSE") {
    const thinking = string(row.thinking)?.trim();
    if (thinking) parts.push({ type: "reasoning", text: thinking });
    const calls = plannerToolCalls(row, id) ?? [];
    if (pending) pending.splice(0, pending.length, ...calls);
    for (const call of calls) parts.push(call.part);
    part = { type: "text", text: content.trim() };
  } else if (type === "GENERIC") {
    const result = pending && takeGenericToolResult(row, pending, allowUnlinked);
    if (!result) return;
    part = result.part;
  } else if (type === "TOOL_CALL" || type === "TOOL_INVOCATION" || type === "TOOL_OUTPUT" || type === "TOOL_ERROR") {
    const invocation = type === "TOOL_CALL" || type === "TOOL_INVOCATION";
    const nativeStatus = row.status;
    const status = nativeStatus === "error" || nativeStatus === "failed" || type === "TOOL_ERROR" || row.error ? "error"
      : nativeStatus === "pending" || nativeStatus === "running" || nativeStatus === "completed" ? nativeStatus
      : invocation ? "running" : "completed";
    part = limitToolFields({ type: "tool", name: string(row.tool_name) ?? string(row.name) ?? string(row.tool) ?? "tool",
      callId: string(row.tool_call_id) ?? string(row.call_id) ?? id, status,
      input: display(row.input ?? row.arguments ?? (invocation ? row.content : undefined)),
      output: display(row.output ?? row.error ?? (!invocation ? row.content : undefined)) });
  } else if (type === "THINKING" || type === "REASONING" || type === "PLANNER_THOUGHT" || type === "PLANNER_THINKING") {
    part = { type: "reasoning", text: (string(row.reasoning) ?? content).trim() };
  } else if (type === "ERROR" || type === "ERROR_MESSAGE" || type === "STEP_ERROR") {
    part = { type: "notice", level: "error", text: (display(row.error) ?? content).trim() };
  } else if (row.role === "user" || row.role === "assistant") {
    part = { type: "text", text: content.trim() };
  } else return undefined;
  if (part.type === "tool" || part.text) parts.push(part);
  return parts.length ? {
    id, role, ...(createdAt ? { createdAt } : {}),
    ...(modelId ? { modelId, ...(role === "assistant" ? { observedModel: modelId } : {}) } : {}),
    parts,
  } : undefined;
}

function* transcriptRows(raw: string, start: number) {
  let offset = start;
  for (const line of raw.split("\n")) {
    const row = line.trim() ? parseRow(line) : undefined;
    if (row) yield { row, id: transcriptId(row, offset) };
    offset += Buffer.byteLength(line) + 1;
  }
}

function transcriptMessages(entries: { row: Record<string, unknown>; id: string }[], pending: PendingToolCall[], allowUnlinked: boolean) {
  const rows = entries.map(entry => entry.row);
  return entries.flatMap(({ row, id }, index) => {
    const matched = allowUnlinked && row.type === "GENERIC" && isUniqueUnlinkedResult(rows, index);
    return transcriptMessage(row, id, pending, matched) ?? [];
  });
}

export function parseAntigravityTranscript(raw: string, pending: PendingToolCall[] = [], start = 0, allowUnlinked = true): HarnessMessage[] {
  return transcriptMessages([...transcriptRows(raw, start)], pending, allowUnlinked);
}

const nonNeg = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;

export function extractAntigravityMetrics(
  raw: string,
  options: { start?: number; afterPayload?: (text: string) => boolean; observedAtByStep?: Map<string, number>; nowMs?: number } = {},
): HarnessSessionMetrics | undefined {
  let rows = [...transcriptRows(raw, options.start ?? 0)];
  if (!rows.length) return undefined;
  if (options.afterPayload) {
    const idx = rows.findIndex(({ row, id }) => {
      const msg = transcriptMessage(row, id);
      return msg?.role === "user" && msg.parts.some((p) => p.type === "text" && options.afterPayload!(p.text));
    });
    if (idx === -1) return undefined;
    rows = rows.slice(idx + 1);
  }
  const nowMs = options.nowMs ?? Date.now();
  let metrics: HarnessSessionMetrics | undefined;
  for (let i = 0; i < rows.length; i++) {
    const { row, id } = rows[i];
    if (row.type !== "PLANNER_RESPONSE") continue;
    const inputTokens = nonNeg(row.input_tokens);
    const cacheReadTokens = nonNeg(row.cache_read_tokens);
    const cacheWriteTokens = nonNeg(row.cache_write_tokens);
    const outputTokens = nonNeg(row.output_tokens);
    if (inputTokens === undefined && cacheReadTokens === undefined && cacheWriteTokens === undefined && outputTokens === undefined) {
      continue;
    }
    let observedAt = options.observedAtByStep?.get(id);
    if (observedAt === undefined) {
      observedAt = nowMs;
      options.observedAtByStep?.set(id, observedAt);
    }
    const startMs = Date.parse(string(row.created_at) ?? "");
    const nextMs = rows[i + 1] ? Date.parse(string(rows[i + 1].row.created_at) ?? "") : NaN;
    const endMs = Number.isFinite(nextMs) && nextMs > startMs ? Math.min(nextMs, observedAt) : observedAt;
    const durationMs = Number.isFinite(startMs) && endMs > startMs ? endMs - startMs : undefined;
    const patch = buildSessionMetrics({
      model: string(row.model),
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheAccounting: "separate",
      outputTokens,
      reasoningAccounting: "included",
      durationMs,
      speedBasis: durationMs !== undefined ? "turn" : undefined,
    });
    metrics = mergeSessionMetrics(metrics, patch, "static");
  }
  return metrics;
}

function compactTranscriptText(raw: string, keepHead: boolean, start: number): { content: string; truncated: boolean } {
  if (Buffer.byteLength(raw, "utf8") <= MAX_TRANSCRIPT_RESPONSE_BYTES) {
    return { content: raw, truncated: false };
  }
  const kept: string[] = [];
  for (const { row, id } of transcriptRows(raw, start)) {
    if (row.type === "GENERIC") {
      const part = limitToolFields({ type: "tool", name: "tool", output: display(row.output ?? row.error ?? row.content ?? row.text) });
      kept.push(JSON.stringify({ type: row.type, id, step_index: row.step_index, created_at: row.created_at,
        tool_name: row.tool_name, name: row.name, tool_call_id: row.tool_call_id, call_id: row.call_id,
        status: row.status, error: row.error ? true : undefined, output: part.output }));
      continue;
    }
    const message = transcriptMessage(row, id);
    if (!message) continue;
    const part = message.parts[0];
    if (part.type === "tool" && row.type !== "PLANNER_RESPONSE") {
      kept.push(JSON.stringify({ type: row.type, id: message.id, created_at: message.createdAt, model: message.modelId,
        tool_name: part.name, tool_call_id: part.callId, status: part.status, input: part.input, output: part.output }));
      continue;
    }
    const slim: Record<string, unknown> = {};
    for (const key of VISIBLE_FIELDS) {
      if (row[key] !== undefined) slim[key] = row[key];
    }
    slim.id = id;
    if (row.type === "PLANNER_RESPONSE" && Array.isArray(row.tool_calls)) {
      slim.tool_calls = plannerToolCalls(row, id)?.map(call => ({ id: call.nativeId, name: call.part.name, args: call.part.input }));
    }
    kept.push(JSON.stringify(slim));
  }
  const joined = kept.join("\n") + (kept.length ? "\n" : "");
  if (Buffer.byteLength(joined, "utf8") <= MAX_TRANSCRIPT_RESPONSE_BYTES) {
    return { content: joined, truncated: false };
  }
  const headBudget = keepHead ? KEEP_HEAD_BYTES : 0;
  const headLines: string[] = [];
  let headBytes = 0;
  while (headLines.length < kept.length) {
    const nextBytes = Buffer.byteLength(kept[headLines.length], "utf8") + 1;
    if (headBytes + nextBytes > headBudget) break;
    headLines.push(kept[headLines.length]);
    headBytes += nextBytes;
  }
  const tailBudget = MAX_TRANSCRIPT_RESPONSE_BYTES - headBytes;
  const tailLines: string[] = [];
  let tailBytes = 0;
  for (let i = kept.length - 1; i >= headLines.length; i--) {
    const nextBytes = Buffer.byteLength(kept[i], "utf8") + 1;
    if (tailBytes + nextBytes > tailBudget) break;
    tailLines.push(kept[i]);
    tailBytes += nextBytes;
  }
  tailLines.reverse();
  const combined = [...headLines, ...tailLines];
  return { content: combined.join("\n") + (combined.length ? "\n" : ""), truncated: combined.length < kept.length };
}

export async function readTranscriptHistory(file: string, { beforeId, limit }: HarnessHistoryOptions) {
  const fd = await open(file, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!fd) return pageHistory([]);
  const offset = Number(/^transcript-(\d+)$/.exec(beforeId ?? "")?.[1]);
  try {
    const { size } = await fd.stat();
    const useOffset = Number.isSafeInteger(offset);
    let cursorId = useOffset ? undefined : beforeId;
    for (let end = useOffset ? Math.min(size, offset) : size; end > 0;) {
      const { lines, previousEnd } = await readJsonlWindow(fd, end, MAX_TRANSCRIPT_READ_BYTES);
      const entries = lines.flatMap(({ offset, text }) => {
        const row = parseRow(text);
        return row ? [{ row, id: transcriptId(row, offset) }] : [];
      });
      const messages = transcriptMessages(entries, [], true);
      const cursor = cursorId === undefined ? messages.length : messages.findIndex(({ id }) => id === cursorId);
      if (cursor >= 0) {
        cursorId = undefined;
        if (cursor > 0) return limitHistory(pageHistory(messages.slice(0, cursor), { limit }, previousEnd > 0));
      }
      end = previousEnd;
    }
    return pageHistory([]);
  } finally { await fd.close(); }
}

export async function readTranscriptCwd(file: string) {
  const fd = await open(file, "r");
  try {
    const { size } = await fd.stat();
    const { lines } = await readJsonlWindow(fd, Math.min(size, 256 * 1024), 256 * 1024);
    for (const { text } of lines) {
      const cwd = string(parseRow(text)?.cwd);
      if (cwd && isAbsolute(cwd)) return cwd;
    }
  } finally { await fd.close(); }
}

export async function readTranscriptRange(
  file: string,
  offset?: number,
  statOnly = false,
): Promise<{ content: string; size: number; truncated: boolean; start?: number }> {
  let fh;
  try {
    fh = await open(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { content: "", size: 0, truncated: false };
    throw error;
  }
  try {
    const { size } = await fh.stat();
    if (statOnly) {
      const block = Buffer.alloc(Math.min(size, 64 * 1024));
      for (let end = size; end > 0;) {
        const start = Math.max(0, end - block.length);
        const { bytesRead } = await fh.read(block, 0, end - start, start);
        const last = block.subarray(0, bytesRead).lastIndexOf(10);
        if (last >= 0) return { content: "", size: start + last + 1, truncated: false };
        end = start;
      }
      return { content: "", size: 0, truncated: false };
    }
    const hasOffset = typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0 && offset <= size;
    const requested = hasOffset ? offset : 0;
    if (requested >= size) return { content: "", size, truncated: false };
    const start = Math.max(requested, size - MAX_TRANSCRIPT_READ_BYTES);
    const length = size - start;
    const buffer = Buffer.allocUnsafe(length);
    let readTotal = 0;
    while (readTotal < length) {
      const { bytesRead } = await fh.read(buffer, readTotal, length - readTotal, start + readTotal);
      if (bytesRead === 0) break;
      readTotal += bytesRead;
    }
    const read = buffer.subarray(0, readTotal);
    const end = read.lastIndexOf(10) + 1;
    if (!end) return { content: "", size: requested, truncated: start > requested };
    const first = start > requested ? read.indexOf(10) + 1 : 0;
    const compacted = compactTranscriptText(read.subarray(first, end).toString("utf8"), hasOffset, start + first);
    return { content: compacted.content, size: start + end, start: start + first, truncated: start > requested || compacted.truncated };
  } finally {
    await fh.close();
  }
}
