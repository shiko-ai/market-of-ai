import { lstat, open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { HarnessEnvironmentSpec, HarnessHistoryOptions, HarnessHistoryResult, HarnessListNativeSessionsOptions, HarnessMessage, HarnessMessagePart } from "@vortex-of-ai/ai-law-contracts";
import { isPathWithin, readJsonlWindow } from "@vortex-of-ai/ai-tide-core";
import { checkNativeSessionId, pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";

import { readCodexTurnModels } from "./turn-models.js";

function configuredHome(environment?: HarnessEnvironmentSpec) {
  return environment?.configDir ?? environment?.homeDir ?? environment?.env?.CODEX_HOME;
}
export function codexHistoryHome(environment?: HarnessEnvironmentSpec) {
  return configuredHome(environment) ??
    join(environment?.env?.HOME ?? homedir(), ".codex");
}
function record(value: unknown) {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}
function string(value: unknown) { return typeof value === "string" ? value : undefined; }
function display(value: unknown) { return typeof value === "string" ? value : JSON.stringify(value); }
function textParts(content: unknown): HarnessMessagePart[] {
  return Array.isArray(content) ? content.flatMap((value) => {
    const text = string(record(value)?.text);
    return text ? [{ type: "text" as const, text }] : [];
  }) : [];
}
type ToolPart = Extract<HarnessMessagePart, { type: "tool" }>;
export function codexTool(item: Record<string, unknown>): ToolPart | undefined {
  const callId = string(item.call_id) ?? string(item.id);
  const rawStatus = string(item.status);
  const status = rawStatus === "completed" ? "completed" :
    (rawStatus === "failed" || rawStatus === "declined" || item.error) ? "error" : "running";
  if (item.type === "fileChange") {
    const paths = Array.isArray(item.changes) ? item.changes.flatMap((value) => string(record(value)?.path) ?? []) : [];
    return { type: "tool", name: "fileChange", callId, status, input: paths.join("\n") || undefined };
  }
  if (item.type === "webSearch" || item.type === "web_search_call") {
    const action = record(item.action);
    return { type: "tool", name: "webSearch", callId, status: rawStatus ? status : "completed",
      input: string(item.query) ?? string(action?.query) ?? string(action?.url) };
  }
  if (item.type === "commandExecution" || item.type === "mcpToolCall" || item.type === "dynamicToolCall" ||
      item.type === "function_call" || item.type === "custom_tool_call") {
    return {
      type: "tool", callId, name: string(item.tool) ?? string(item.name) ?? "shell",
      status,
      input: display(item.arguments ?? item.input ?? item.command), output: display(item.aggregatedOutput ?? item.result ?? item.contentItems ?? item.error),
    };
  }
}
export function threadMessages(source: unknown, models?: ReadonlyMap<string, string>): HarnessMessage[] {
  const turns = record(record(source)?.thread)?.turns;
  if (!Array.isArray(turns)) return [];
  return turns.flatMap(codexTurnMessages).map(message => withObservedModel(message, models));
}

function withObservedModel(message: HarnessMessage, models?: ReadonlyMap<string, string>): HarnessMessage {
  const observedModel = message.role === "assistant" && models?.get(message.id);
  return observedModel ? { ...message, observedModel } : message;
}

export function codexTurnMessages(turn: unknown, turnIndex = 0): HarnessMessage[] {
  const items = record(turn)?.items;
  if (!Array.isArray(items)) return [];
  return items.flatMap((entry, itemIndex): HarnessMessage[] => {
    const item = record(entry);
    if (!item) return [];
    const id = string(item.id) ?? `turn-${turnIndex}-item-${itemIndex}`;
    if (item.type === "userMessage") {
      const parts = textParts(item.content);
      return parts.length ? [{ id, role: "user", parts }] : [];
    }
    if (item.type === "agentMessage" && typeof item.text === "string" && item.text) {
      return [{ id, role: "assistant", parts: [{ type: "text", text: item.text }] }];
    }
    if (item.type === "reasoning") {
      const text = Array.isArray(item.summary) ? item.summary.filter((value) => typeof value === "string").join("\n") : string(item.text);
      if (text) return [{ id, role: "assistant", parts: [{ type: "reasoning", text }] }];
    }
    const tool = codexTool(item);
    return tool ? [{ id, role: "assistant", parts: [tool] }] : [];
  });
}

async function rollouts(dir: string, suffix: string, allowMissing = true): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" && allowMissing) return [];
    throw error;
  });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await rollouts(path, suffix));
    if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(suffix)) files.push(path);
  }
  return files;
}
function parse(line: string) {
  try { return record(JSON.parse(line)); } catch { return undefined; }
}
export async function listCodexRollouts({ environment, limit = 50, cwd }: HarnessListNativeSessionsOptions) {
  const files = await rollouts(join(codexHistoryHome(environment), "sessions"), ".jsonl", !configuredHome(environment));
  const candidates = (await Promise.all(files.map(async (file) =>
    ({ file, time: (await stat(file).catch(() => undefined))?.mtimeMs ?? 0 }))))
    .filter((row) => row.time).sort((a, b) => b.time - a.time);
  const results = [];
  for (const { file, time } of candidates) {
    if (results.length >= limit) break;
    const fd = await open(file, "r").catch(() => undefined);
    if (!fd) continue;
    try {
      const buffer = Buffer.alloc(256 * 1024);
      const { bytesRead } = await fd.read(buffer);
      const entry = parse(buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0]);
      const meta = entry?.type === "session_meta" ? record(entry.payload) : undefined;
      const nativeSessionId = string(meta?.id), directory = string(meta?.cwd);
      if (!nativeSessionId || (cwd && (!directory || !isAbsolute(directory) || !isPathWithin(cwd, directory)))) continue;
      try { checkNativeSessionId(nativeSessionId); } catch { continue; }
      results.push({ nativeSessionId, cwd: directory, createdAt: string(meta?.timestamp ?? entry?.timestamp),
        updatedAt: new Date(time).toISOString(), sourceDir: dirname(file) });
    } finally { await fd.close(); }
  }
  return results;
}

