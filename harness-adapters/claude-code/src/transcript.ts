import { randomUUID } from "node:crypto";
import { copyFile, link, lstat, open, readdir, readFile, realpath, rename, rm, rmdir, stat, utimes } from "node:fs/promises";
import type { Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { failedPrecondition, type HarnessEnvironmentSpec, type HarnessHistoryOptions, type HarnessListNativeSessionsOptions,
  type HarnessMessage, type HarnessMessagePart, type HarnessTurnEvent, type HarnessTurnResult,
  type HarnessTurnToolCall, type HarnessTurnUsage } from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, isPathWithin } from "@vortex-of-ai/ai-tide-core";
import { checkNativeSessionId, pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import { CLAUDE_TARGET_ID } from "./location.js";
import { BlockingQuestionWatchdog, QUESTION_TOOL_WARN_DELAY_MS } from "./question-watch.js";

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

export interface ClaudeUsageSample {
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
}

const nonNeg = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;

const nativeCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export function extractClaudeUsage(raw: unknown, { native = false } = {}): ClaudeUsageSample | undefined {
  const usage = asRecord(raw);
  if (!usage) return undefined;
  const count = native ? nativeCount : nonNeg;
  const creation = asRecord(usage.cache_creation);
  const shortCache = count(creation?.ephemeral_5m_input_tokens);
  const longCache = count(creation?.ephemeral_1h_input_tokens);
  const tierTotal = creation && (!native || (shortCache !== undefined && longCache !== undefined))
    ? (shortCache ?? 0) + (longCache ?? 0) : undefined;
  const inputTokens = count(usage.input_tokens ?? usage.prompt_tokens);
  const cacheReadTokens = count(usage.cache_read_input_tokens);
  const cacheWriteTokens = count(usage.cache_creation_input_tokens) ?? count(tierTotal);
  const outputTokens = count(usage.output_tokens ?? usage.completion_tokens);
  const thinkingTokens = count(asRecord(usage.output_tokens_details)?.thinking_tokens)
    ?? count(asRecord(usage.completion_tokens_details)?.thinking_tokens);
  const sample = { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens,
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}) };
  return Object.values(sample).some(value => value !== undefined) ? sample : undefined;
}

export function extractClaudeModelWindows(msg: Record<string, unknown>): Map<string, number> {
  const out = new Map<string, number>();
  const modelUsage = asRecord(msg.modelUsage);
  if (!modelUsage) return out;
  for (const [model, raw] of Object.entries(modelUsage)) {
    const win = nonNeg(asRecord(raw)?.contextWindow);
    if (win && win > 0) out.set(model, win);
  }
  return out;
}

export function claudeContextWindow(windows: ReadonlyMap<string, number>, model: string): number | undefined {
  const normalized = (name: string) => name.replace(/\[[^\[\]\r\n]+\]$/, "");
  const key = normalized(model);
  const exact = windows.get(model) ?? windows.get(key);
  if (exact !== undefined) return exact;
  const candidates = new Set([...windows].filter(([name]) => normalized(name) === key).map(([, window]) => window));
  return candidates.size === 1 ? candidates.values().next().value : undefined;
}

