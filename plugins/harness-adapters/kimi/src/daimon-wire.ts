import { createHash } from "node:crypto";
import type { HarnessMessage, HarnessMessagePart, HarnessTurnToolCall, HarnessTurnUsage } from "@vortex-of-ai/ai-law-contracts";
import { limitToolFields } from "@vortex-of-ai/ai-tide-core";
import { openDaimonFile, type DaimonConversation } from "./daimon-store.js";
import { asRecord, asString } from "./shared.js";

type Row = Record<string, unknown>;
type Line = { line: number; row: Row };
type Cursor = { bytes: number; lines: number; digest: string; dev: number; ino: number };
type ToolPart = Extract<HarnessMessagePart, { type: "tool" }>;
type Pair = { part: ToolPart; evidence?: HarnessTurnToolCall };
type Step = { id?: string; model?: string; counts?: Counts; tools: Pair[]; toolObservable: boolean };
type Counts = Partial<Record<typeof counters[number], number>>;
export type DaimonTurn = {
  line: number; promptId: string; prompt: string; complete: boolean; text?: string;
  messages: HarnessMessage[]; observedModel?: string; turnUsage?: HarnessTurnUsage;
  toolCalls?: HarnessTurnToolCall[]; contextUsedTokens?: number;
};
export type DaimonWire = { cursor: Cursor; turns: DaimonTurn[] };

const counters = ["inputOther", "inputCacheRead", "inputCacheCreation", "output"] as const;
const eventTypes = new Set(["turn.prompt", "turn.ended", "prompt.completed", "llm.request", "usage.record",
  "token_counting.measured", "agent.message.appended", "step.begin", "step.end", "tool.call", "tool.result"]);
const loopTypes = new Set(["step.begin", "step.end", "tool.call", "tool.result"]);
const integer = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const turnId = (value: unknown) => integer(value) !== undefined || typeof value === "string" && /^\d+$/.test(value) ? String(value) : undefined;

function textBlocks(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.map(asRecord).map(block => block?.type === "text" && typeof block.text === "string" ? block.text : "").join("").trim();
}

function used(counters: Counts): number | undefined {
  const { inputOther, inputCacheRead, inputCacheCreation } = counters;
  if (inputOther === undefined || inputCacheRead === undefined || inputCacheCreation === undefined) return;
  return integer(inputOther + inputCacheRead + inputCacheCreation);
}

function stepCounters(usage: Row | undefined, end: Row, measured: Row | undefined): Counts | undefined {
  const a = asRecord(usage?.usage), b = asRecord(end.usage);
  const snapshot = integer(measured?.tokens);
  if (!a || !b || snapshot === undefined) return;
  const result: Counts = {};
  for (const key of counters) {
    const left = integer(a[key]), right = integer(b[key]);
    if (left !== undefined && right !== undefined && left !== right) return;
    if (left !== undefined && left === right) result[key] = left;
  }
  const input = used(result);
  if (input !== undefined && result.output !== undefined && input + result.output !== snapshot) return;
  return result;
}

function stepTools(rows: Line[], begin: Row, finish: unknown): { tools: Pair[]; toolObservable: boolean } {
  const calls = rows.filter(({ row }) => row.type === "tool.call"), results = rows.filter(({ row }) => row.type === "tool.result");
  const unique = (key: string, list: Line[]) => new Set(list.map(({ row }) => row[key])).size === list.length;
  const validBatch = unique("uuid", calls) && unique("toolCallId", calls) && unique("toolCallId", results);
  const tools = calls.flatMap(({ row, line }): Pair[] => {
    const id = asString(row.toolCallId), name = asString(row.name), uuid = asString(row.uuid);
    if (!id || !name || !uuid || row.stepUuid !== begin.uuid || turnId(row.turnId) !== turnId(begin.turnId) || row.step !== begin.step) return [];
    const match = validBatch && results.find(entry => entry.line > line && entry.row.toolCallId === id && entry.row.parentUuid === uuid);
    const result = match ? asRecord(match.row.result) : null;
    const terminal = result && Object.hasOwn(result, "output") && (result.isError === undefined || typeof result.isError === "boolean");
    const status = result?.isError === true ? "error" : "completed";
    const part = limitToolFields({ type: "tool", name, callId: id, status: terminal ? status : "running",
      input: row.args === undefined ? undefined : JSON.stringify(row.args),
      output: terminal ? (typeof result!.output === "string" ? result!.output : JSON.stringify(result!.output)) : undefined,
    });
    return [{ part, ...(terminal && match && { evidence: { callId: id, name, status, sourceLine: line, outputLine: match.line } }) }];
  });
  return { tools, toolObservable: validBatch && tools.length === calls.length && calls.length === results.length
    && (finish !== "tool_use" || calls.length > 0) && tools.every(tool => tool.evidence !== undefined) };
}

