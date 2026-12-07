import type { HarnessMessage, HarnessMessagePart } from "@vortex-of-ai/ai-law-contracts";
import { asRecord, asString } from "./shared.js";
import { wireText } from "./turn-evidence.js";

function dateTime(value: unknown): string | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : undefined;
}

export function mapZcodeMessages(rawMessages: unknown[]): HarnessMessage[] {
  const messages: HarnessMessage[] = [];
  for (const item of rawMessages) {
    const row = asRecord(item);
    const info = asRecord(row?.info) ?? row;
    const id = asString(info?.id);
    const role = info?.role;
    if (!id || (role !== "user" && role !== "assistant" && role !== "system")) continue;
    if (info?.synthetic === true || asRecord(info?.semantics)?.uiVisibility === "hidden") continue;

    const rawParts = Array.isArray(row?.parts) ? row.parts : Array.isArray(info?.parts) ? info.parts : [];
    const parts: HarnessMessagePart[] = [];
    for (const raw of rawParts) {
      const part = asRecord(raw);
      if (!part) continue;
      if ((part.type === "text" || part.type === "reasoning") && typeof part.text === "string") {
        parts.push({ type: part.type, text: part.text });
      } else if (part.type === "tool" || part.type === "tool-call") {
        const state = asRecord(part.state);
        const status = state?.status;
        parts.push({
          type: "tool",
          name: asString(part.tool) ?? asString(part.name) ?? "tool",
          callId: asString(part.callID) ?? asString(part.toolCallId) ?? undefined,
          ...((status === "pending" || status === "running" || status === "completed" || status === "error") && { status }),
          input: wireText(state?.input),
          output: wireText(state?.output ?? state?.error),
        });
      }
    }
    if (parts.length > 0) {
      const model = role === "assistant" && !info?.error && asString(info?.modelId);
      messages.push({
        id,
        role,
        createdAt: dateTime(asRecord(info?.time)?.created ?? info?.createdAt),
        ...(model && { modelId: model, observedModel: model }),
        parts,
      });
    }
  }
  return messages;
}
