import type { HarnessTurnResult, HarnessTurnToolCall, HarnessTurnUsage } from "@vortex-of-ai/ai-law-contracts";
import { asRecord, asString } from "../shared.js";

type NativeMessage = Record<string, unknown>;
const tokenFields = [
  ["inputTokens", "input"], ["outputTokens", "output"], ["totalTokens", "total"],
  ["reasoningOutputTokens", "reasoning"], ["cachedInputTokens", "read"], ["cacheWriteInputTokens", "write"],
] as const;

export function readOpenCodeTurnEvidence(before: unknown[], after: unknown[] | undefined, prompt: string):
  Pick<HarnessTurnResult, "nativeTurnId" | "observedModel" | "turnUsage" | "toolObservable" | "toolCalls"> | undefined {
  const priorIds = before.map(message => asString(asRecord(message)?.id));
  const rows = after?.map(asRecord);
  if (!rows || rows.length <= priorIds.length ||
      !priorIds.every((id, index) => id && rows[index]?.id === id)) return;

  const ids = rows.map(row => asString(row?.id));
  if (ids.includes(null) || new Set(ids).size !== ids.length) return;
  const turn = rows.slice(priorIds.length);
  const users = turn.filter(row => row?.type === "user");
  const user = users[0];
  const nativeTurnId = asString(user?.id);
  if (!nativeTurnId || users.length !== 1 || user?.text !== prompt) return;

  const userIndex = turn.indexOf(user);
  if (turn.slice(0, userIndex).some(row => row?.type === "assistant")) return;
  const assistants = turn.slice(userIndex + 1).filter((row): row is NativeMessage => row?.type === "assistant");
  if (assistants.some(row => {
    const completed = asRecord(row.time)?.completed;
    return typeof completed !== "number" || !Number.isFinite(completed) || completed <= 0 || row.error != null;
  })) return;
  if (assistants.length === 0) return;

  const model = asRecord(assistants.at(-1)?.model);
  const observedModel = asString(model?.id) ?? asString(model?.modelID);
  const turnUsage = readUsage(assistants);
  const toolCalls = readCalls(assistants);
  return {
    nativeTurnId,
    ...(observedModel ? { observedModel } : {}),
    ...(turnUsage ? { turnUsage } : {}),
    ...(toolCalls ? { toolObservable: true, toolCalls } : {}),
  };
}

function readUsage(assistants: NativeMessage[]): HarnessTurnUsage | undefined {
  const usage: HarnessTurnUsage = { source: "opencode_native_completed_assistant_messages" };
  for (const [field, key] of tokenFields) {
    let total = 0;
    for (const assistant of assistants) {
      const tokens = asRecord(assistant.tokens);
      const value = key === "read" || key === "write" ? asRecord(tokens?.cache)?.[key] : tokens?.[key];
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        total = NaN;
        break;
      }
      total += value;
    }
    if (Number.isSafeInteger(total)) usage[field] = total;
  }
  if (Object.keys(usage).length > 1) return usage;
}

function readCalls(assistants: NativeMessage[]): HarnessTurnToolCall[] | undefined {
  const calls = new Map<string, HarnessTurnToolCall>();
  for (const assistant of assistants) {
    if (!Array.isArray(assistant.content)) return;
    for (const value of assistant.content) {
      const part = asRecord(value);
      if (!part || !asString(part.type)) return;
      if (part.type !== "tool") continue;
      const state = asRecord(part.state);
      const callId = asString(part.id), name = asString(part.name), status = state?.status;
      if (!callId || !name || calls.has(callId) || !asRecord(state?.input)) return;
      const result = status === "completed"
        ? Array.isArray(state?.content) && state.content.length > 0
        : status === "error" && asRecord(state?.error);
      if (!result || (status !== "completed" && status !== "error")) return;
      calls.set(callId, { callId, name, status });
    }
  }
  return [...calls.values()];
}
