import { randomUUID } from "node:crypto";
import {
  HARNESS_STEER_REASONS, conflict, invalidArgument, unavailable,
  type HarnessHistoryOptions, type HarnessMessage,
  type HarnessMessagePart, type HarnessSendOptions, type HarnessSession,
  type HarnessSessionStatus, type HarnessSteerOptions, type HarnessSteerResult,
  type HarnessTurnEvent, type HarnessTurnResult,
} from "@vortex-of-ai/ai-law-contracts";
import { pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import type { ZcodeProtocolClient } from "./protocol.js";
import { asRecord, asString, ZCODE_TARGET_ID } from "./shared.js";

function dateTime(value: unknown): string | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  const d = new Date(value);
  return Number.isFinite(d.valueOf()) ? d.toISOString() : undefined;
}

export function mapZcodeMessages(rawMessages: unknown[]): HarnessMessage[] {
  const out: HarnessMessage[] = [];
  for (const item of rawMessages) {
    const rec = asRecord(item);
    const info = asRecord(rec?.info) ?? rec;
    const id = asString(info?.id);
    const roleRaw = asString(info?.role);
    if (!id || (roleRaw !== "user" && roleRaw !== "assistant" && roleRaw !== "system")) continue;
    const partsRaw = Array.isArray(rec?.parts) ? rec.parts : Array.isArray(info?.parts) ? info.parts : [];
    const parts: HarnessMessagePart[] = [];
    for (const p of partsRaw) {
      const part = asRecord(p);
      if (!part) continue;
      if ((part.type === "text" || part.type === "reasoning") && typeof part.text === "string") {
        parts.push({ type: part.type, text: part.text });
      } else if (part.type === "tool" || part.type === "tool-call") {
        const state = asRecord(part.state);
        parts.push({
          type: "tool",
          name: asString(part.tool) ?? asString(part.name) ?? "tool",
          callId: asString(part.callID) ?? asString(part.id) ?? undefined,
          status: (asString(state?.status) as "pending" | "running" | "completed" | "error") ?? "completed",
          input: typeof state?.input === "string" ? state.input : state?.input !== undefined ? JSON.stringify(state.input) : undefined,
          output: typeof state?.output === "string" ? state.output : state?.output !== undefined ? JSON.stringify(state.output) : undefined,
        });
      }
    }
    if (parts.length > 0) {
      out.push({
        id,
        role: roleRaw,
        createdAt: dateTime(asRecord(info?.time)?.created ?? info?.createdAt),
        parts,
      });
    }
  }
  return out;
}

