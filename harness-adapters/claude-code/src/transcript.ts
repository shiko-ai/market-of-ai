import { lstat, open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { HarnessEnvironmentSpec, HarnessHistoryOptions, HarnessListNativeSessionsOptions, HarnessMessage, HarnessMessagePart, HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";
import { isPathWithin } from "@vortex-of-ai/ai-tide-core";
import { checkNativeSessionId, pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import { CLAUDE_TARGET_ID } from "./location.js";

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
export function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
function configuredDir(environment?: HarnessEnvironmentSpec) {
  return environment?.configDir ?? environment?.homeDir ?? environment?.env?.CLAUDE_CONFIG_DIR;
}
export function claudeConfigDir(environment?: HarnessEnvironmentSpec) {
  return resolve(configuredDir(environment) ??
    join(environment?.env?.HOME ?? homedir(), ".claude"));
}
export type ToolPart = Extract<HarnessMessagePart, { type: "tool" }>;
export function extractParts(content: unknown): HarnessMessagePart[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts: HarnessMessagePart[] = [];
  for (const raw of content) {
    const block = asRecord(raw);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string" && block.text) {
      parts.push({ type: "text", text: block.text });
    } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
      parts.push({ type: "reasoning", text: block.thinking });
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      parts.push({ type: "tool", name: block.name, callId: asString(block.id) ?? undefined, status: "running",
        ...(block.input !== undefined ? { input: JSON.stringify(block.input) } : {}) });
    }
  }
  return parts;
}
export function toolResults(content: unknown) {
  if (!Array.isArray(content)) return [];
  return content.flatMap((raw) => {
    const block = asRecord(raw), callId = asString(block?.tool_use_id);
    if (block?.type !== "tool_result" || !callId) return [];
    const output = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
    return [{ callId, status: block.is_error === true ? "error" as const : "completed" as const, output }];
  });
}

export class ClaudeTurnStream {
  private partial = { text: "", reasoning: "" };
  private readonly toolNames = new Map<string, string>();

  constructor(private readonly emit: (event: HarnessTurnEvent) => void) {}

  reset(): void {
    this.partial = { text: "", reasoning: "" };
    this.toolNames.clear();
  }

  consume(msg: Record<string, unknown>, messageId: string, target: { text: string; servedModel?: string }): void {
    if (msg.parent_tool_use_id != null) return;
    if (msg.type === "stream_event") {
      const event = asRecord(msg.event);
      const delta = asRecord(event?.delta);
      if (event?.type === "message_start") this.partial = { text: "", reasoning: "" };
      if (event?.type === "content_block_start") {
        const block = asRecord(event.content_block);
        for (const part of extractParts([block])) {
          if (part.type === "tool") {
            if (part.callId) this.toolNames.set(part.callId, part.name);
            this.emit({ type: "tool-update", messageId, callId: part.callId, name: part.name, status: "running" });
          } else if (part.type === "text" || part.type === "reasoning") {
            this.streamDelta(messageId, part.type, part.text);
          }
        }
      }
      if (delta?.type === "text_delta" && typeof delta.text === "string") this.streamDelta(messageId, "text", delta.text);
      if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") this.streamDelta(messageId, "reasoning", delta.thinking);
      return;
    }
    if (msg.type === "user") {
      for (const result of toolResults(asRecord(msg.message)?.content)) {
        const name = this.toolNames.get(result.callId);
        if (name) this.emit({ type: "tool-update", messageId, name, ...result });
        this.toolNames.delete(result.callId);
      }
      return;
    }
    if (msg.type === "assistant") {
      const body = asRecord(msg.message);
      const model = asString(body?.model);
      if (model) target.servedModel = model;
      for (const part of extractParts(body?.content)) {
        if (part.type === "text") {
          target.text = target.text ? `${target.text}\n${part.text}` : part.text;
          this.completeDelta(messageId, "text", part.text);
        } else if (part.type === "reasoning") {
          this.completeDelta(messageId, "reasoning", part.text);
        } else if (part.type === "tool") {
          if (part.callId) this.toolNames.set(part.callId, part.name);
          this.emit({
            type: "tool-update",
            messageId,
            callId: part.callId,
            name: part.name,
            status: part.status ?? "running",
            input: part.input,
          });
        }
      }
    }
  }

  private streamDelta(messageId: string, kind: "text" | "reasoning", delta: string) {
    this.partial[kind] += delta;
    if (delta) this.emit({ type: kind === "text" ? "text-delta" : "reasoning-delta", messageId, delta });
  }
  private completeDelta(messageId: string, kind: "text" | "reasoning", text: string) {
    const streamed = this.partial[kind];
    if (streamed.startsWith(text)) {
      this.partial[kind] = streamed.slice(text.length);
      return;
    }
    this.partial[kind] = "";
    const delta = text.startsWith(streamed) ? text.slice(streamed.length) : text;
    if (delta) this.emit({ type: kind === "text" ? "text-delta" : "reasoning-delta", messageId, delta });
  }
}

function parseLine(line: string) {
  try { return asRecord(JSON.parse(line)); } catch { return null; }
}
async function projectDirs(configDir: string, allowMissing = true) {
  const projects = join(configDir, "projects");
  const dirs = await readdir(projects, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" && allowMissing) return [];
    throw error;
  });
  return dirs.filter((entry) => entry.isDirectory()).map(({ name }) => join(projects, name));
}

