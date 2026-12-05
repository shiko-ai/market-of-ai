import type { HarnessMessage, HarnessMessagePart, HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function mapOpenCodeParts(rawParts: unknown): HarnessMessagePart[] {
  if (!Array.isArray(rawParts)) return [];
  const parts: HarnessMessagePart[] = [];
  for (const item of rawParts) {
    const part = asRecord(item);
    if (!part) continue;
    const type = asString(part.type) ?? "text";
    if (type === "text" && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text });
    } else if (type === "reasoning" && typeof part.text === "string") {
      parts.push({ type: "reasoning", text: part.text });
    } else if (type === "tool") {
      const state = asRecord(part.state);
      const statusRaw = asString(state?.status) ?? asString(part.status);
      const status =
        statusRaw === "completed" ||
        statusRaw === "running" ||
        statusRaw === "pending" ||
        statusRaw === "error"
          ? statusRaw
          : undefined;
      const output = state?.output ?? (status === "error" ? state?.error : undefined);
      parts.push({
        type: "tool",
        callId: asString(part.callID) ?? asString(part.id) ?? undefined,
        name: asString(part.tool) ?? asString(part.name) ?? "tool",
        ...(asString(state?.title) ? { title: asString(state?.title)! } : {}),
        ...(status ? { status } : {}),
        ...(state?.input !== undefined ? { input: JSON.stringify(state.input) } : {}),
        ...(output !== undefined ? { output: String(output) } : {}),
      });
    } else if (type === "file") {
      parts.push({
        type: "file",
        ...(asString(part.filename) ? { filename: asString(part.filename)! } : {}),
        ...(asString(part.mime) ? { mimeType: asString(part.mime)! } : {}),
      });
    } else if (type === "patch" && Array.isArray(part.files)) {
      parts.push({
        type: "patch",
        files: part.files.filter((f): f is string => typeof f === "string"),
      });
    }
  }
  return parts;
}

export function mapOpenCodeMessages(raw: unknown): HarnessMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item, index): HarnessMessage[] => {
    const record = asRecord(item), info = asRecord(record?.info);
    if (!info) return [];
    const role = info.role === "user" || info.role === "assistant" ? info.role : "system";
    const created = asRecord(info.time)?.created;
    const modelId = asString(info.modelID) ?? undefined;
    return [{
      id: asString(info.id) ?? `message-${index}`, role,
      createdAt: typeof created === "number" ? new Date(created).toISOString() : undefined,
      modelId,
      ...(role === "assistant" && modelId ? { observedModel: modelId } : {}),
      parts: mapOpenCodeParts(record?.parts),
    }];
  });
}

export interface OpenCodeUsageSample {
  messageId?: string;
  providerId?: string;
  model?: string;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  turnDurationMs?: number;
}

const nonNeg = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;

export function extractOpenCodeUsage(info: Record<string, unknown> | null): OpenCodeUsageSample | undefined {
  if (!info || info.role !== "assistant") return undefined;
  const tokens = asRecord(info.tokens);
  if (!tokens) return undefined;
  const cache = asRecord(tokens.cache);
  const inputTokens = nonNeg(tokens.input);
  const cacheReadTokens = nonNeg(cache?.read);
  const cacheWriteTokens = nonNeg(cache?.write);
  const outputTokens = nonNeg(tokens.output);
  const reasoningTokens = nonNeg(tokens.reasoning);
  if (
    inputTokens === undefined && cacheReadTokens === undefined && cacheWriteTokens === undefined &&
    outputTokens === undefined && reasoningTokens === undefined
  ) {
    return undefined;
  }
  if ((inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) + (outputTokens ?? 0) + (reasoningTokens ?? 0) === 0) {
    return undefined;
  }
  const time = asRecord(info.time);
  const created = typeof time?.created === "number" && Number.isFinite(time.created) ? time.created : undefined;
  const completed = typeof time?.completed === "number" && Number.isFinite(time.completed) ? time.completed : undefined;
  const turnDurationMs = created !== undefined && completed !== undefined && completed > created ? completed - created : undefined;
  return {
    messageId: asString(info.id) ?? undefined,
    providerId: asString(info.providerID) ?? undefined,
    model: asString(info.modelID) ?? undefined,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    turnDurationMs,
  };
}

