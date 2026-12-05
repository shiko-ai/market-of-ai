import type { HarnessMessage, HarnessMessagePart, HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";
import { asRecord, asString } from "./shared.js";

type ToolPart = Extract<HarnessMessagePart, { type: "tool" }>;

export function dateTime(value: unknown): string | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : undefined;
}

export function displayValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : value === undefined ? undefined : JSON.stringify(value);
}

function contentText(content: unknown): string | undefined {
  if (typeof content === "string") return content || undefined;
  if (!Array.isArray(content)) return undefined;
  return content.flatMap((item) => {
    const block = asRecord(item);
    const inner = asRecord(block?.content) ?? block;
    return typeof inner?.text === "string" ? [inner.text] : [];
  }).join("\n") || undefined;
}

export function dshToolStatus(status: unknown): ToolPart["status"] {
  switch (status) {
    case "streaming":
    case "pending":
      return "pending";
    case "running":
    case "in_progress":
      return "running";
    case "completed":
      return "completed";
    case "failed":
    case "error":
      return "error";
    default:
      return undefined;
  }
}

export function dshStreamChunks(stream: unknown, type: string): Record<string, unknown>[] {
  if (!Array.isArray(stream)) return [];
  return stream.flatMap((row) => {
    const chunk = asRecord(asRecord(row)?.chunk);
    return chunk?.type === type ? [chunk] : [];
  });
}

export function dshObservedModel(data: Record<string, unknown>): string | undefined {
  const source = asRecord(asRecord(data.message)?.source);
  const recorded = asString(source?.model);
  const replayed = asString(asRecord(asRecord(source?.replayState)?.response)?.model);
  if (recorded && replayed && recorded !== replayed) return;
  const model = replayed ?? recorded;
  const finish = dshStreamChunks(data.stream, "finish");
  const response = asRecord(asRecord(finish[0]?.replayState)?.response);
  const streamed = asString(response?.model);
  if (finish.length > 1 || (streamed && streamed !== model)) return;
  return model ?? undefined;
}

export function dshToolResult(value: unknown): { callId: string; status: "error" | "completed" } | undefined {
  const message = asRecord(value);
  const callId = asString(message?.toolCallId);
  const sourceCallId = asRecord(message?.source)?.callId;
  if (message?.role !== "tool" || !callId || typeof message.isError !== "boolean" ||
      (sourceCallId != null && sourceCallId !== message.toolCallId)) return;
  return { callId, status: message.isError ? "error" : "completed" };
}

export function mapDshSessionEvents(events: unknown[]): HarnessMessage[] {
  const messages: HarnessMessage[] = [];
  const toolsByCallId = new Map<string, ToolPart>();
  const seenToolResults = new Set<string>();

  for (const raw of events) {
    const event = asRecord(raw);
    if (!event) continue;
    const type = event.type;
    const seq = typeof event.seq === "number" ? String(event.seq) : undefined;
    const createdAt = dateTime(event.time);
    const data = asRecord(event.data);
    if (!data) continue;

    if (type === "user/message") {
      const id = asString(data.id) ?? (seq ? `user-${seq}` : undefined);
      if (!id) continue;
      const parts: HarnessMessagePart[] = [];
      if (typeof data.content === "string" && data.content) {
        parts.push({ type: "text", text: data.content });
      } else if (Array.isArray(data.content)) {
        for (const block of data.content) {
          const item = asRecord(block);
          if (item?.type === "text" && typeof item.text === "string") {
            parts.push({ type: "text", text: item.text });
          } else if (item?.type === "file") {
            const att = asRecord(item.attachment);
            parts.push({
              type: "file",
              filename: asString(att?.filename) ?? asString(att?.name) ?? undefined,
              mimeType: asString(att?.mimeType) ?? asString(att?.mime) ?? undefined,
            });
          }
        }
      }
      if (parts.length > 0) messages.push({ id, role: "user", createdAt, parts });
    } else if (type === "assistant/message") {
      const msg = asRecord(data.message);
      if (!msg) continue;
      const id = asString(msg.id) ?? (seq ? `assistant-${seq}` : undefined);
      if (!id) continue;
      const parts: HarnessMessagePart[] = [];
      if (typeof msg.content === "string" && msg.content) {
        parts.push({ type: "text", text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          const item = asRecord(block);
          if (!item) continue;
          if ((item.type === "text" || item.type === "reasoning") && typeof item.text === "string") {
            parts.push({ type: item.type, text: item.text });
          } else if (item.type === "tool-call" || item.type === "tool_call") {
            const callId = asString(item.id) ?? undefined;
            const toolPart: ToolPart = {
              type: "tool",
              name: asString(item.name) ?? "tool",
              callId,
              status: "pending",
              input: displayValue(item.arguments ?? item.input),
            };
            if (callId) toolsByCallId.set(callId, toolPart);
            parts.push(toolPart);
          }
        }
      }
      if (parts.length > 0) {
        const observedModel = dshObservedModel(data);
        messages.push({ id, role: "assistant", createdAt, parts, ...(observedModel ? { observedModel } : {}) });
      }
    } else if (type === "tool/result") {
      const msg = asRecord(data.message);
      const callId = asString(msg?.toolCallId);
      if (!callId) continue;
      const existing = toolsByCallId.get(callId);
      if (!existing) continue;
      const result = dshToolResult(msg);
      if (seenToolResults.has(callId)) {
        existing.status = "pending";
        delete existing.output;
      } else if (result) {
        existing.status = result.status;
        existing.output = contentText(msg?.content) ?? displayValue(msg?.content);
      }
      seenToolResults.add(callId);
    }
  }

  return messages;
}

export class DshAcpTurn {
  readonly text: string[] = [];
  private readonly tools = new Map<string, ToolPart>();

  constructor(private readonly messageId: string, private readonly emit: (event: HarnessTurnEvent) => void) {}

  update(update: Record<string, unknown>) {
    const type = update.sessionUpdate;
    if (type === "agent_message_chunk" || type === "agent_thought_chunk") {
      const content = asRecord(update.content);
      if (content?.type !== "text" || typeof content.text !== "string" || !content.text) return;
      if (type === "agent_message_chunk") this.text.push(content.text);
      this.emit({
        type: type === "agent_message_chunk" ? "text-delta" : "reasoning-delta",
        messageId: this.messageId,
        delta: content.text,
      });
    } else if (type === "tool_call" || type === "tool_call_update") {
      const callId = asString(update.toolCallId);
      if (!callId) return;
      const previous = this.tools.get(callId);
      const tool: ToolPart = {
        type: "tool",
        callId,
        name: asString(update.name) ?? asString(asRecord(update._meta)?.toolName) ??
          asString(update.title) ?? previous?.name ?? asString(update.kind) ?? "tool",
        title: asString(update.title) ?? previous?.title,
        status: dshToolStatus(update.status) ?? previous?.status ?? "pending",
        input: displayValue(update.rawInput) ?? previous?.input,
        output: contentText(update.content) ?? displayValue(update.rawOutput) ?? previous?.output,
      };
      this.tools.set(callId, tool);
      const { type: _type, ...fields } = tool;
      this.emit({ ...fields, type: "tool-update", messageId: this.messageId, status: tool.status ?? "pending" });
    }
  }
}
