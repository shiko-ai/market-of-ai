import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { HarnessHistoryOptions, HarnessMessage, HarnessMessagePart } from "@vortex-of-ai/ai-law-contracts";
import { checkNativeSessionId, limitHistory, limitToolFields, pageHistory, readJsonlWindow } from "@vortex-of-ai/ai-tide-core";
import { defaultAntigravityDataDir } from "./location.js";

export function transcriptFile(nativeSessionId: string, dataDir = defaultAntigravityDataDir()) {
  return join(dataDir, "brain", checkNativeSessionId(nativeSessionId), ".system_generated", "logs", "transcript.jsonl");
}

const MAX_TRANSCRIPT_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_TRANSCRIPT_READ_BYTES = 32 * 1024 * 1024;
const KEEP_HEAD_BYTES = 512 * 1024;
const VISIBLE_FIELDS = ["step_index", "id", "created_at", "model", "type", "role", "text", "content", "reasoning", "error"] as const;

function parseRow(line: string): Record<string, unknown> | undefined {
  try {
    const row: unknown = JSON.parse(line);
    if (row && typeof row === "object" && !Array.isArray(row)) return row as Record<string, unknown>;
  } catch {}
}

function string(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
function display(value: unknown) { return string(value) ?? JSON.stringify(value); }

function transcriptMessage(row: Record<string, unknown>, id: string): HarnessMessage | undefined {
  const createdAt = string(row.created_at), modelId = string(row.model);
  const type = row.type;
  const content = string(row.content) ?? string(row.text) ?? "";
  let role: HarnessMessage["role"] = row.role === "user" ? "user" : "assistant";
  let part: HarnessMessagePart;
  if (type === "USER_INPUT" || type === "SYSTEM_MESSAGE") {
    role = "user";
    const text = type === "USER_INPUT" ? /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content)?.[1] ?? content
      : /\[Message\][^\n]*?\scontent=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/.exec(content)?.[1];
    part = { type: "text", text: text?.trim() ?? "" };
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
  } else if (type === "PLANNER_RESPONSE" || row.role === "user" || row.role === "assistant") {
    part = { type: "text", text: content.trim() };
  } else return undefined;
  if (part.type !== "tool" && !part.text) return undefined;
  return { id, role, ...(createdAt ? { createdAt } : {}), ...(modelId ? { modelId } : {}), parts: [part] };
}

function streamId(row: Record<string, unknown>, index: number) {
  return string(row.id) ?? (typeof row.step_index === "number" ? `step-${row.step_index}` : `line-${index}`);
}

export function parseAntigravityTranscript(raw: string): HarnessMessage[] {
  return raw.split(/\r?\n/).flatMap((line, index) => {
    const row = line.trim() ? parseRow(line) : undefined;
    return (row && transcriptMessage(row, streamId(row, index))) ?? [];
  });
}

function compactTranscriptText(raw: string, keepHead: boolean): { content: string; truncated: boolean } {
  if (Buffer.byteLength(raw, "utf8") <= MAX_TRANSCRIPT_RESPONSE_BYTES) {
    return { content: raw, truncated: false };
  }
  const kept: string[] = [];
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const row = parseRow(line);
    if (!row) continue;
    const message = transcriptMessage(row, streamId(row, index));
    if (!message) continue;
    const part = message.parts[0];
    if (part.type === "tool") {
      kept.push(JSON.stringify({ type: row.type, id: message.id, created_at: message.createdAt, model: message.modelId,
        tool_name: part.name, tool_call_id: part.callId, status: part.status, input: part.input, output: part.output }));
      continue;
    }
    const slim: Record<string, unknown> = {};
    for (const key of VISIBLE_FIELDS) {
      if (row[key] !== undefined) slim[key] = row[key];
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
      const messages = lines.flatMap(({ offset, text }) => {
        const row = parseRow(text);
        return (row && transcriptMessage(row, string(row.id) ?? `transcript-${offset}`)) ?? [];
      });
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
): Promise<{ content: string; size: number; truncated: boolean }> {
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
    const compacted = compactTranscriptText(read.subarray(first, end).toString("utf8"), hasOffset);
    return { content: compacted.content, size: start + end, truncated: start > requested || compacted.truncated };
  } finally {
    await fh.close();
  }
}
