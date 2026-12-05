import type { HarnessTurnResult, HarnessTurnToolCall, HarnessTurnUsage } from "@vortex-of-ai/ai-law-contracts";
import { asRecord, asString } from "./shared.js";
import type { DshLogEvent, DshPriorEvents } from "./turn-log.js";
import { dshObservedModel, dshToolStatus } from "./transcript.js";

type RecordData = Record<string, unknown>;
type Evidence = Pick<HarnessTurnResult, "observedModel" | "turnUsage" | "toolObservable" | "toolCalls">;
type AcpEvidence = { usage: RecordData[]; tools: RecordData[]; permissionDenied: boolean };
type Step = { number: number; events: DshLogEvent[]; assistant: DshLogEvent; message?: RecordData; stream: RecordData[] };

const nonnegativeInteger = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const records = (value: unknown): RecordData[] =>
  Array.isArray(value) ? value.map(asRecord).filter((item): item is RecordData => item !== null) : [];
const chunks = (step: Step, type: string): RecordData[] =>
  records(step.stream.map(event => event.chunk)).filter(chunk => chunk.type === type);

function completedSteps(events: DshLogEvent[], turn: number): Step[] | undefined {
  const steps: Step[] = [];
  let open: { number: number; events: DshLogEvent[] } | undefined;
  for (const event of events) {
    const { type, data } = event;
    if (type === "step/start") {
      if (open || data.turn !== turn || data.step !== steps.length + 1) return;
      open = { number: data.step, events: [] };
    } else if (type === "step/end") {
      if (!open || data.turn !== turn || data.step !== open.number) return;
      const messages = open.events.filter(row => row.type === "assistant/message");
      if (messages.length !== 1) return;
      const assistant = messages[0];
      steps.push({ ...open, assistant, message: asRecord(assistant.data.message) ?? undefined, stream: records(assistant.data.stream) });
      open = undefined;
    } else if (type === "assistant/message" || type === "tool/call" || type === "tool/result") {
      if (!open || data.turn !== turn || data.step !== open.number) return;
      open.events.push(event);
    }
  }
  return !open && steps.length ? steps : undefined;
}

function promptText(data: RecordData): string | undefined {
  if (typeof data.content === "string") return data.content;
  const blocks = records(data.content);
  if (blocks.length === 1 && blocks[0].type === "text") return asString(blocks[0].text) ?? undefined;
}

