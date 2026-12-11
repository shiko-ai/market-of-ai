import { randomUUID } from "node:crypto";
import {
  HARNESS_STEER_REASONS, VortexError, conflict, invalidArgument, isVortexError, timeoutError, unavailable,
  type HarnessHistoryOptions, type HarnessReadHistoryOptions, type HarnessSendOptions, type HarnessSession,
  type HarnessSessionStatus, type HarnessSteerOptions, type HarnessSteerResult, type HarnessTurnEvent, type HarnessTurnResult,
} from "@vortex-of-ai/ai-law-contracts";
import { asRecord, asString, OPENCODE_TARGET_ID } from "../shared.js";
import type { OpenCodeAcpConnection } from "./connection.js";
import { exportOpenCodeV2Turn, readOpenCodeV2History } from "./history.js";
import { readOpenCodeTurnEvidence } from "./turn-evidence.js";
import { OpenCodeAcpTurn } from "./transcript.js";
import { openCodeSessionSize } from "../file-size.js";
import { openCodeEnv } from "../shared.js";

type Turn = {
  messageId: string;
  stream: OpenCodeAcpTurn;
  response: Promise<unknown>;
  submitted: boolean;
  cancellation?: Promise<void>;
};

const turnEnded = { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.TURN_ENDED } as const;
const prompt = (text: string) => [{ type: "text", text }];
const completeStops = new Set(["end_turn", "max_tokens", "max_turn_requests", "refusal"]);

