import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { HarnessHistoryOptions, HarnessMessage, HarnessMessagePart, HarnessSessionMetrics } from "@vortex-of-ai/ai-law-contracts";
import { limitToolFields, readJsonlWindow } from "@vortex-of-ai/ai-tide-core";
import { buildSessionMetrics, checkNativeSessionId, limitHistory, mergeSessionMetrics, pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import { defaultAntigravityDataDir } from "./location.js";
import { genericToolStatus, isUniqueUnlinkedResult, plannerToolCalls, takeGenericToolResult, type PendingToolCall } from "./transcript-tools.js";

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
const ERROR_FIELDS = ["code", "message", "details", "resetsAt", "resetAt", "resets_at", "reset_at", "quotaResetTime",
  "retryAfter", "retry_after", "retry-after", "retryDelay"] as const;
const isErrorStep = (type: unknown) => type === "ERROR" || type === "ERROR_MESSAGE" || type === "STEP_ERROR";

export function parseRow(line: string): Record<string, unknown> | undefined {
  try {
    const row: unknown = JSON.parse(line);
    if (row && typeof row === "object" && !Array.isArray(row)) return row as Record<string, unknown>;
  } catch {}
}

function string(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
function display(value: unknown) { return string(value) ?? JSON.stringify(value); }

function systemMessageEnvelope(row: Record<string, unknown>, content: string) {
  const opening = /(?:^|\r?\n)\s*<SYSTEM_MESSAGE\b[^>\r\n]*>\s*/.exec(content);
  const openingTag = opening?.[0] ?? "";
  // Read envelope metadata only. A user's submitted text can contain the same markers.
  const header = content.slice(opening ? opening.index + openingTag.length : 0).trimStart().split(/\r?\n|\scontent\s*=/, 1)[0];
  const sender = /\bsender\s*=\s*["']?([^\s"']+)/i.exec(header)?.[1];
  const lowPriority = /^(?:MESSAGE_PRIORITY_)?LOW$/i.test(string(row.priority) ?? "")
    || /\bpriority\s*=\s*["']?(?:MESSAGE_PRIORITY_)?LOW\b/i.test(openingTag + header);
  const backgroundCallback = /^background[ _-]callback$/i.test(string(row.source) ?? "")
    || /\bsource\s*=\s*["']?background[ _-]callback\b/i.test(header)
    || /^\[(?:Callback|Background[ _-]Callback)\]/i.test(header);
  const noticeHeader = /^\[Notice\]/i.test(header);
  const nonSystemSender = sender !== undefined && sender.toLowerCase() !== "system";
  return { lowPriority, backgroundCallback, noticeHeader, nonSystemSender };
}

export function isInternalSystemMessage(row: Record<string, unknown>, content: string): boolean {
  if (row.type !== "SYSTEM_MESSAGE") return false;
  const { lowPriority, backgroundCallback, noticeHeader, nonSystemSender } = systemMessageEnvelope(row, content);
  return lowPriority || backgroundCallback || noticeHeader || nonSystemSender;
}

export function isAsyncCallbackSystemMessage(row: Record<string, unknown>, content: string): boolean {
  if (row.type !== "SYSTEM_MESSAGE") return false;
  const { lowPriority, backgroundCallback, nonSystemSender } = systemMessageEnvelope(row, content);
  return backgroundCallback || (nonSystemSender && !lowPriority);
}

export function antigravitySubmittedText(row: Record<string, unknown>): string | undefined {
  const content = string(row.content) ?? string(row.text) ?? "";
  if (row.type === "USER_INPUT") return (/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content)?.[1] ?? content).trim();
  if (row.type === "SYSTEM_MESSAGE" && !isInternalSystemMessage(row, content)) {
    return /\[Message\][^\n]*?\scontent=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/.exec(content)?.[1]?.trim();
  }
}

export function matchesTranscriptPayload(extracted: string, payload: string): boolean {
  if (extracted === payload) return true;
  const parts = extracted.split(/\r?\n<truncated \d+ bytes>\r?\n/);
  if (parts.length !== 2) return false;
  const [head, tail] = parts;
  return head.length > 0 && tail.length > 0 && head.length + tail.length < payload.length
    && payload.startsWith(head) && payload.endsWith(tail);
}

function transcriptId(row: Record<string, unknown>, offset: number): string {
  return string(row.id) ?? (typeof row.step_index === "number" ? `step-${row.step_index}` : `transcript-${offset}`);
}

function transcriptMessage(row: Record<string, unknown>, id: string, pending?: PendingToolCall[], allowUnlinked = false): HarnessMessage | undefined {
  const createdAt = string(row.created_at), modelId = string(row.model);
  const type = row.type;
  const content = string(row.content) ?? string(row.text) ?? "";
  if (isInternalSystemMessage(row, content)) return;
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
  } else if (isErrorStep(type)) {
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

function transcriptMessages(entries: { row: Record<string, unknown>; id: string }[], pending: PendingToolCall[], allowUnlinked: boolean,
  onError?: (row: Record<string, unknown>, recentModel?: string) => void) {
  const rows = entries.map(entry => entry.row);
  let recentModel: string | undefined;
  return entries.flatMap(({ row, id }, index) => {
    if (onError) {
      recentModel = string(row.model)?.trim() || recentModel;
      if (isErrorStep(row.type)) onError(row, recentModel);
    }
    const matched = allowUnlinked && row.type === "GENERIC" && isUniqueUnlinkedResult(rows, index);
    return transcriptMessage(row, id, pending, matched) ?? [];
  });
}

export function parseAntigravityTranscript(raw: string, pending: PendingToolCall[] = [], start = 0, allowUnlinked = true,
  onError?: (row: Record<string, unknown>, recentModel?: string) => void): HarnessMessage[] {
  return transcriptMessages([...transcriptRows(raw, start)], pending, allowUnlinked, onError);
}

const nonNeg = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;

export function mergeAntigravityMetrics(previous: HarnessSessionMetrics | undefined, step: HarnessSessionMetrics) {
  const metrics = mergeSessionMetrics(previous, step, "static")!;
  if (step.contextUsedTokens !== undefined) return metrics;
  const { contextUsedTokens: _used, contextPercent: _percent, ...rest } = metrics;
  return rest;
}

export function extractAntigravityMetrics(
  raw: string,
  options: { start?: number; observedAtByStep?: Map<string, number>; nowMs?: number } = {},
): HarnessSessionMetrics | undefined {
  const rows = [...transcriptRows(raw, options.start ?? 0)];
  const nowMs = options.nowMs ?? Date.now();
  let metrics: HarnessSessionMetrics | undefined;
  for (let i = 0; i < rows.length; i++) {
    const { row, id } = rows[i];
    if (row.type !== "PLANNER_RESPONSE") continue;
    const inputTokens = nonNeg(row.input_tokens);
    const cacheReadTokens = nonNeg(row.cache_read_tokens);
    const cacheWriteTokens = nonNeg(row.cache_write_tokens);
    const outputTokens = nonNeg(row.output_tokens);
    const model = string(row.model);
    const contextUsedTokens = inputTokens !== undefined && cacheReadTokens !== undefined
      ? inputTokens + cacheReadTokens + (cacheWriteTokens ?? 0)
      : undefined;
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
      model,
      contextUsedTokens,
      outputTokens,
      reasoningAccounting: "included",
      durationMs,
      speedBasis: durationMs !== undefined ? "turn" : undefined,
    }) ?? { model };
    metrics = mergeAntigravityMetrics(metrics, patch);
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
        status: genericToolStatus(row) === "error" ? "ERROR" : row.status,
        error: row.error ? true : undefined, output: part.output }));
      continue;
    }
    const message = transcriptMessage(row, id);
    const error = isErrorStep(row.type);
    if (!message && !error) continue;
    const part = message?.parts[0];
    if (message && part?.type === "tool" && row.type !== "PLANNER_RESPONSE") {
      kept.push(JSON.stringify({ type: row.type, id: message.id, created_at: message.createdAt, model: message.modelId,
        tool_name: part.name, tool_call_id: part.callId, status: part.status, input: part.input, output: part.output }));
      continue;
    }
    const slim: Record<string, unknown> = {};
    for (const key of error ? [...VISIBLE_FIELDS, ...ERROR_FIELDS] : VISIBLE_FIELDS) {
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

export type TranscriptTurnState = "waiting" | "matched" | "ended" | "steered" | "unconfirmed";
export type AntigravityTurnInput = "USER_INPUT" | "SYSTEM_MESSAGE";
export type TranscriptTurnScope = { input: AntigravityTurnInput; payload: string; inputSeen: boolean; steerPayloads?: readonly string[] };
export type TranscriptRange = { content: string; size: number; truncated: boolean; start?: number; turnState?: TranscriptTurnState };

export function isAntigravityTurnInput(type: unknown): type is AntigravityTurnInput {
  return type === "USER_INPUT" || type === "SYSTEM_MESSAGE";
}

function completedPlannerReply(row?: Record<string, unknown>): boolean {
  return row?.status === "DONE"
    && Boolean((string(row.content) ?? string(row.text))?.trim())
    && (row.tool_calls === undefined || (Array.isArray(row.tool_calls) && !row.tool_calls.length));
}

export function hasCompletedTranscriptReply(content: string): boolean {
  const lines = content.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const row = parseRow(lines[i]);
    if (row?.type === "PLANNER_RESPONSE") return completedPlannerReply(row);
  }
  return false;
}

function selectTurn(raw: string, scope: TranscriptTurnScope): { from: number; to: number; turnState: TranscriptTurnState } {
  const unconfirmed = { from: 0, to: 0, turnState: "unconfirmed" } as const;
  let from = 0;
  let position = 0;
  let matched = scope.inputSeen;
  let lastPlanner: Record<string, unknown> | undefined;
  for (const line of raw.split("\n")) {
    const start = position;
    position += line.length + 1;
    if (!line.trim()) continue;
    const row = parseRow(line);
    if (!row) return unconfirmed;
    const content = string(row.content) ?? string(row.text) ?? "";
    if (isInternalSystemMessage(row, content)) continue;
    const submitted = antigravitySubmittedText(row);
    const text = submitted ?? (row.role === "user" ? content.trim() : undefined);
    if (text === undefined) {
      if (row.type === "SYSTEM_MESSAGE" && /(?:^|\n)\[Message\]/.test(content)) return unconfirmed;
      if (matched && row.type === "PLANNER_RESPONSE") lastPlanner = row;
      continue;
    }
    if (matched) {
      if (row.type === "SYSTEM_MESSAGE" && submitted !== undefined && scope.steerPayloads?.includes(submitted))
        return { from, to: start, turnState: "steered" };
      if (text === scope.payload || (!scope.inputSeen && !completedPlannerReply(lastPlanner))) return unconfirmed;
      return { from, to: start, turnState: "ended" };
    }
    if (row.type !== scope.input || submitted !== scope.payload) return unconfirmed;
    from = position;
    matched = true;
  }
  return matched ? { from, to: raw.length, turnState: "matched" } : { from: 0, to: 0, turnState: "waiting" };
}

export interface AsyncCallbackTurn {
  startOffset: number;
  endOffset: number;
  sealed: boolean;
  strictDone: boolean;
  text?: string;
  servedModel?: string;
  metrics?: HarnessSessionMetrics;
}

export interface AsyncCallbackScanResult {
  size: number;
  shrank: boolean;
  turns: AsyncCallbackTurn[];
  safeSkipOffset: number;
}

export function transcriptEndOffsetSync(file: string): number | undefined {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const { size } = fstatSync(fd);
    const block = Buffer.alloc(Math.min(size, 64 * 1024));
    for (let end = size; end > 0;) {
      const start = Math.max(0, end - block.length);
      const bytesRead = readSync(fd, block, 0, end - start, start);
      if (bytesRead <= 0) break;
      const last = block.subarray(0, bytesRead).lastIndexOf(10);
      if (last >= 0) return start + last + 1;
      end = start;
    }
    return 0;
  } finally {
    closeSync(fd);
  }
}

