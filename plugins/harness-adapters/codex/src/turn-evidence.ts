import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { HarnessTurnResult, HarnessTurnToolCall } from "@vortex-of-ai/ai-law-contracts";
import { isPathWithin } from "@vortex-of-ai/ai-tide-core";
import { asRecord, asString } from "./app-server.js";
import { findCodexRolloutFile } from "./history.js";

const source = "codex_native_jsonl_dedup_response_id";
const counters = {
  input_tokens: "inputTokens",
  output_tokens: "outputTokens",
  total_tokens: "totalTokens",
  cached_input_tokens: "cachedInputTokens",
  cache_write_input_tokens: "cacheWriteInputTokens",
  reasoning_output_tokens: "reasoningOutputTokens",
} as const;
const calls = new Set(["function_call", "custom_tool_call", "mcp_tool_call"]);
const outputs = new Set(["function_call_output", "custom_tool_call_output", "mcp_tool_call_output"]);
type Usage = Partial<Record<keyof typeof counters, number>>;
type Evidence = Pick<HarnessTurnResult, "turnUsage" | "toolObservable" | "toolCalls" | "nativeReasoningEffort"> & { finalAnswer?: string };

function nativeCounters(raw: unknown): Usage | undefined {
  const record = asRecord(raw);
  if (!record) return;
  const usage: Usage = {};
  for (const key of Object.keys(counters) as (keyof Usage)[]) {
    if (!Object.hasOwn(record, key)) continue;
    const value = record[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return;
    usage[key] = value;
  }
  return usage;
}

function aggregate(responses: Map<string, Usage>): Usage | undefined {
  const usage: Usage = {};
  for (const key of Object.keys(counters) as (keyof Usage)[]) {
    let sum = 0, complete = true;
    for (const response of responses.values()) {
      const value = response[key];
      if (value === undefined) { complete = false; break; }
      sum += value;
    }
    if (!Number.isSafeInteger(sum)) return;
    if (complete) usage[key] = sum;
  }
  return usage;
}

// An exec wrapper can attest one MCP call when its entire input is a literal
// invocation of a configured server and the native tool output contains a MCP result.
function wrappedMcpName(input: unknown, servers: ReadonlySet<string>) {
  if (typeof input !== "string") return;
  const call = /^\s*text\(await\s+tools\.(mcp__[a-zA-Z0-9_]+)\(([^]*?)\)\)\s*;?\s*$/.exec(input);
  if (!call || ![...servers].some(server => call[1].startsWith("mcp__" + server.replace(/[^a-zA-Z0-9_]/g, "_") + "__"))) return;
  try { if (asRecord(JSON.parse(call[2]))) return call[1]; } catch { /* Unsupported invocation shape. */ }
}
function wrappedMcpResult(output: unknown) {
  if (!Array.isArray(output) || output.length !== 2 ||
      !asString(asRecord(output[0])?.text)?.startsWith("Script completed\n")) return;
  const text = asString(asRecord(output[1])?.text);
  if (!text) return;
  try {
    const value = asRecord(JSON.parse(text));
    if (value && Array.isArray(value.content)) return { error: value.isError === true };
  } catch { /* The output is not a structured MCP result. */ }
}

// A null result means the app-server may still be flushing this turn. An empty result is inconclusive evidence.
async function readTurn(path: string, threadId: string, turnId: string, servers: ReadonlySet<string>): Promise<Evidence | null> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 64 * 1024 * 1024) return {};
    const responses = new Map<string, Usage>();
    const tools = new Map<string, HarnessTurnToolCall>();
    const results = new Map<string, { line: number; error: boolean; wrapped?: { error: boolean } }>();
    const wrapped = new Map<string, string>();
    const effort = new Map<string, number>();
    let header = false, started = false, certainTools = true, lineNumber = 0;
    let finalAnswer: string | undefined;
    for await (const line of file.readLines({ autoClose: false })) {
      lineNumber++;
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { return {}; }
      const value = asRecord(entry?.payload);
      if (!header) {
        if (entry?.type !== "session_meta" || value?.id !== threadId) return {};
        header = true;
        continue;
      }
      if (!value) continue;
      if (entry.type === "session_meta") return {};
      if (entry.type === "event_msg" && value.type === "task_started") {
        if (started) return {};
        started = value.turn_id === turnId;
        continue;
      }
      if (!started) continue;
      if (entry.type === "turn_context" && value.turn_id === turnId &&
          typeof value.effort === "string" && /^[a-z][a-z_-]{0,31}$/.test(value.effort)) {
        if (!effort.has(value.effort)) effort.set(value.effort, lineNumber);
      }
      if (entry.type === "event_msg" && value.type === "task_complete") {
        if (value.turn_id !== turnId) return {};
        const usage = responses.size ? aggregate(responses) : undefined;
        const toolCalls = [...tools.values()].flatMap(call => {
          const result = results.get(call.callId);
          return result ? [{ ...call, name: result.wrapped ? wrapped.get(call.callId) ?? call.name : call.name,
            status: result.error || result.wrapped?.error ? "error" as const : call.status, outputLine: result.line }] : [];
        });
        const [native] = effort;
        return {
          ...(finalAnswer && finalAnswer === value.last_agent_message && { finalAnswer }),
          ...(effort.size === 1 && { nativeReasoningEffort: {
            value: native[0], source: "codex_native_turn_context", sourceLine: native[1],
          } }),
          ...(usage && Object.keys(usage).length && {
            turnUsage: { source, responseIds: [...responses.keys()],
              ...Object.fromEntries(Object.entries(usage).map(([key, value]) => [counters[key as keyof Usage], value])) },
          }),
          ...(certainTools && toolCalls.length === tools.size && results.size === tools.size &&
            { toolObservable: true, toolCalls }),
        };
      }
      if (entry.type === "token_usage_record") {
        if (value.turn_id !== turnId || value.thread_id !== threadId) return {};
        const id = asString(value.response_id);
        const current = nativeCounters(value.usage), cumulative = nativeCounters(value.turn_token_usage);
        if (!id || !current || !cumulative || responses.has(id) && !isDeepStrictEqual(responses.get(id), current)) return {};
        responses.set(id, current);
        if (!isDeepStrictEqual(aggregate(responses), cumulative)) return {};
      }
      if (entry.type !== "response_item") continue;
      const kind = asString(value.type) ?? "";
      if (kind === "message" && value.role === "assistant" && value.phase === "final_answer") {
        finalAnswer = Array.isArray(value.content) ? value.content.map(asRecord)
          .filter(part => part?.type === "output_text").map(part => asString(part?.text) ?? "").join("") : undefined;
      }
      const callId = asString(value.call_id);
      if (calls.has(kind)) {
        const name = asString(value.name);
        if (!callId || !name || tools.has(callId)) certainTools = false;
        else {
          tools.set(callId, { callId, name, status: "completed", sourceLine: lineNumber });
          const mcp = kind === "custom_tool_call" && name === "exec" && wrappedMcpName(value.input, servers);
          if (mcp) wrapped.set(callId, mcp);
        }
      } else if (outputs.has(kind)) {
        if (!callId || results.has(callId)) certainTools = false;
        else results.set(callId, { line: lineNumber, error: value.is_error === true || asRecord(value.output)?.is_error === true,
          ...(wrapped.has(callId) && { wrapped: wrappedMcpResult(value.output) }) });
      } else if (callId || kind.endsWith("_call") || kind.endsWith("_call_output")) {
        certainTools = false;
      }
    }
    return null;
  } finally { await file.close(); }
}

export async function codexTurnEvidence(home: string, hint: string | undefined, threadId: string, turnId: string,
  servers: ReadonlySet<string> = new Set()): Promise<Evidence> {
  try {
    for (let attempt = 0; attempt < 9; attempt++) {
      const path = hint ?? await findCodexRolloutFile(home, threadId);
      if (path) {
        const canonical = await realpath(path).catch(() => undefined);
        if (canonical) {
          const root = await realpath(home);
          if (!isPathWithin(join(root, "sessions"), canonical) || !basename(path).endsWith("-" + threadId + ".jsonl")) return {};
          const evidence = await readTurn(path, threadId, turnId, servers);
          if (evidence) return evidence;
        }
      }
      await delay(50);
    }
  } catch {
    // Missing native evidence leaves optional fields absent.
  }
  return {};
}