function only(rows: Line[], type: string): Row | undefined {
  const matches = rows.filter(({ row }) => row.type === type);
  return matches.length === 1 ? matches[0].row : undefined;
}

function readSteps(rows: Line[], id: string): Step[] | undefined {
  const steps: Step[] = [];
  let start = -1;
  let unexpectedTools = false;
  for (const [index, { row }] of rows.entries()) {
    if (row.type === "step.begin") {
      if (start !== -1 || turnId(row.turnId) !== id || row.step !== steps.length + 1 || !asString(row.uuid)) return;
      start = index;
    } else if (row.type === "step.end") {
      if (start === -1) return;
      const begin = rows[start].row;
      if (row.uuid !== begin.uuid || turnId(row.turnId) !== id || row.step !== begin.step || !asString(row.finishReason)) return;
      const inner = rows.slice(start + 1, index);
      const request = only(inner, "llm.request"), usage = only(inner, "usage.record");
      const reported = asString(request?.model);
      const model = request?.turnStep === `${id}.${row.step}` && reported === usage?.model ? reported ?? undefined : undefined;
      steps.push({ id: asString(row.messageId) ?? undefined, model, counts: stepCounters(usage, row, only(inner, "token_counting.measured")),
        ...stepTools(inner, begin, row.finishReason) });
      start = -1;
    } else if (start === -1 && (row.type === "tool.call" || row.type === "tool.result")) {
      unexpectedTools = true;
    }
  }
  if (start !== -1 || !steps.length) return;
  if (unexpectedTools) for (const step of steps) step.toolObservable = false;
  return steps;
}

function aggregate(steps: Step[], ids: string[]): HarnessTurnUsage | undefined {
  const sum = (pick: (count: Counts) => number | undefined) => {
    let total = 0;
    for (const step of steps) {
      const count = step.counts && pick(step.counts);
      if (count === undefined) return;
      total += count;
    }
    return integer(total);
  };
  const values = { inputTokens: sum(used), cachedInputTokens: sum(x => x.inputCacheRead),
    cacheWriteInputTokens: sum(x => x.inputCacheCreation), outputTokens: sum(x => x.output) };
  if (Object.values(values).every(value => value === undefined)) return;
  return { source: "kimi_daimon_wire_v1_5_turn_verified", responseIds: ids,
    ...Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) };
}

function assistantFrame(row: Row) {
  if (row.type !== "agent.message.appended") return;
  const record = asRecord(row.message), meta = asRecord(record?.meta), message = asRecord(record?.message);
  const id = asString(meta?.messageId);
  if (id && message?.role === "assistant" && meta?.source === "llm") return { id, content: message.content };
}

function rememberResponse(row: Row, seen: Set<string>): void {
  const id = row.type === "step.end" ? asString(row.messageId) : assistantFrame(row)?.id;
  if (id) seen.add(id);
}