export async function readAsyncCallbackTurns(file: string, offset: number): Promise<AsyncCallbackScanResult> {
  let fh;
  try {
    fh = await open(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { size: 0, shrank: offset > 0, turns: [], safeSkipOffset: 0 };
    }
    throw error;
  }
  try {
    const { size } = await fh.stat();
    if (size < offset) {
      const endOffset = transcriptEndOffsetSync(file) ?? 0;
      return { size, shrank: true, turns: [], safeSkipOffset: endOffset };
    }
    if (size === offset) {
      return { size, shrank: false, turns: [], safeSkipOffset: offset };
    }
    const start = Math.max(offset, size - MAX_TRANSCRIPT_READ_BYTES);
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
    if (!end) return { size: offset, shrank: false, turns: [], safeSkipOffset: offset };
    const first = start > offset ? read.indexOf(10) + 1 : 0;

    type OpenAsyncTurn = {
      startOffset: number;
      rawLines: string[];
      finalReply?: { text: string; servedModel?: string; strictDone: boolean };
    };
    const turns: AsyncCallbackTurn[] = [];
    let mode: "none" | "external" | "async" = "none";
    let externalDone = false;
    let current: OpenAsyncTurn | undefined;
    let safeSkipOffset = start + first;

    const sealCurrent = (endOffset: number, sealed: boolean) => {
      if (!current) return;
      const reply = current.finalReply;
      const metrics = reply
        ? extractAntigravityMetrics(current.rawLines.join("\n") + "\n", { start: current.startOffset })
        : undefined;
      turns.push({
        startOffset: current.startOffset,
        endOffset,
        sealed,
        strictDone: reply?.strictDone ?? false,
        ...(reply ? {
          text: reply.text,
          ...(reply.servedModel ? { servedModel: reply.servedModel } : {}),
          ...(metrics ? { metrics } : {}),
        } : {}),
      });
      current = undefined;
    };

    let cursor = first;
    while (cursor < end) {
      const nl = read.indexOf(10, cursor);
      if (nl < 0 || nl >= end) break;
      const absStart = start + cursor;
      const absEnd = start + nl + 1;
      const line = read.subarray(cursor, nl).toString("utf8");
      cursor = nl + 1;
      if (!line.trim()) continue;
      const row = parseRow(line);
      if (!row) continue;
      const content = string(row.content) ?? string(row.text) ?? "";

      if (isAsyncCallbackSystemMessage(row, content)) {
        if (mode === "external" && !externalDone) continue;
        if (mode === "async" && current) {
          if (current.finalReply) {
            sealCurrent(absStart, true);
            current = { startOffset: absStart, rawLines: [] };
          }
        } else {
          mode = "async";
          current = { startOffset: absStart, rawLines: [] };
        }
        continue;
      }

      if (isInternalSystemMessage(row, content)) {
        if (mode === "none" || (mode === "external" && externalDone)) safeSkipOffset = absEnd;
        continue;
      }

      if (row.type === "USER_INPUT" || row.type === "SYSTEM_MESSAGE" || row.role === "user") {
        if (mode === "async") {
          sealCurrent(absStart, true);
          safeSkipOffset = absStart;
        }
        mode = "external";
        externalDone = false;
        continue;
      }

      if (mode === "async" && current) {
        current.rawLines.push(line);
        if (row.type === "PLANNER_RESPONSE") {
          const text = content.trim();
          const hasTools = Array.isArray(row.tool_calls) && row.tool_calls.length > 0;
          const inProgress = row.status === "RUNNING" || row.status === "PENDING";
          if (!inProgress && !hasTools && text) {
            current.finalReply = { text, servedModel: string(row.model), strictDone: completedPlannerReply(row) };
          } else {
            current.finalReply = undefined;
          }
        } else if (
          row.type === "TOOL_CALL" || row.type === "TOOL_INVOCATION" || row.type === "TOOL_OUTPUT" || row.type === "TOOL_ERROR" ||
          row.type === "GENERIC" || row.type === "THINKING" || row.type === "REASONING" ||
          row.type === "PLANNER_THOUGHT" || row.type === "PLANNER_THINKING"
        ) {
          current.finalReply = undefined;
        } else if (row.type === undefined && row.role === "assistant") {
          const text = content.trim();
          if (text) current.finalReply = { text, servedModel: string(row.model), strictDone: row.status === "DONE" };
        }
      } else {
        if (mode === "external" && row.type === "PLANNER_RESPONSE") {
          const text = content.trim();
          const hasTools = Array.isArray(row.tool_calls) && row.tool_calls.length > 0;
          const inProgress = row.status === "RUNNING" || row.status === "PENDING";
          if (!inProgress && !hasTools && text) externalDone = true;
        }
        if (mode === "none" || (mode === "external" && externalDone)) safeSkipOffset = absEnd;
      }
    }

    if (mode === "async" && current) sealCurrent(start + end, false);
    return { size: start + end, shrank: false, turns, safeSkipOffset };
  } finally {
    await fh.close();
  }
}

export async function readTranscriptRange(
  file: string,
  offset?: number,
  statOnly = false,
  scope?: TranscriptTurnScope,
): Promise<TranscriptRange> {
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
    if (scope && !hasOffset) return { content: "", size, truncated: false, turnState: "unconfirmed" };
    if (requested >= size) return { content: "", size, truncated: false };
    const start = Math.max(requested, size - MAX_TRANSCRIPT_READ_BYTES);
    if (scope && start > requested) return { content: "", size, truncated: true, turnState: "unconfirmed" };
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
    const raw = read.subarray(first, end).toString("utf8");
    // Match input boundaries before compaction can omit rows from the returned transcript.
    const turn = scope && selectTurn(raw, scope);
    const content = turn ? raw.slice(turn.from, turn.to) : raw;
    const contentStart = start + first + (turn ? Buffer.byteLength(raw.slice(0, turn.from)) : 0);
    const compacted = compactTranscriptText(content, hasOffset, contentStart);
    return { content: compacted.content, size: start + end, start: contentStart,
      truncated: start > requested || compacted.truncated, ...(turn ? { turnState: turn.turnState } : {}) };
  } finally {
    await fh.close();
  }
}