export function parseProviderContextWindows(raw: unknown): Map<string, number> {
  const out = new Map<string, number>();
  const rec = asRecord(raw);
  const list = Array.isArray(raw) ? raw : Array.isArray(rec?.all) ? rec.all : Array.isArray(rec?.providers) ? rec.providers : [];
  for (const item of list) {
    const provider = asRecord(item);
    const providerId = asString(provider?.id);
    const models = provider?.models;
    const entries: Array<[string, Record<string, unknown>]> = Array.isArray(models)
      ? models.flatMap((m) => {
          const r = asRecord(m);
          const id = asString(r?.id);
          return r && id ? [[id, r] as [string, Record<string, unknown>]] : [];
        })
      : asRecord(models)
        ? Object.entries(models as Record<string, unknown>).flatMap(([k, v]) => {
            const r = asRecord(v);
            const id = asString(r?.id) ?? (k.trim() || null);
            return r && id ? [[id, r] as [string, Record<string, unknown>]] : [];
          })
        : [];
    for (const [modelId, modelRec] of entries) {
      const ctx = nonNeg(asRecord(modelRec.limit)?.context);
      if (!ctx || ctx <= 0) continue;
      if (providerId) out.set(`${providerId}/${modelId}`, ctx);
      if (!out.has(modelId)) out.set(modelId, ctx);
    }
  }
  return out;
}

export class OpenCodeTurnStream {
  private readonly assistants = new Set<string>();
  private readonly content = new Map<string, { kind: "text" | "reasoning"; text: string; messageId?: string }>();
  private readonly deltaSpans = new Map<string, { first: number; last: number }>();
  private readonly tools = new Map<string, string>();
  constructor(
    private readonly sessionId: string,
    private readonly messageId: string,
    private readonly emit: (event: HarnessTurnEvent) => void,
    private readonly onUsage?: (usage: OpenCodeUsageSample, streamDurationMs?: number) => void,
  ) {}

  streamDurationMs(assistantMessageId?: string): number | undefined {
    const span = assistantMessageId ? this.deltaSpans.get(assistantMessageId) : undefined;
    return span && span.last > span.first ? span.last - span.first : undefined;
  }

  handle(raw: unknown) {
    const event = asRecord(raw), props = asRecord(event?.properties);
    if (event?.type === "message.updated") {
      const info = asRecord(props?.info);
      if (info?.sessionID === this.sessionId && info.role === "assistant" && typeof info.id === "string") {
        this.assistants.add(info.id);
        const usage = extractOpenCodeUsage(info);
        if (usage) this.onUsage?.(usage, this.streamDurationMs(info.id));
      }
    } else if (event?.type === "message.part.updated") {
      const part = asRecord(props?.part);
      if (part?.sessionID === this.sessionId && typeof part.messageID === "string" && this.assistants.has(part.messageID)) {
        this.acceptPart(part);
      }
    } else if (event?.type === "message.part.delta" && props?.sessionID === this.sessionId && props.field === "text" &&
        typeof props.partID === "string" && typeof props.delta === "string") {
      const state = this.content.get(props.partID);
      if (state) {
        state.text += props.delta;
        this.emitDelta(state.kind, props.delta, state.messageId);
      }
    }
  }

  finish(parts: unknown) {
    if (Array.isArray(parts)) for (const raw of parts) this.acceptPart(asRecord(raw));
  }

  private acceptPart(part: Record<string, unknown> | null) {
    if (!part) return;
    const id = asString(part.id);
    const mapped = mapOpenCodeParts([part])[0];
    if (!id || !mapped) return;
    if (mapped.type === "text" || mapped.type === "reasoning") {
      const assistantMessageId = asString(part.messageID) ?? this.content.get(id)?.messageId;
      const previous = this.content.get(id)?.text ?? "";
      this.content.set(id, { kind: mapped.type, text: mapped.text, messageId: assistantMessageId });
      if (mapped.text.startsWith(previous)) this.emitDelta(mapped.type, mapped.text.slice(previous.length), assistantMessageId);
    } else if (mapped.type === "tool") {
      const { name, callId, title, status, input, output } = mapped;
      const revision = JSON.stringify(mapped);
      if (revision === this.tools.get(id)) return;
      this.tools.set(id, revision);
      this.emit({ type: "tool-update", messageId: this.messageId, callId, name, title, status: status ?? "running", input, output });
    }
  }

  private emitDelta(kind: "text" | "reasoning", delta: string, assistantMessageId?: string) {
    if (!delta) return;
    if (assistantMessageId) {
      const now = Date.now();
      const prev = this.deltaSpans.get(assistantMessageId);
      if (prev) prev.last = now;
      else this.deltaSpans.set(assistantMessageId, { first: now, last: now });
    }
    this.emit({ type: kind === "text" ? "text-delta" : "reasoning-delta", messageId: this.messageId, delta });
  }
}