function projectTurn(lines: Line[], seen: ReadonlySet<string>): DaimonTurn | undefined {
  const first = lines[0], start = first.row;
  const id = turnId(start.turnId), promptId = asString(start.promptId);
  // Daimon prepends a local-time marker to the persisted user input.
  const prompt = textBlocks(start.input).replace(/^<meta awareness="low" timestamp="\d{4}-\d{2}-\d{2} \d{2}:\d{2}" \/>\r?\n/, "").trim();
  if (!id || !promptId || !prompt || asRecord(start.origin)?.kind !== "user") return;
  const end = only(lines, "turn.ended"), done = only(lines, "prompt.completed");
  const complete = end?.reason === "completed" && turnId(end.turnId) === id
    && done?.reason === "completed" && done.promptId === promptId;
  const steps = readSteps(lines, id) ?? [];
  const ids = steps.flatMap(step => step.id ? [step.id] : []);
  const responseCounts = new Map<string, number>();
  for (const responseId of ids) responseCounts.set(responseId, (responseCounts.get(responseId) ?? 0) + 1);
  const currentIds = new Set(ids.filter(responseId => responseCounts.get(responseId) === 1 && !seen.has(responseId)));
  const distinct = currentIds.size > 0 && currentIds.size === steps.length;
  const assistant = new Map<string, string | undefined>();
  for (const { row } of lines) {
    const frame = assistantFrame(row);
    if (frame && currentIds.has(frame.id)) {
      assistant.set(frame.id, assistant.has(frame.id) ? undefined : textBlocks(frame.content));
    }
  }
  const messages: HarnessMessage[] = [{ id: promptId, role: "user", parts: [{ type: "text", text: prompt }] }];
  for (const step of steps) {
    if (!step.id || !currentIds.has(step.id)) continue;
    const text = assistant.get(step.id);
    const parts: HarnessMessagePart[] = [...(text ? [{ type: "text" as const, text }] : []), ...step.tools.map(tool => tool.part)];
    if (parts.length) messages.push({ id: step.id, role: "assistant", parts,
      ...(distinct && step.model ? { modelId: step.model, observedModel: step.model } : {}) });
  }
  const last = steps.at(-1);
  const text = complete && last?.id ? assistant.get(last.id) || undefined : undefined;
  const observedModel = distinct && steps.every(step => step.model === steps[0].model) ? steps[0].model : undefined;
  const turnUsage = distinct && steps.every(step => step.counts) ? aggregate(steps, ids) : undefined;
  const tools = steps.flatMap(step => step.tools.flatMap(tool => tool.evidence ?? []));
  const toolCalls = complete && steps.length && steps.every(step => step.toolObservable) &&
    new Set(tools.map(tool => tool.callId)).size === tools.length ? tools : undefined;
  return { line: first.line, promptId, prompt, complete, text, messages,
    observedModel: complete ? observedModel : undefined, turnUsage: complete ? turnUsage : undefined, toolCalls,
    contextUsedTokens: complete && last?.counts ? used(last.counts) : undefined };
}

function collectLine(bytes: Buffer, line: number): Line | undefined {
  const row = asRecord(JSON.parse(bytes.toString("utf8")));
  if (!row) throw new Error("Invalid Kimi Daimon wire frame.");
  if (line === 1 && (row.type !== "metadata" || (row.protocol_version !== "1.4" && row.protocol_version !== "1.5"))) {
    throw new Error("Unsupported Kimi Daimon wire protocol.");
  }
  if (row.type === "context.append_loop_event") {
    const event = asRecord(row.event);
    if (event && loopTypes.has(String(event.type))) return { line, row: event };
  } else if (eventTypes.has(String(row.type))) return { line, row };
}

export async function readDaimonWire(conversation: DaimonConversation, previous?: Cursor): Promise<DaimonWire | undefined> {
  const file = await openDaimonFile(conversation.root, conversation.wire);
  if (!file) return;
  try {
    const initial = await file.stat();
    if (!initial.size || previous && (previous.bytes > initial.size || previous.ino !== initial.ino || previous.dev !== initial.dev)) return;
    const hash = createHash("sha256"), prefix = createHash("sha256");
    const turns: DaimonTurn[] = [], seen = new Set<string>();
    let lines: Line[] = [], line = 0, count = 0, tail = Buffer.alloc(0);
    const flush = () => {
      const turn = lines.length ? projectTurn(lines, seen) : undefined;
      if (turn) turns.push(turn);
      for (const { row } of lines) rememberResponse(row, seen);
      lines = [];
    };
    for await (const chunk of file.createReadStream({ end: initial.size - 1, autoClose: false })) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(bytes);
      if (previous && count < previous.bytes) prefix.update(bytes.subarray(0, previous.bytes - count));
      count += bytes.length;
      const data = tail.length ? Buffer.concat([tail, bytes]) : bytes;
      let offset = 0;
      for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, offset)) {
        const entry = collectLine(data.subarray(offset, end), ++line);
        offset = end + 1;
        if (!entry) continue;
        if (entry.row.type === "turn.prompt") flush();
        if (entry.row.type === "turn.prompt" || lines.length) lines.push(entry);
        else rememberResponse(entry.row, seen);
        if (entry.row.type === "prompt.completed") flush();
      }
      tail = Buffer.from(data.subarray(offset));
    }
    flush();
    const current = await file.stat();
    if (tail.length || count !== initial.size || initial.size !== current.size || initial.mtimeMs !== current.mtimeMs
      || (previous && prefix.digest("hex") !== previous.digest)) return;
    return { cursor: { bytes: count, lines: line, digest: hash.digest("hex"), dev: initial.dev, ino: initial.ino }, turns };
  } finally {
    await file.close();
  }
}
