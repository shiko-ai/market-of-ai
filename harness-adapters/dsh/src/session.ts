import { randomUUID } from "node:crypto";
import {
  HARNESS_STEER_REASONS, conflict, invalidArgument, timeoutError, unavailable,
  type HarnessHistoryOptions, type HarnessReadHistoryOptions, type HarnessSendOptions, type HarnessSession,
  type HarnessSessionStatus, type HarnessSteerOptions, type HarnessSteerResult, type HarnessTurnEvent, type HarnessTurnResult,
} from "@vortex-of-ai/ai-law-contracts";
import { isConfiguredAcpMcpPermission } from "@vortex-of-ai/ai-tide-core/adapter";
import { asRecord, asString, DSH_TARGET_ID } from "./shared.js";
import type { DshAcpConnection } from "./connection.js";
import { readDshHistory } from "./history.js";
import { DshAcpTurn } from "./transcript.js";

type Turn = {
  messageId: string;
  stream: DshAcpTurn;
  response: Promise<Record<string, unknown>>;
  cancellation?: Promise<void>;
};

const prompt = (text: string) => [{ type: "text", text }];
const completeStops = new Set(["end_turn", "max_tokens", "max_turn_requests", "refusal"]);

function extractServedModel(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && typeof parsed[1] === "string" && parsed[1].trim()) {
      return parsed[1].trim();
    }
  } catch {
    // Fall back to plain or provider/model string.
  }
  const slash = raw.indexOf("/");
  return slash >= 0 ? raw.slice(slash + 1) : raw;
}

export class DshAcpSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId = DSH_TARGET_ID;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly toolCallNames = new Map<string, string>();
  private activeTurn?: Turn;
  private closing?: Promise<void>;
  private servedModel?: string;

  constructor(
    private readonly connection: DshAcpConnection,
    readonly nativeSessionId: string,
    private readonly historyOptions: HarnessReadHistoryOptions,
    configOptions: unknown,
    configuredMcpServers: ReadonlySet<string> = new Set(),
  ) {
    this.updateModel(configOptions);
    connection.peer.onNotification("session/update", (params) => {
      if (params.sessionId !== this.nativeSessionId) return;
      const update = asRecord(params.update);
      if (!update) return;
      if (update.sessionUpdate === "config_option_update") this.updateModel(update.configOptions);
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        const callId = asString(update.toolCallId);
        const meta = asRecord(update._meta);
        const name = asString(meta?.toolName) ?? asString(update.name) ?? asString(update.title);
        if (callId && name) this.toolCallNames.set(callId, name);
      }
      this.activeTurn?.stream.update(update);
    });
    connection.peer.onRequest("session/request_permission", (params) => {
      const options = Array.isArray(params.options) ? params.options.map(asRecord) : [];
      const callId = asString(asRecord(params.toolCall)?.toolCallId);
      const trackedName = callId ? this.toolCallNames.get(callId) : undefined;
      if (isConfiguredAcpMcpPermission(params, configuredMcpServers, trackedName)) {
        const allow = options.find((option) => option?.kind === "allow_once");
        const optionId = asString(allow?.optionId);
        return { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } };
      }
      const reject = options.find((option) => option?.kind === "reject_once");
      const optionId = asString(reject?.optionId);
      this.emit({
        type: "notice",
        messageId: this.activeTurn?.messageId,
        level: "warn",
        text: "DeepSeek Harness requested a tool permission that could not be approved in this session.",
      });
      return { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } };
    });
    connection.peer.onClose((error) => {
      this.emit({
        type: "session-closed",
        reason: this.closing ? undefined : error?.message ?? "DeepSeek Harness ACP disconnected.",
      });
      this.listeners.clear();
    });
  }

  private updateModel(options: unknown) {
    if (!Array.isArray(options)) return;
    const raw = asString(options.map(asRecord).find((option) => option?.id === "model")?.currentValue);
    if (raw) this.servedModel = extractServedModel(raw);
  }

  async status(): Promise<HarnessSessionStatus> {
    const state = this.closing || this.connection.peer.isClosed ? "exited" : this.activeTurn ? "running" : "idle";
    return { state, nativeSessionId: this.nativeSessionId };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    if (this.activeTurn) throw conflict("DeepSeek Harness session already has an active turn.");
    if (this.closing || this.connection.peer.isClosed) throw unavailable("DeepSeek Harness session is closed.");

    const messageId = options.messageId ?? randomUUID();
    const stream = new DshAcpTurn(messageId, (event) => this.emit(event));
    const turn: Turn = {
      messageId,
      stream,
      response: this.connection.peer.call("session/prompt", {
        sessionId: this.nativeSessionId,
        prompt: prompt(text.trim()),
      }, 900_000),
    };
    this.activeTurn = turn;
    const onAbort = () => { void this.interrupt().catch(() => {}); };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      this.emit({ type: "turn-started", messageId });
      const response = asRecord(await turn.response);
      const reason = asString(response?.stopReason);
      const error = reason === "cancelled"
        ? "Turn interrupted."
        : !reason || !completeStops.has(reason)
          ? "DeepSeek Harness did not report a completed turn."
          : undefined;
      const result: HarnessTurnResult = {
        messageId,
        nativeSessionId: this.nativeSessionId,
        accepted: true,
        complete: !error,
        text: stream.text.join("") || undefined,
        servedModel: this.servedModel,
        ...(error ? { error } : {}),
      };
      this.emit(error ? { type: "turn-failed", messageId, error } : { type: "turn-completed", result });
      return result;
    } catch (error) {
      this.emit({ type: "turn-failed", messageId, error: error instanceof Error ? error.message : String(error) });
      if ((error as { code?: string })?.code === "TIMEOUT") await this.connection.stop();
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      this.activeTurn = undefined;
    }
  }

  async steer(text: string, options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    if (!this.activeTurn || this.activeTurn.cancellation || this.closing || this.connection.peer.isClosed) {
      return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.TURN_ENDED };
    }
    return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.STATE_UNKNOWN };
  }

  async interrupt() {
    const turn = this.activeTurn;
    if (!turn || this.closing || this.connection.peer.isClosed) return;
    return turn.cancellation ??= this.cancelTurn(turn);
  }

  private async cancelTurn(turn: Turn) {
    this.connection.peer.notify("session/cancel", { sessionId: this.nativeSessionId });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        turn.response.catch(() => undefined),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeoutError("DeepSeek Harness did not acknowledge the interruption.")), 5_000);
          timer.unref();
        }),
      ]);
    } catch (error) {
      await this.connection.stop();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  history(options: HarnessHistoryOptions = {}) {
    return readDshHistory({ ...this.historyOptions, ...options, nativeSessionId: this.nativeSessionId });
  }

  onEvent(listener: (event: HarnessTurnEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  close() {
    return this.closing ??= this.closeConnection();
  }

  private async closeConnection() {
    const { peer, closeSession, stop } = this.connection;
    try {
      if (!peer.isClosed && closeSession) {
        await peer.call("session/close", { sessionId: this.nativeSessionId }, 3_000);
      }
    } catch {
      // Always release the owned process and temp patch file.
    } finally {
      await stop();
    }
  }

  private emit(event: HarnessTurnEvent) {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* A subscriber cannot break the session. */ }
    }
  }
}