function messageIds(steps: Step[], prior: ReadonlySet<unknown>): string[] | undefined {
  const seen = new Set(prior);
  const ids: string[] = [];
  for (const step of steps) {
    const id = asString(step.message?.id);
    if (!id || step.message?.role !== "assistant" || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function observedModel(steps: Step[]): string | undefined {
  const values = steps.map(step => {
    const model = dshObservedModel(step.message);
    const finish = chunks(step, "finish");
    const replay = asRecord(asRecord(finish[0]?.replayState)?.response);
    const streamed = asString(replay?.model);
    return finish.length > 1 || (streamed && streamed !== model) ? undefined : model;
  });
  return values.every(value => value === values[0]) ? values[0] : undefined;
}

function sum(values: Array<number | undefined>): number | undefined {
  let result = 0;
  for (const value of values) {
    if (value === undefined) return;
    result += value;
  }
  return nonnegativeInteger(result);
}

function stepUsage(step: Step) {
  const stored = asRecord(step.assistant.data.usage);
  const streamed = chunks(step, "usage");
  const wire = streamed.length === 1 ? asRecord(streamed[0].usage) : undefined;
  const agreed = (key: string) => {
    const value = nonnegativeInteger(stored?.[key]);
    return value === nonnegativeInteger(wire?.[key]) ? value : undefined;
  };
  const fresh = agreed("inputTokens");
  const cached = agreed("cacheReadTokens");
  const written = agreed("cacheWriteTokens");
  const output = agreed("outputTokens");
  const total = agreed("totalTokens");
  const input = sum([fresh, cached, written]);
  const calculated = sum([input, output]);
  return {
    input, output, cached, written,
    total: total === calculated ? total : undefined,
    comparisons: [nonnegativeInteger(stored?.totalTokens), nonnegativeInteger(wire?.totalTokens), calculated],
  };
}

function turnUsage(steps: Step[], ids: string[], turn: number, updates: RecordData[]): HarnessTurnUsage | undefined {
  const usage = steps.map(stepUsage);
  if (updates.length && (updates.length !== steps.length || updates.some((update, i) => {
    const used = nonnegativeInteger(update.used);
    const identity: Array<[string, string | number]> = [
      ["turn", turn], ["turnId", turn], ["step", steps[i].number], ["stepId", steps[i].number],
      ["messageId", ids[i]], ["responseId", ids[i]],
    ];
    return used === undefined || identity.some(([key, expected]) => update[key] != null && update[key] !== expected) ||
      usage[i].comparisons.some(value => value !== undefined && value !== used);
  }))) return;

  const counters = {
    inputTokens: sum(usage.map(step => step.input)),
    outputTokens: sum(usage.map(step => step.output)),
    cachedInputTokens: sum(usage.map(step => step.cached)),
    cacheWriteInputTokens: sum(usage.map(step => step.written)),
    totalTokens: sum(usage.map(step => step.total)),
  };
  if (Object.values(counters).every(value => value === undefined)) return;
  return {
    ...Object.fromEntries(Object.entries(counters).filter(([, value]) => value !== undefined)),
    responseIds: ids,
    source: "dsh_native_session_v4_turn_verified",
  };
}

function nativeTools(step: Step, seen: Set<unknown>): HarnessTurnToolCall[] | undefined {
  const finish = chunks(step, "finish");
  const stop = finish.length === 1 && asString(asRecord(finish[0].reason)?.kind);
  if (!stop || step.message?.role !== "assistant" || !Array.isArray(step.message.content)) return;
  const content = records(step.message.content);
  if (content.length !== step.message.content.length) return;
  const blocks = content.filter(block => block.type === "tool-call");
  const calls = step.events.filter(event => event.type === "tool/call");
  const results = step.events.filter(event => event.type === "tool/result");
  if ((stop === "tool-calls" && !blocks.length) || calls.length !== blocks.length || results.length !== blocks.length) return;
  const tools: HarnessTurnToolCall[] = [];
  for (const block of blocks) {
    const id = asString(block.id);
    const name = asString(block.name);
    if (!id || !name || seen.has(id)) return;
    const [call, ...otherCalls] = calls.filter(event => event.data.callId === id);
    const [result, ...otherResults] = results.filter(event => asRecord(event.data.message)?.toolCallId === id);
    const reply = asRecord(result?.data.message);
    if (!call || !result || otherCalls.length || otherResults.length || call.data.name !== name ||
        call.seq <= step.assistant.seq || result.seq <= call.seq || reply?.role !== "tool" ||
        typeof reply.isError !== "boolean") return;
    seen.add(id);
    tools.push({ callId: id, name, status: reply.isError ? "error" : "completed", sourceLine: call.seq + 2, outputLine: result.seq + 2 });
  }
  const names = new Map(tools.map(tool => [tool.callId, tool.name]));
  for (const batch of step.stream) {
    const chunk = asRecord(batch.chunk);
    const block = asRecord(chunk?.block);
    const tool = batch.type === "tool-call-chunks" ? batch : chunk?.type === "block-end" && block?.type === "tool-call" ? block : undefined;
    if (!tool) continue;
    const name = names.get(asString(tool.id) ?? "");
    if (!name || (tool.name !== undefined && tool.name !== name)) return;
  }
  return tools;
}

function toolEvidence(steps: Step[], prior: ReadonlySet<unknown>, acp: AcpEvidence): HarnessTurnToolCall[] | undefined {
  if (acp.permissionDenied) return;
  const seen = new Set(prior);
  const calls: HarnessTurnToolCall[] = [];
  for (const step of steps) {
    const tools = nativeTools(step, seen);
    if (!tools) return;
    calls.push(...tools);
  }
  const native = new Map(calls.map(tool => [tool.callId, tool]));
  const announced = new Set<string>();
  const reported = new Set<string>();
  const terminal = new Set<string>();
  for (const update of acp.tools) {
    const id = asString(update.toolCallId);
    if (!id) return;
    const tool = native.get(id);
    const names = [asString(update.name), asString(asRecord(update._meta)?.toolName)];
    const status = dshToolStatus(update.status);
    if (!tool || names.some(name => name && name !== tool.name) || (update.status != null && !status)) return;
    if (status === "completed" || status === "error") {
      if (status !== tool.status) return;
      terminal.add(id);
    } else if (status && terminal.has(id)) return;
    if (update.sessionUpdate === "tool_call") {
      if (announced.has(id)) return;
      announced.add(id);
    }
    reported.add(id);
  }
  return !reported.size || reported.size === calls.length ? calls : undefined;
}

export function completedDshTurn(log: { prior: DshPriorEvents; appended: DshLogEvent[] }, prompt: string, acp: AcpEvidence): Evidence {
  const { prior, appended } = log;
  const priorBoundary = prior.lastBoundary;
  if (priorBoundary && priorBoundary.type !== "turn/end") return {};
  const [start, end, ...extra] = appended.filter(event => event.type === "turn/start" || event.type === "turn/end");
  const turn = nonnegativeInteger(start?.data.turn);
  if (start?.type !== "turn/start" || end?.type !== "turn/end" || extra.length || turn === undefined ||
      turn !== (nonnegativeInteger(priorBoundary?.data.turn) ?? 0) + 1 || end.data.turn !== turn ||
      asRecord(end.data.reason)?.kind !== "completed") return {};
  const rows = appended.filter(event => event.seq > start.seq && event.seq < end.seq);
  const submitted = appended.filter(row => row.type === "user/message" && asRecord(row.data.source)?.kind === "user");
  if (submitted.length !== 1 || !rows.includes(submitted[0]) || promptText(submitted[0].data) !== prompt ||
      appended.some(event => (event.type === "assistant/message" || event.type.startsWith("step/") ||
        event.type === "tool/call" || event.type === "tool/result") && !rows.includes(event))) return {};
  const steps = completedSteps(rows, turn);
  if (!steps) return {};

  const ids = messageIds(steps, prior.assistantIds);
  const model = ids && observedModel(steps);
  const usage = ids && turnUsage(steps, ids, turn, acp.usage);
  const calls = toolEvidence(steps, prior.toolIds, acp);
  return {
    ...(model ? { observedModel: model } : {}),
    ...(usage ? { turnUsage: usage } : {}),
    ...(calls ? { toolObservable: true, toolCalls: calls } : {}),
  };
}