const usageKeys = ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "thinkingTokens"] as const;
const inputKeys = ["inputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;

type ClaudeStep = {
  usage: ClaudeUsageSample;
  sawDelta: boolean;
  stopped: boolean;
  expectsTool?: boolean;
};
type TurnEvidence = Pick<HarnessTurnResult, "turnUsage" | "toolObservable" | "toolCalls">;

class ClaudeTurnEvidence {
  private readonly steps = new Map<string, ClaudeStep>();
  private readonly calls = new Map<string, { name: string; stepId: string }>();
  private readonly outcomes = new Map<string, HarnessTurnToolCall["status"]>();
  private readonly childParents = new Set<string>();
  private activeStepId?: string;
  private incomplete = false;
  private usageIdMismatch = false;
  private uncertainTools = false;

  consume(frame: Record<string, unknown>, turnId: string) {
    if (frame.parent_tool_use_id != null) {
      const id = asString(frame.parent_tool_use_id);
      if (id) this.childParents.add(id);
      else this.uncertainTools = true;
      return;
    }
    const owner = asString(frame.user_message_uuid);
    const owners = frame.user_message_uuids;
    if ((owner && owner !== turnId) || (Array.isArray(owners) && owners.some(id => id !== turnId))) {
      this.incomplete = true;
      return;
    }

    if (frame.type === "stream_event") {
      const event = asRecord(frame.event);
      if (event) this.consumeStream(frame, event);
    } else if (frame.type === "assistant") {
      const message = asRecord(frame.message);
      const id = asString(message?.id);
      if (!id || !this.steps.has(id)) this.incomplete = true;
      if (Array.isArray(message?.content)) {
        for (const part of message.content) this.toolUse(asRecord(part), id);
      }
    } else if (frame.type === "user") {
      const message = asRecord(frame.message);
      if (!Array.isArray(message?.content)) return;
      for (const part of message.content) {
        const block = asRecord(part);
        if (block?.type !== "tool_result") continue;
        const id = asString(block.tool_use_id);
        if (!id || this.outcomes.has(id) || (block.is_error !== undefined && typeof block.is_error !== "boolean")) {
          this.uncertainTools = true;
          continue;
        }
        this.outcomes.set(id, block.is_error === true ? "error" : "completed");
      }
    }
  }

  private checkUsageMessageId(frame: Record<string, unknown>, expected: string): boolean {
    const matches = !Object.hasOwn(frame, "api_message_id") || frame.api_message_id === expected;
    if (!matches) this.usageIdMismatch = true;
    return matches;
  }

  private consumeStream(frame: Record<string, unknown>, event: Record<string, unknown>) {
    if (event.type === "message_start") {
      const message = asRecord(event.message);
      const id = asString(message?.id);
      if (!id || this.activeStepId !== undefined) {
        this.incomplete = true;
        return;
      }
      this.activeStepId = id;
      this.checkUsageMessageId(frame, id);
      const initial = extractClaudeUsage(message?.usage, { native: true });
      const prior = this.steps.get(id);
      if (prior && inputKeys.some(key => initial?.[key] !== prior.usage[key])) this.incomplete = true;
      if (!prior) {
        const usage: ClaudeUsageSample = {};
        for (const key of inputKeys) usage[key] = initial?.[key];
        this.steps.set(id, { usage, sawDelta: false, stopped: false });
      }
    } else if (event.type === "content_block_start") {
      this.toolUse(asRecord(event.content_block), this.activeStepId);
    } else if (event.type === "message_delta" || event.type === "message_stop") {
      const id = this.activeStepId;
      const step = id ? this.steps.get(id) : undefined;
      if (!id || !step) {
        this.incomplete = true;
        return;
      }
      const usageIdMatches = this.checkUsageMessageId(frame, id);
      if (event.type === "message_stop") {
        step.stopped = true;
        this.activeStepId = undefined;
      } else {
        if (asRecord(event.delta)?.stop_reason === "tool_use") step.expectsTool = true;
        if (!usageIdMatches) return;
        const usage = extractClaudeUsage(event.usage, { native: true });
        step.sawDelta = true;
        // Claude streams cumulative values for the current message.
        for (const key of usageKeys) if (usage?.[key] !== undefined) step.usage[key] = usage[key];
      }
    }
  }

  private toolUse(block: Record<string, unknown> | null, stepId: string | null | undefined) {
    const type = asString(block?.type);
    if (type === "server_tool_use" || type === "mcp_tool_use") this.uncertainTools = true;
    if (type !== "tool_use") return;
    const id = asString(block?.id), name = asString(block?.name);
    const previous = id ? this.calls.get(id) : undefined;
    if (!id || !name || !stepId || (previous && (previous.name !== name || previous.stepId !== stepId))) {
      this.uncertainTools = true;
      return;
    }
    this.calls.set(id, { name, stepId });
  }

  result(frame: Record<string, unknown>): TurnEvidence {
    const steps = [...this.steps.values()];
    if (this.incomplete || this.activeStepId || steps.length === 0 || steps.some(step => !step.stopped) ||
        (frame.num_turns !== undefined && frame.num_turns !== steps.length)) return {};
    const turnUsage = !this.usageIdMismatch && this.matchesBegunMessages(frame) && steps.every(step => step.sawDelta)
      ? this.reconcileUsage(steps, extractClaudeUsage(frame.usage, { native: true })) : undefined;
    const toolCalls = this.pairedCalls(frame.permission_denials);
    return { ...(turnUsage ? { turnUsage } : {}), ...(toolCalls ? { toolObservable: true, toolCalls } : {}) };
  }

  private matchesBegunMessages(frame: Record<string, unknown>): boolean {
    if (!Object.hasOwn(frame, "begun_message_ids")) return true;
    const begun = frame.begun_message_ids;
    if (!Array.isArray(begun) || begun.length !== this.steps.size) return false;
    const ids = new Set(begun);
    return ids.size === this.steps.size && [...this.steps.keys()].every(id => ids.has(id));
  }

  private reconcileUsage(steps: ClaudeStep[], totals: ClaudeUsageSample | undefined): HarnessTurnUsage | undefined {
    if (!totals) return;
    const matched: ClaudeUsageSample = {};
    for (const key of usageKeys) {
      const total = totals[key];
      if (total === undefined) continue;
      let observed = 0;
      for (const step of steps) {
        const value = step.usage[key];
        if (value === undefined) {
          observed = NaN;
          break;
        }
        observed += value;
      }
      if (Number.isNaN(observed)) continue;
      if (!Number.isSafeInteger(observed) || observed !== total) return;
      matched[key] = total;
    }
    const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, thinkingTokens } = matched;
    const fullInput = inputTokens !== undefined && cacheReadTokens !== undefined && cacheWriteTokens !== undefined
      ? nativeCount(inputTokens + cacheReadTokens + cacheWriteTokens) : undefined;
    if ([fullInput, cacheReadTokens, cacheWriteTokens, outputTokens, thinkingTokens].every(value => value === undefined)) return;
    return {
      source: "claude_stream_message_dedup_verified_result", responseIds: [...this.steps.keys()],
      ...(fullInput !== undefined ? { inputTokens: fullInput } : {}),
      ...(cacheReadTokens !== undefined ? { cachedInputTokens: cacheReadTokens } : {}),
      ...(cacheWriteTokens !== undefined ? { cacheWriteInputTokens: cacheWriteTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(thinkingTokens !== undefined ? { reasoningOutputTokens: thinkingTokens } : {}),
    };
  }

  private pairedCalls(denials: unknown): HarnessTurnToolCall[] | undefined {
    if (this.uncertainTools || this.calls.size !== this.outcomes.size ||
        (denials != null && (!Array.isArray(denials) || denials.length > 0)) ||
        [...this.childParents].some(id => !this.calls.has(id))) return;
    const calls: HarnessTurnToolCall[] = [];
    const pairedSteps = new Set<string>();
    for (const [callId, { name, stepId }] of this.calls) {
      const status = this.outcomes.get(callId);
      if (!status) return;
      calls.push({ callId, name, status });
      pairedSteps.add(stepId);
    }
    for (const [id, step] of this.steps) if (step.expectsTool && !pairedSteps.has(id)) return;
    return calls;
  }
}

export class ClaudeTurnStream {
  private streamedText = "";
  private nextTextBlock = false;
  private partial = { text: "", reasoning: "" };
  private readonly toolNames = new Map<string, string>();
  private evidence = new ClaudeTurnEvidence();
  private readonly questionWatch: BlockingQuestionWatchdog;
  private stepModel?: string;
  private stepFirstDeltaAt?: number;
  private stepLastDeltaAt?: number;
  private stepReportedStream = false;

  constructor(
    private readonly emit: (event: HarnessTurnEvent) => void,
    private readonly onStepUsage?: (info: { model?: string; usage: ClaudeUsageSample; streamDurationMs?: number }) => void,
    questionWarnDelayMs = QUESTION_TOOL_WARN_DELAY_MS,
  ) {
    this.questionWatch = new BlockingQuestionWatchdog(emit, "Claude Code", questionWarnDelayMs);
  }

  reset(): void {
    this.streamedText = "";
    this.nextTextBlock = false;
    this.partial = { text: "", reasoning: "" };
    this.toolNames.clear();
    this.evidence = new ClaudeTurnEvidence();
    this.questionWatch.clear();
    this.stepModel = undefined;
    this.stepFirstDeltaAt = undefined;
    this.stepLastDeltaAt = undefined;
    this.stepReportedStream = false;
  }

  terminalEvidence(frame: Record<string, unknown>): TurnEvidence {
    return this.evidence.result(frame);
  }

  private emitTool(event: Extract<HarnessTurnEvent, { type: "tool-update" }>): void {
    this.questionWatch.observeToolUpdate(event);
    this.emit(event);
  }

  consume(msg: Record<string, unknown>, messageId: string, target: { text: string; servedModel?: string }): void {
    this.evidence.consume(msg, messageId);
    if (msg.parent_tool_use_id != null) return;
    if (msg.type === "stream_event") {
      const event = asRecord(msg.event);
      const delta = asRecord(event?.delta);
      if (event?.type === "message_start") {
        this.nextTextBlock = true;
        this.partial = { text: "", reasoning: "" };
        this.stepFirstDeltaAt = undefined;
        this.stepLastDeltaAt = undefined;
        this.stepReportedStream = false;
        const message = asRecord(event.message);
        const model = asString(message?.model) ?? undefined;
        if (model) {
          this.stepModel = model;
          target.servedModel = model;
        }
        const usage = extractClaudeUsage(message?.usage);
        if (usage && (usage.inputTokens !== undefined || usage.cacheReadTokens !== undefined || usage.cacheWriteTokens !== undefined)) {
          this.onStepUsage?.({
            model: this.stepModel,
            usage: { inputTokens: usage.inputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens },
          });
        }
      }
      if (event?.type === "content_block_start") {
        const block = asRecord(event.content_block);
        if (block?.type === "text") this.nextTextBlock = true;
        for (const part of extractParts([block])) {
          if (part.type === "tool") {
            if (part.callId) this.toolNames.set(part.callId, part.name);
            this.emitTool({ type: "tool-update", messageId, callId: part.callId, name: part.name, status: "running" });
          } else if (part.type === "text" || part.type === "reasoning") {
            this.streamDelta(messageId, part.type, part.text);
          }
        }
      }
      if (delta?.type === "text_delta" && typeof delta.text === "string") this.streamDelta(messageId, "text", delta.text);
      if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") this.streamDelta(messageId, "reasoning", delta.thinking);
      if (event?.type === "message_delta") {
        const usage = extractClaudeUsage(event.usage);
        if (usage?.outputTokens !== undefined) {
          const streamDurationMs = this.stepFirstDeltaAt !== undefined && this.stepLastDeltaAt !== undefined && this.stepLastDeltaAt > this.stepFirstDeltaAt
            ? this.stepLastDeltaAt - this.stepFirstDeltaAt
            : undefined;
          this.stepReportedStream = true;
          this.onStepUsage?.({ model: this.stepModel, usage: { outputTokens: usage.outputTokens }, streamDurationMs });
        }
      }
      return;
    }
    if (msg.type === "user") {
      for (const result of toolResults(asRecord(msg.message)?.content)) {
        const name = this.toolNames.get(result.callId);
        if (name) this.emitTool({ type: "tool-update", messageId, name, ...result });
        this.toolNames.delete(result.callId);
      }
      return;
    }
    if (msg.type === "assistant") {
      const body = asRecord(msg.message);
      const model = asString(body?.model);
      if (model) {
        this.stepModel = model;
        target.servedModel = model;
      }
      const usage = extractClaudeUsage(body?.usage);
      if (usage) {
        const streamDurationMs = !this.stepReportedStream && this.stepFirstDeltaAt !== undefined && this.stepLastDeltaAt !== undefined && this.stepLastDeltaAt > this.stepFirstDeltaAt
          ? this.stepLastDeltaAt - this.stepFirstDeltaAt
          : undefined;
        this.onStepUsage?.({
          model: this.stepModel,
          usage: this.stepReportedStream
            ? { inputTokens: usage.inputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens }
            : usage,
          streamDurationMs,
        });
      }
      for (const part of extractParts(body?.content)) {
        if (part.type === "text" && part.text) {
          target.text += this.paragraph(target.text, part.text);
          this.completeDelta(messageId, "text", part.text);
        } else if (part.type === "reasoning") {
          this.completeDelta(messageId, "reasoning", part.text);
        } else if (part.type === "tool") {
          if (part.callId) this.toolNames.set(part.callId, part.name);
          this.emitTool({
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

  private paragraph(previous: string, next: string) {
    const lines = (previous.match(/\n+$/)?.[0].length ?? 0) + (next.match(/^\n+/)?.[0].length ?? 0);
    return (previous ? "\n".repeat(Math.max(0, 2 - lines)) : "") + next;
  }

  private textDelta(messageId: string, delta: string, boundary: boolean) {
    const text = boundary ? this.paragraph(this.streamedText, delta) : delta;
    this.nextTextBlock = false;
    this.streamedText += text;
    this.emit({ type: "text-delta", messageId, delta: text });
  }

  private streamDelta(messageId: string, kind: "text" | "reasoning", delta: string) {
    this.partial[kind] += delta;
    if (delta) {
      const now = Date.now();
      if (this.stepFirstDeltaAt === undefined) this.stepFirstDeltaAt = now;
      this.stepLastDeltaAt = now;
      if (kind === "text") this.textDelta(messageId, delta, this.nextTextBlock);
      else this.emit({ type: "reasoning-delta", messageId, delta });
    }
  }
  private completeDelta(messageId: string, kind: "text" | "reasoning", text: string) {
    const streamed = this.partial[kind];
    if (streamed.startsWith(text)) {
      this.partial[kind] = streamed.slice(text.length);
      return;
    }
    this.partial[kind] = "";
    const delta = text.startsWith(streamed) ? text.slice(streamed.length) : text;
    if (!delta) return;
    if (kind === "text") this.textDelta(messageId, delta, !streamed);
    else this.emit({ type: "reasoning-delta", messageId, delta });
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

async function transcriptFile(configDir: string, filename: string) {
  for (const project of await projectDirs(configDir)) {
    const file = join(project, filename);
    const info = await lstat(file).catch(() => undefined);
    if (info?.isFile()) return { file, info };
  }
}

export async function findClaudeTranscriptFile(configDir: string, nativeSessionId: string, historyDir?: string): Promise<string | null> {
  const filename = checkNativeSessionId(nativeSessionId) + ".jsonl";
  const source = await transcriptFile(configDir, filename) ?? (historyDir ? await transcriptFile(historyDir, filename) : undefined);
  return source?.file ?? null;
}

async function copyTranscript(root: string, source: { file: string; info: Stats }) {
  const dir = await realpath(await ensureDir(join(root, "projects", basename(dirname(source.file)))));
  if (!isPathWithin(await realpath(root), dir)) throw failedPrecondition("Claude history left its session profile.");
  const target = join(dir, basename(source.file));
  const saved = await lstat(target).catch(() => undefined);
  if (saved?.isFile() && saved.dev === source.info.dev && saved.ino === source.info.ino) return target;
  const temp = join(dir, "." + randomUUID() + ".jsonl");
  try {
    try { await link(source.file, temp); }
    catch (error) {
      if (!["EXDEV", "EPERM", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await copyFile(source.file, temp);
      await utimes(temp, source.info.atime, source.info.mtime);
    }
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
  return target;
}

export async function preserveClaudeHistory(configDir: string, historyDir: string, nativeSessionId: string, removeSource: boolean) {
  const filename = checkNativeSessionId(nativeSessionId) + ".jsonl";
  const source = await transcriptFile(configDir, filename);
  if (!source) return;
  const target = await copyTranscript(historyDir, source);
  if (!removeSource || join(await realpath(dirname(source.file)), filename) === target) return;
  await rm(source.file, { force: true });
  await rmdir(dirname(source.file)).catch((error: NodeJS.ErrnoException) => {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code ?? "")) throw error;
  });
}

export async function restoreClaudeHistory(configDir: string, historyDir: string, nativeSessionId: string) {
  const filename = checkNativeSessionId(nativeSessionId) + ".jsonl";
  if (await transcriptFile(configDir, filename)) return false;
  const source = await transcriptFile(historyDir, filename);
  if (!source) return false;
  await copyTranscript(configDir, source);
  return true;
}

export async function readClaudeHistory(configDir: string, nativeSessionId: string, options: HarnessHistoryOptions, historyDir?: string) {
  const filename = checkNativeSessionId(nativeSessionId) + ".jsonl";
  const source = (historyDir ? await transcriptFile(historyDir, filename) : undefined) ?? await transcriptFile(configDir, filename);
  const messages: HarnessMessage[] = [];
  const tools = new Map<string, ToolPart>();
  if (source) {
    const raw = await readFile(source.file, "utf8");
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
      if (parts.length) {
        const modelId = asString(body?.model) ?? undefined;
        messages.push({
          id: asString(entry.uuid) ?? asString(body?.id) ?? `line-${index}`, role: entry.type, parts,
          createdAt: asString(entry.timestamp) ?? undefined, modelId,
          ...(entry.type === "assistant" && modelId ? { observedModel: modelId } : {}),
        });
      }
    }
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