export async function readClaudeHistory(configDir: string, nativeSessionId: string, options: HarnessHistoryOptions) {
  const filename = checkNativeSessionId(nativeSessionId) + ".jsonl";
  const messages: HarnessMessage[] = [];
  const tools = new Map<string, ToolPart>();
  for (const project of await projectDirs(configDir)) {
    const file = join(project, filename);
    if (!(await lstat(file).catch(() => undefined))?.isFile()) continue;
    const raw = await readFile(file, "utf8");
    for (const [index, line] of raw.split("\n").entries()) {
      const entry = parseLine(line);
      if (!entry || (entry.type !== "user" && entry.type !== "assistant") || entry.parent_tool_use_id != null) continue;
      const body = asRecord(entry.message);
      for (const result of toolResults(body?.content)) {
        const tool = tools.get(result.callId);
        if (tool) Object.assign(tool, result);
      }
      const parts = extractParts(body?.content);
      for (const part of parts) if (part.type === "tool" && part.callId) tools.set(part.callId, part);
      if (parts.length) messages.push({
        id: asString(entry.uuid) ?? asString(body?.id) ?? `line-${index}`, role: entry.type, parts,
        createdAt: asString(entry.timestamp) ?? undefined, modelId: asString(body?.model) ?? undefined,
      });
    }
    break;
  }
  return pageHistory(messages, options);
}

export async function listClaudeSessions({ environment, limit = 50, cwd }: HarnessListNativeSessionsOptions) {
  const projects = await projectDirs(claudeConfigDir(environment), !configuredDir(environment));
  const candidates = (await Promise.all(projects.map(async (project) => {
    const entries = await readdir(project, { withFileTypes: true }).catch(() => []);
    return Promise.all(entries.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl")).map(async ({ name }) => {
      const file = join(project, name);
      const info = await stat(file).catch(() => undefined);
      return { file, nativeSessionId: name.slice(0, -6), mtime: info?.mtimeMs ?? 0 };
    }));
  }))).flat().filter((row) => row.mtime).sort((a, b) => b.mtime - a.mtime);
  const items = [];
  for (const row of candidates) {
    if (items.length >= limit) break;
    try { checkNativeSessionId(row.nativeSessionId); } catch { continue; }
    const fd = await open(row.file, "r").catch(() => undefined);
    if (!fd) continue;
    let entry: Record<string, unknown> | null = null;
    try {
      const buffer = Buffer.alloc(256 * 1024);
      const { bytesRead } = await fd.read(buffer);
      for (const line of buffer.subarray(0, bytesRead).toString("utf8").split("\n")) {
        const parsed = parseLine(line);
        if (asString(parsed?.cwd)) { entry = parsed; break; }
      }
    } finally { await fd.close(); }
    const directory = asString(entry?.cwd) ?? undefined;
    if (cwd && (!directory || !isAbsolute(directory) || !isPathWithin(cwd, directory))) continue;
    items.push({ targetId: CLAUDE_TARGET_ID, nativeSessionId: row.nativeSessionId, cwd: directory,
      createdAt: asString(entry?.timestamp) ?? undefined, updatedAt: new Date(row.mtime).toISOString(), sourceDir: dirname(row.file) });
  }
  return items;
}