export function codexRolloutOffset(id?: string): number | undefined {
  const match = id && /^rollout-(\d+)$/.exec(id);
  const offset = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(offset) ? offset : undefined;
}

function rolloutMessages(lines: { offset: number; text: string }[]) {
  const messages: HarnessMessage[] = [];
  const tools = new Map<string, ToolPart>();
  for (const { offset, text: line } of lines) {
    const row = parse(line);
    if (row?.type !== "response_item") continue;
    const item = record(row.payload);
    if (!item) continue;
    const id = string(item.id) ?? `rollout-${offset}`, createdAt = string(row.timestamp);
    if (item.type === "message" && (item.role === "user" || item.role === "assistant")) {
      const parts = textParts(item.content);
      if (parts.length) messages.push({ id, createdAt, role: item.role, parts });
    } else if (item.type === "reasoning") {
      const text = textParts(item.summary).map((part) => part.type === "text" ? part.text : "").join("\n");
      if (text) messages.push({ id, createdAt, role: "assistant", parts: [{ type: "reasoning", text }] });
    } else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
      const tool = tools.get(string(item.call_id) ?? "");
      if (tool) { tool.status = "completed"; tool.output = display(item.output); }
    } else {
      const tool = codexTool(item);
      if (tool) {
        if (tool.callId) tools.set(tool.callId, tool);
        messages.push({ id, createdAt, role: "assistant", parts: [tool] });
      }
    }
  }
  return messages;
}

export async function findCodexRolloutFile(home: string, nativeSessionId: string): Promise<string | null> {
  const suffix = "-" + checkNativeSessionId(nativeSessionId) + ".jsonl";
  async function find(dir: string): Promise<string | null> {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "EACCES" || error.code === "EPERM") return [];
      throw error;
    });
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        const file = await find(path);
        if (file) return file;
      } else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(suffix) &&
        (await lstat(path).catch(() => undefined))?.isFile()) {
        return path;
      }
    }
    return null;
  }
  return await find(join(home, "sessions")) ?? find(join(home, "archived_sessions"));
}

export async function codexTurnModels(home: string, path: unknown, threadId: string, start = 0) {
  if (!path) {
    try {
      const suffix = "-" + checkNativeSessionId(threadId) + ".jsonl";
      const active = await rollouts(join(home, "sessions"), suffix);
      const candidates = active.length ? active : await rollouts(join(home, "archived_sessions"), suffix);
      if (candidates.length === 1) path = candidates[0];
    } catch {
      // Native history is optional, including for sessions that cannot be rediscovered.
    }
  }
  return readCodexTurnModels(home, path, threadId, start);
}

export async function readCodexRollout(home: string, nativeSessionId: string, options: HarnessHistoryOptions) {
  const file = await findCodexRolloutFile(home, nativeSessionId);
  if (!file) return pageHistory([], options);
  const models = await readCodexTurnModels(home, file, nativeSessionId);
  const fd = await open(file, "r");
  const { limit } = options;
  const beforeOffset = codexRolloutOffset(options.beforeId);
  let beforeId = beforeOffset === undefined ? options.beforeId : undefined;
  let latest: HarnessHistoryResult | undefined;
  try {
    const { size } = await fd.stat();
    for (let end = Math.min(beforeOffset ?? size, size); end > 0;) {
      const { lines, previousEnd } = await readJsonlWindow(fd, end, 8 * 1024 * 1024);
      const messages = rolloutMessages(lines).map(message => withObservedModel(message, models.items));
      const cursor = beforeId === undefined ? messages.length : messages.findIndex(({ id }) => id === beforeId);
      if (cursor >= 0) {
        beforeId = undefined;
        if (cursor > 0) return pageHistory(messages.slice(0, cursor), { limit }, previousEnd > 0);
      } else if (!latest && messages.length) {
        latest = pageHistory(messages, { limit }, previousEnd > 0);
      }
      end = previousEnd;
    }
  } finally { await fd.close(); }
  if (beforeId && latest) {
    latest.messages.at(-1)?.parts.unshift({ type: "notice", level: "info",
      text: "已切换到 Codex 离线记录，已定位到最新一页。可从此处继续查看更早消息。" });
    return latest;
  }
  return pageHistory([]);
}
