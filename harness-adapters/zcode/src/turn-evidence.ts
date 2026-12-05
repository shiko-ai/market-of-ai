import type { HarnessTurnResult, HarnessTurnUsage } from "@vortex-of-ai/ai-law-contracts";
import { asRecord, asString } from "./shared.js";

const counters = {
  inputTokens: "inputTokens",
  outputTokens: "outputTokens",
  totalTokens: "totalTokens",
  cachedInputTokens: "cacheReadTokens",
  cacheWriteInputTokens: "cacheWriteTokens",
  reasoningOutputTokens: "reasoningTokens",
} as const;
type Counter = keyof typeof counters;
const counterNames = Object.keys(counters) as Counter[];
type RequestEvidence = { model?: string; usage: Partial<Record<Counter, number>> };

export function nativeCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function wireText(value: unknown): string | undefined {
  return typeof value === "string" ? value : value === undefined ? undefined : JSON.stringify(value);
}

type ToolStatus = "pending" | "running" | "completed" | "error";
export type ZcodeTool = { callId: string; name: string; status: ToolStatus; input?: string; output?: string };
const terminal = (status: ToolStatus): status is "completed" | "error" => status === "completed" || status === "error";

export class ZcodeTurnEvidence {
  private readonly requests = new Map<string, RequestEvidence>();
  private missingRequestId = false;
  private latestRequest?: RequestEvidence;
  private readonly tools = new Map<string, ZcodeTool>();
  private readonly pendingToolInputs = new Set<string>();
  private unmatchedTool = false;

  get latestModel() { return this.latestRequest?.model; }
  get hasTools() { return this.tools.size > 0 || this.pendingToolInputs.size > 0 || this.unmatchedTool; }

  recordRequest(payload: Record<string, unknown>) {
    const id = asString(payload.requestId);
    if (!id) {
      this.missingRequestId = true;
      return;
    }
    const raw = asRecord(payload.usage);
    const model = asString(payload.modelId) ?? undefined;
    const previous = this.requests.get(id);
    if (previous) {
      if (previous.model !== model) previous.model = undefined;
      for (const field of counterNames) {
        if (previous.usage[field] !== nativeCount(raw?.[counters[field]])) delete previous.usage[field];
      }
      return;
    }
    const usage: RequestEvidence["usage"] = {};
    for (const field of counterNames) {
      const value = nativeCount(raw?.[counters[field]]);
      if (value !== undefined) usage[field] = value;
    }
    this.latestRequest = { model, usage };
    this.requests.set(id, this.latestRequest);
  }

  recordTool(payload: Record<string, unknown>): ZcodeTool | undefined {
    const kind = payload.kind;
    const callId = asString(payload.toolCallId);
    if (kind === "tool_input_start") {
      if (callId) this.pendingToolInputs.add(callId);
      else this.unmatchedTool = true;
      return undefined;
    }
    const result = asRecord(payload.result);
    let status: ToolStatus;
    if (kind === "tool_call" || kind === "scheduled") status = "pending";
    else if (kind === "started") status = "running";
    else if (kind === "error" || (kind === "result" && result?.success === false)) status = "error";
    else if (kind === "result" && result?.success === true) status = "completed";
    else {
      if (kind === "result") this.unmatchedTool = true;
      return undefined;
    }

    const previous = callId ? this.tools.get(callId) : undefined;
    const name = asString(payload.toolName) ?? previous?.name;
    if (!callId || !name || (previous && previous.name !== name) || (!previous && status !== "pending")) {
      this.unmatchedTool = true;
      return undefined;
    }
    if (status === "pending") this.pendingToolInputs.delete(callId);
    if (previous && terminal(previous.status)) {
      if (terminal(status) && status !== previous.status) this.unmatchedTool = true;
      return undefined;
    }
    if (previous?.status === "running" && status === "pending") return undefined;

    const input = wireText(payload.input) ?? previous?.input;
    const output = status === "error"
      ? wireText(asRecord(payload.error)?.message ?? result?.content ?? payload.error)
      : wireText(result?.content);
    const update = { callId, name, status, input, output };
    this.tools.set(callId, update);
    return previous?.status === status && previous.input === input && previous.output === output ? undefined : update;
  }

  result(payload: Record<string, unknown>): Pick<HarnessTurnResult, "turnUsage" | "observedModel" | "servedModel" | "toolObservable" | "toolCalls"> {
    const evidence: ReturnType<ZcodeTurnEvidence["result"]> = {};
    const raw = asRecord(payload.usage);
    const count = nativeCount(raw?.modelRequestCount);
    if (!this.missingRequestId && this.requests.size > 0 && (count === undefined || count === this.requests.size)) {
      const requests = [...this.requests.values()];
      const model = requests[0].model;
      if (model && requests.every(request => request.model === model)) {
        evidence.observedModel = model;
        evidence.servedModel = model;
      }
      if (raw?.source === "provider" && count === requests.length) {
        const usage = this.verifyUsage(raw, requests);
        if (usage) evidence.turnUsage = usage;
      }
    }
    const tools = [...this.tools.values()];
    if (!this.unmatchedTool && this.pendingToolInputs.size === 0 && nativeCount(payload.toolCallCount) === tools.length &&
        tools.every((tool): tool is ZcodeTool & { status: "completed" | "error" } => terminal(tool.status))) {
      evidence.toolObservable = true;
      evidence.toolCalls = tools.map(({ callId, name, status }) => ({ callId, name, status }));
    }
    return evidence;
  }

  private verifyUsage(raw: Record<string, unknown>, requests: RequestEvidence[]): HarnessTurnUsage | undefined {
    const verified: RequestEvidence["usage"] = {};
    for (const field of counterNames) {
      const claimed = nativeCount(raw[counters[field]]);
      const steps = requests.map(request => request.usage[field]);
      // The final frame normalizes absent cache and reasoning values to zero.
      if (claimed !== undefined && steps.every(value => value !== undefined)
          && steps.reduce((sum, value) => sum + value, 0) === claimed) {
        verified[field] = claimed;
      }
    }
    return Object.keys(verified).length
      ? { source: "zcode_app_server_turn_completed", responseIds: [...this.requests.keys()], ...verified }
      : undefined;
  }
}