export class OpenCodeAcpSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId = OPENCODE_TARGET_ID;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private activeTurn?: Turn;
  private closing?: Promise<void>;
  private servedModel?: string;

  constructor(
    private readonly connection: OpenCodeAcpConnection,
    readonly nativeSessionId: string,
    private readonly historyOptions: HarnessReadHistoryOptions,
    configOptions: unknown,
  ) {
    this.updateModel(configOptions);
    connection.peer.onNotification("session/update", params => {
      if (params.sessionId !== this.nativeSessionId) return;
      const update = asRecord(params.update);
      if (!update) return;
      if (update.sessionUpdate === "config_option_update") this.updateModel(update.configOptions);
      this.activeTurn?.stream.update(update);
    });
    connection.peer.onRequest("session/request_permission", params => {
      const options = Array.isArray(params.options) ? params.options : [];
      const reject = options.map(asRecord).find(option => option?.kind === "reject_once");
      const optionId = asString(reject?.optionId);
      this.emit({ type: "notice", messageId: this.activeTurn?.messageId, level: "warn",
        text: "OpenCode requested a tool permission that could not be approved in this session." });
      return { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } };
    });
    connection.peer.onClose(error => {
      const reason = this.closing ? undefined : [error?.message ?? "OpenCode ACP disconnected.", connection.failureContext()].filter(Boolean).join(" ");
      this.emit({ type: "session-closed", reason });
      this.listeners.clear();
    });
  }

  async fileSize(): Promise<number | null> {
    if (this.closing || this.connection.peer.isClosed) return null;
    const size = await openCodeSessionSize(openCodeEnv(this.historyOptions.environment), this.nativeSessionId, 2);
    return this.closing || this.connection.peer.isClosed ? null : size;
  }

  private updateModel(options: unknown) {
    if (!Array.isArray(options)) return;
    const model = asString(options.map(asRecord).find(option => option?.id === "model")?.currentValue);
    if (model) this.servedModel = model.slice(model.indexOf("/") + 1);
  }

  async status(): Promise<HarnessSessionStatus> {
    const state = this.closing || this.connection.peer.isClosed ? "exited" : this.activeTurn ? "running" : "idle";
    return { state, nativeSessionId: this.nativeSessionId };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    if (this.activeTurn) throw conflict("OpenCode session already has an active turn.");
    if (this.closing || this.connection.peer.isClosed) {
      throw unavailable("消息没发出，因为 OpenCode 服务已退出。请先重启该成员或会话，再重新发送。", {
        code: "PROCESS_EXITED",
        engineName: "OpenCode",
        deliveryUncertain: false,
      });
    }
    const messageId = options.messageId ?? randomUUID();
    const stream = new OpenCodeAcpTurn(messageId, event => this.emit(event));
    const before = exportOpenCodeV2Turn(this.historyOptions).catch(() => undefined);
    const turn: Turn = {
      messageId, stream, submitted: false,
      response: before.then(() => {
        if (turn.cancellation || this.closing || options.signal?.aborted) return { stopReason: "cancelled" };
        turn.submitted = true;
        return this.connection.peer.call("session/prompt", {
          sessionId: this.nativeSessionId, prompt: prompt(text.trim()),
        }, 900_000);
      }),
    };
    this.activeTurn = turn;
    const onAbort = () => { void this.interrupt().catch(() => {}); };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      this.emit({ type: "turn-started", messageId });
      const response = asRecord(await turn.response);
      const reason = asString(response?.stopReason);
      const error = reason === "cancelled" ? "Turn interrupted." :
        !reason || !completeStops.has(reason) ? "OpenCode did not report a completed turn." : undefined;
      const prior = await before;
      const evidence = !error && prior
        ? readOpenCodeTurnEvidence(prior, await exportOpenCodeV2Turn(this.historyOptions).catch(() => undefined), text.trim())
        : undefined;
      const result: HarnessTurnResult = {
        messageId, nativeSessionId: this.nativeSessionId, accepted: true, complete: !error,
        text: stream.text.join("") || undefined, servedModel: this.servedModel, ...evidence, ...(error ? { error } : {}),
      };
      this.emit(error ? { type: "turn-failed", messageId, error } : { type: "turn-completed", result });
      return result;
    } catch (error) {
      const wrapped = isVortexError(error)
        ? new VortexError(error.code, error.message, {
          ...error.details,
          ...(turn.submitted
            ? error.details?.deliveryUncertain === false
              ? {}
              : { code: error.details?.code ?? "DELIVERY_UNVERIFIED", engineName: "OpenCode", deliveryUncertain: true }
            : { deliveryUncertain: false }),
        })
        : unavailable(
          turn.submitted
            ? "OpenCode 没有返回确认，暂时无法判断消息是否送达。请先查看 OpenCode 会话记录，确认没收到再重发。"
            : "消息没发出，OpenCode 服务未能接收请求。请先检查或重启该成员，再重新发送。",
          turn.submitted
            ? { code: "DELIVERY_UNVERIFIED", engineName: "OpenCode", deliveryUncertain: true }
            : { deliveryUncertain: false },
        );
      this.emit({ type: "turn-failed", messageId, error: wrapped.message });
      if ((error as { code?: string })?.code === "TIMEOUT") await this.connection.stop();
      throw wrapped;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      this.activeTurn = undefined;
    }
  }

  async steer(text: string, options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    if (!this.activeTurn?.submitted || this.activeTurn.cancellation || this.closing || this.connection.peer.isClosed) return turnEnded;
    if (!this.connection.steering) return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.STATE_UNKNOWN };
    try {
      const result = asRecord(await this.connection.peer.call("_session/steering", { sessionId: this.nativeSessionId, prompt: prompt(text.trim()) }));
      if (result?.outcome === "injected") return { accepted: true, mode: "native" };
      if (result?.outcome === "promptRequired") return turnEnded;
    } catch (error) {
      if ((error as { code?: string })?.code === "NOT_SUPPORTED") {
        return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.STATE_UNKNOWN };
      }
    }
    return { accepted: false, outcome: "unverified", reason: HARNESS_STEER_REASONS.UNVERIFIED };
  }

  async interrupt() {
    const turn = this.activeTurn;
    if (!turn || this.closing || this.connection.peer.isClosed) return;
    return turn.cancellation ??= this.cancelTurn(turn);
  }

  private async cancelTurn(turn: Turn) {
    if (turn.submitted) this.connection.peer.notify("session/cancel", { sessionId: this.nativeSessionId });
    let timer: NodeJS.Timeout | undefined;
    try {
      // A rejected prompt still ended the in-flight turn. send() reports the prompt's own error.
      await Promise.race([turn.response.catch(() => undefined), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeoutError("OpenCode did not acknowledge the interruption.")), 5_000);
        timer.unref();
      })]);
    } catch (error) {
      await this.connection.stop();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  history(options: HarnessHistoryOptions = {}) {
    return readOpenCodeV2History({ ...this.historyOptions, ...options, nativeSessionId: this.nativeSessionId });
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
      if (!peer.isClosed && closeSession) await peer.call("session/close", { sessionId: this.nativeSessionId }, 3_000);
    } catch {
      // Always release the owned process, including a hung ACP server.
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
