import type { HarnessMessage, HarnessMessagePart, HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";
import { asRecord, asString } from "../shared.js";

type ToolPart = Extract<HarnessMessagePart, { type: "tool" }>;

export function dateTime(value: unknown) {
  if (typeof value !== "number" && typeof value !== "string") return;
  const date = new Date(value);
  if (Number.isFinite(date.valueOf())) return date.toISOString();
}

export function displayValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : value === undefined ? undefined : JSON.stringify(value);
}

function contentText(content: unknown) {
  if (!Array.isArray(content)) return;
  return content.flatMap(item => {
    const block = asRecord(item);
    const inner = asRecord(block?.content) ?? block;
    return typeof inner?.text === "string" ? [inner.text] : [];
  }).join("\n") || undefined;
}

function textPart(type: "text" | "reasoning", text: unknown): HarnessMessagePart[] {
  return typeof text === "string" ? [{ type, text }] : [];
}

function toolStatus(status: unknown): ToolPart["status"] {
  switch (status) {
    case "streaming":
    case "pending": return "pending";
    case "running":
    case "in_progress": return "running";
    case "completed": return "completed";
    case "failed":
    case "error": return "error";
  }
}

function contentParts(content: unknown): HarnessMessagePart[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((value): HarnessMessagePart[] => {
    const item = asRecord(value);
    if (item?.type === "text" || item?.type === "reasoning") return textPart(item.type, item.text);
    if (item?.type !== "tool") return [];
    const state = asRecord(item.state);
    return [{
      type: "tool", name: asString(item.name) ?? "tool", callId: asString(item.id) ?? undefined,
      status: toolStatus(state?.status), input: displayValue(state?.input),
      output: contentText(state?.content) ?? displayValue(asRecord(state?.error)?.message ?? state?.error),
    }];
  });
}

export function mapOpenCodeV2Messages(rows: unknown[]): HarnessMessage[] {
  return rows.flatMap((value): HarnessMessage[] => {
    const row = asRecord(value), id = asString(row?.id);
    if (!row || !id) return [];
    const createdAt = dateTime(asRecord(row.time)?.created);
    if (row.type === "assistant") {
      const parts = contentParts(row.content);
      const files = asRecord(row.snapshot)?.files;
      if (Array.isArray(files)) parts.push({ type: "patch", files: files.filter((file): file is string => typeof file === "string") });
      const failure = asString(asRecord(row.error)?.message);
      if (failure) parts.push({ type: "notice", text: failure, level: "error" });
      const modelId = asString(asRecord(row.model)?.id) ?? asString(asRecord(row.model)?.modelID) ?? undefined;
      return [{ id, role: "assistant", createdAt, modelId, ...(modelId ? { observedModel: modelId } : {}), parts }];
    }
    if (row.type === "user") {
      const parts = textPart("text", row.text);
      if (Array.isArray(row.files)) {
        for (const file of row.files) {
          const attachment = asRecord(file);
          parts.push({ type: "file", filename: asString(attachment?.filename) ?? undefined,
            mimeType: asString(attachment?.mime) ?? asString(attachment?.mimeType) ?? undefined });
        }
      }
      return [{ id, role: "user", createdAt, parts }];
    }
    if (row.type === "system" || row.type === "synthetic" || row.type === "compaction") {
      const parts = textPart("text", row.description ?? row.text ?? row.summary);
      return parts.length ? [{ id, role: "system", createdAt, parts }] : [];
    }
    return [];
  });
}

export class OpenCodeAcpTurn {
  readonly text: string[] = [];
  private readonly tools = new Map<string, ToolPart>();

  constructor(private readonly messageId: string, private readonly emit: (event: HarnessTurnEvent) => void) {}

  update(update: Record<string, unknown>) {
    const type = update.sessionUpdate;
    if (type === "agent_message_chunk" || type === "agent_thought_chunk") {
      const content = asRecord(update.content);
      if (content?.type !== "text" || typeof content.text !== "string" || !content.text) return;
      if (type === "agent_message_chunk") this.text.push(content.text);
      this.emit({ type: type === "agent_message_chunk" ? "text-delta" : "reasoning-delta", messageId: this.messageId, delta: content.text });
    } else if (type === "tool_call" || type === "tool_call_update") {
      const callId = asString(update.toolCallId);
      if (!callId) return;
      const previous = this.tools.get(callId);
      const tool: ToolPart = {
        type: "tool", callId,
        name: asString(update.name) ?? previous?.name ?? asString(update.kind) ?? "tool",
        title: asString(update.title) ?? previous?.title,
        status: toolStatus(update.status) ?? previous?.status ?? "pending",
        input: displayValue(update.rawInput) ?? previous?.input,
        output: contentText(update.content) ?? displayValue(update.rawOutput) ?? previous?.output,
      };
      this.tools.set(callId, tool);
      const { type: _type, ...fields } = tool;
      this.emit({ ...fields, type: "tool-update", messageId: this.messageId, status: tool.status ?? "pending" });
    }
  }
}