export class ZcodeSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId = ZCODE_TARGET_ID;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private activeTurn?: {
    messageId: string;
    text: string[];
    resolve: (result: HarnessTurnResult) => void;
    reject: (error: Error) => void;
  };
  private closing?: Promise<void>;

  constructor(
    private readonly client: ZcodeProtocolClient,
    readonly nativeSessionId: string,
  ) {
    client.onNotification((method, params) => {
      if (method !== "session/event") return;
      if (asString(params.sessionId) !== this.nativeSessionId) return;
      this.handleSessionEvent(params);
    });
    client.onClose((error) => {
      if (this.activeTurn) {
        const turn = this.activeTurn;
        this.activeTurn = undefined;
        turn.reject(error ?? unavailable("ZCode app-server disconnected."));
      }
      this.emit({ type: "session-closed", reason: this.closing ? undefined : error?.message ?? "ZCode disconnected." });
      this.listeners.clear();
    });
  }

  private handleSessionEvent(params: Record<string, unknown>) {
    const turn = this.activeTurn;
    if (!turn) return;
    const event = asRecord(params.event) ?? params;
    const kind = asString(event.type) ?? asString(event.kind);
    const delta = asString(event.delta) ?? asString(asRecord(event.payload)?.delta);

    if (kind && /reasoning|thought/i.test(kind) && delta) {
      this.emit({ type: "reasoning-delta", messageId: turn.messageId, delta });
      return;
    }
    if (kind && /text|content|delta/i.test(kind) && delta) {
      turn.text.push(delta);
      this.emit({ type: "text-delta", messageId: turn.messageId, delta });
      return;
    }
    if (kind === "session.idle" || kind === "turn.completed" || kind === "turn.finished" || kind === "prompt.completed") {
      this.finishTurn(turn);
    } else if (kind === "turn.failed" || kind === "prompt.failed" || kind === "session.error") {
      const errMsg = asString(event.error) ?? asString(asRecord(event.error)?.message) ?? "ZCode turn failed.";
      this.finishTurn(turn, errMsg);
    }
  }

  private finishTurn(turn: NonNullable<ZcodeSession["activeTurn"]>, error?: string) {
    if (this.activeTurn !== turn) return;
    this.activeTurn = undefined;
    const result: HarnessTurnResult = {
      messageId: turn.messageId,
      nativeSessionId: this.nativeSessionId,
      accepted: true,
      complete: !error,
      text: turn.text.join("") || undefined,
      ...(error ? { error } : {}),
    };
    this.emit(error ? { type: "turn-failed", messageId: turn.messageId, error } : { type: "turn-completed", result });
    turn.resolve(result);
  }

  async status(): Promise<HarnessSessionStatus> {
    const state = this.closing || this.client.isClosed ? "exited" : this.activeTurn ? "running" : "idle";
    return { state, nativeSessionId: this.nativeSessionId };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    if (this.activeTurn) throw conflict("ZCode session already has an active turn.");
    if (this.closing || this.client.isClosed) throw unavailable("ZCode session is closed.");

    const messageId = options.messageId ?? randomUUID();
    const onAbort = () => { void this.interrupt().catch(() => {}); };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    let resolveTurn!: (result: HarnessTurnResult) => void;
    let rejectTurn!: (error: Error) => void;
    const turnPromise = new Promise<HarnessTurnResult>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    const turn = { messageId, text: [] as string[], resolve: resolveTurn, reject: rejectTurn };
    this.activeTurn = turn;

    try {
      this.emit({ type: "turn-started", messageId });
      const sendRes = asRecord(await this.client.call("session/send", {
        sessionId: this.nativeSessionId,
        content: text.trim(),
      }, 900_000));

      // If session/send completed synchronously (after streaming all deltas), finalize immediately.
      if (this.activeTurn === turn) {
        const directText = asString(sendRes?.text) ?? asString(asRecord(sendRes?.message)?.text);
        if (directText && turn.text.length === 0) {
          turn.text.push(directText);
          this.emit({ type: "text-delta", messageId, delta: directText });
        }
        if (sendRes !== null) {
          this.finishTurn(turn);
        }
      }
      return await turnPromise;
    } catch (error) {
      if (this.activeTurn === turn) this.activeTurn = undefined;
      this.emit({ type: "turn-failed", messageId, error: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  async steer(text: string, options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    return {
      accepted: false,
      outcome: "not-sent",
      reason: this.activeTurn ? HARNESS_STEER_REASONS.STATE_UNKNOWN : HARNESS_STEER_REASONS.TURN_ENDED,
    };
  }

  async interrupt() {
    if (!this.activeTurn || this.closing || this.client.isClosed) return;
    await this.client.call("session/stop", { sessionId: this.nativeSessionId }, 5_000).catch(() => undefined);
    if (this.activeTurn) this.finishTurn(this.activeTurn, "Turn interrupted.");
  }

  async history(options: HarnessHistoryOptions = {}) {
    const res = asRecord(await this.client.call("session/messages", {
      sessionId: this.nativeSessionId,
      ...(options.limit ? { limit: options.limit } : {}),
    }, 10_000));
    const messages = mapZcodeMessages(Array.isArray(res?.messages) ? res.messages : []);
    return pageHistory(messages, options);
  }

  onEvent(listener: (event: HarnessTurnEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  close() {
    return this.closing ??= (async () => {
      try {
        if (!this.client.isClosed) {
          await this.client.call("session/close", { sessionId: this.nativeSessionId }, 3_000);
        }
      } catch {}
      finally { await this.client.stop(); }
    })();
  }

  private emit(event: HarnessTurnEvent) {
    for (const l of this.listeners) {
      try { l(event); } catch {}
    }
  }
}
