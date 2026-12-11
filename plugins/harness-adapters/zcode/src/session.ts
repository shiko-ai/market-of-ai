import { randomUUID } from "node:crypto";
import {
  HARNESS_STEER_REASONS, conflict, invalidArgument, unavailable,
  type HarnessHistoryOptions, type HarnessSendOptions, type HarnessSession,
  type HarnessSessionMetrics, type HarnessSessionStatus, type HarnessSteerOptions,
  type HarnessSteerResult, type HarnessTurnEvent, type HarnessTurnResult,
} from "@vortex-of-ai/ai-law-contracts";
import { buildSessionMetrics, cachedFileSize, pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import type { ZcodeProtocolClient } from "./protocol.js";
import { asRecord, asString, ZCODE_TARGET_ID } from "./shared.js";
import { mapZcodeMessages } from "./transcript.js";
import { nativeCount, ZcodeTurnEvidence } from "./turn-evidence.js";

const TURN_TIMEOUT_MS = 900_000;

type Terminal = { payload: Record<string, unknown> } | { error: string };
interface UnpairedCompletion {
  requestId: string;
  inputTokens: number;
  model?: string;
  usageEventId?: string;
  metrics?: HarnessSessionMetrics;
}

interface ActiveTurn {
  messageId: string;
  inputId: string;
  resolve: (result: HarnessTurnResult) => void;
  accepted: boolean;
  acceptedRevision?: number;
  failedRevision?: number;
  nativeTurnId?: string;
  nativeQueryId?: string;
  terminal?: Terminal;
  evidence: ZcodeTurnEvidence;
  seenEvents: Set<string>;
  text: string[];
  firstDeltaAt?: number;
  lastDeltaAt?: number;
  stepSnapshot?: Record<string, unknown>;
  unpairedCompletion?: UnpairedCompletion;
  metrics?: HarnessSessionMetrics;
  stopping?: Promise<void>;
}

export class ZcodeSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId = ZCODE_TARGET_ID;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private activeTurn?: ActiveTurn;
  private closing?: Promise<void>;
  private restoreOnce?: Promise<void>;
  private lastMetrics?: HarnessSessionMetrics;
  private readonly readFileSize: () => Promise<number | null>;

  private modelSelection?: { providerId: string; modelId: string; options?: { reasoningLevel: string } };

  constructor(
    private readonly client: ZcodeProtocolClient,
    readonly nativeSessionId: string,
    modelSelection?: { providerId: string; modelId: string; options?: { reasoningLevel: string } },
    private readonly restore?: () => Promise<void>,
    locateFile?: () => Promise<string | undefined>,
  ) {
    this.readFileSize = cachedFileSize(() => locateFile?.() ?? Promise.resolve(undefined));
    this.modelSelection = modelSelection;
    client.onNotification((method, params) => {
      const turn = this.activeTurn;
      if (!turn || turn.terminal || params.sessionId !== this.nativeSessionId) return;
      if (method === "session/event") this.handleSessionEvent(turn, params);
      if (method === "v4/telemetry/event" && params.kind === "usage.delta") this.observeUsageDelta(turn, params);
      if (method === "state.updated" && params.scope === "session" && params.reason === "prompt_failed") {
        turn.failedRevision = nativeCount(params.revision);
        this.resolveStateFailure(turn);
      }
    });
    client.onClose((error) => {
      if (this.activeTurn) this.finishTurn(this.activeTurn, { error: error?.message ?? "ZCode app-server disconnected." });
      void this.runRestore();
      this.emit({ type: "session-closed", reason: this.closing ? undefined : error?.message ?? "ZCode disconnected." });
      this.listeners.clear();
    });
  }

  async fileSize(): Promise<number | null> {
    if (this.closing || this.client.isClosed) return null;
    const size = await this.readFileSize();
    return this.closing || this.client.isClosed ? null : size;
  }

  private handleSessionEvent(turn: ActiveTurn, event: Record<string, unknown>) {
    const nativeTurnId = asString(event.turnId);
    const payload = asRecord(event.payload);
    if (!nativeTurnId || !payload || (payload.sessionId !== undefined && payload.sessionId !== this.nativeSessionId)
        || (payload.turnId !== undefined && payload.turnId !== nativeTurnId)
        || (payload.inputId !== undefined && payload.inputId !== turn.inputId)) return;

    const kind = event.type;
    const isTerminal = kind === "turn.completed" || kind === "turn.failed";
    if (!turn.nativeTurnId && (kind === "turn.started" || isTerminal) && payload.inputId === turn.inputId) {
      turn.nativeTurnId = nativeTurnId;
      turn.nativeQueryId = asString(payload.queryId) ?? undefined;
    }
    if (turn.nativeTurnId !== nativeTurnId) return;
    const eventId = asString(event.eventId);
    if (eventId) {
      if (turn.seenEvents.has(eventId)) return;
      turn.seenEvents.add(eventId);
    }
    if (isTerminal) {
      turn.terminal = kind === "turn.completed"
        ? { payload }
        : { error: asString(asRecord(payload.error)?.message) ?? asString(payload.error) ?? "ZCode turn failed." };
      if (turn.accepted) this.finishTurn(turn, turn.terminal);
      return;
    }
    if (kind === "session.updated" && payload.querySource === "main_turn") this.observeStep(turn, payload, eventId);
    if (kind === "model.streaming") {
      if (payload.kind === "text_delta" || payload.kind === "reasoning_delta") this.emitDelta(turn, payload);
      if (payload.kind === "tool_call" || payload.kind === "tool_input_start") this.emitTool(turn, payload);
    }
    if (kind === "tool.updated") this.emitTool(turn, payload);
  }

  private resolveStateFailure(turn: ActiveTurn) {
    // A prompt can fail before ZCode assigns a turn ID. The accepted revision identifies its fallback failure.
    if (!turn.terminal && turn.acceptedRevision !== undefined && turn.failedRevision === turn.acceptedRevision + 1) {
      this.finishTurn(turn, { error: "ZCode app-server reported that the prompt failed." });
    }
  }

  private observeUsageDelta(turn: ActiveTurn, params: Record<string, unknown>) {
    const completion = turn.unpairedCompletion;
    if (!completion || !turn.nativeTurnId || params.turnId !== turn.nativeTurnId || params.requestId !== completion.requestId
        || nativeCount(params.inputTokens) !== completion.inputTokens
        || (completion.model && params.modelId !== undefined && params.modelId !== completion.model)) return;
    completion.usageEventId = asString(params.eventId) ?? undefined;
  }

  private observeStep(turn: ActiveTurn, payload: Record<string, unknown>, eventId: string | null) {
    if (turn.nativeQueryId && payload.queryId !== undefined && payload.queryId !== turn.nativeQueryId) return;
    if (payload.type === "model_request_started") {
      if (turn.evidence.startRequest(payload)) {
        turn.stepSnapshot = undefined;
        turn.unpairedCompletion = undefined;
        turn.metrics = undefined;
      }
      return;
    }
    if (payload.type === "model_request_completed") {
      if (!turn.evidence.recordRequest(payload)) {
        turn.stepSnapshot = undefined;
        turn.metrics = undefined;
        const requestId = asString(payload.requestId);
        const inputTokens = nativeCount(asRecord(payload.usage)?.inputTokens);
        turn.unpairedCompletion = requestId && inputTokens !== undefined
          ? { requestId, inputTokens, model: asString(payload.modelId) ?? undefined }
          : undefined;
      }
      return;
    }
    if (payload.type !== undefined) return;
    const unpaired = turn.unpairedCompletion;
    if (!turn.evidence.latestCompletion) {
      // The usage delta and its context snapshot share a native event ID.
      if (!unpaired || !eventId || eventId !== unpaired.usageEventId
          || nativeCount(asRecord(payload.usage)?.inputTokens) !== unpaired.inputTokens) return;
      unpaired.metrics = buildSessionMetrics({
        model: unpaired.model,
        contextUsedTokens: unpaired.inputTokens,
        contextWindowTokens: nativeCount(payload.contextWindow),
      });
    }
    turn.stepSnapshot = payload;
    turn.metrics = this.stepMetrics(turn);
    if (turn.metrics) this.emit({ type: "metrics", messageId: turn.messageId, metrics: turn.metrics });
  }

  private stepMetrics(turn: ActiveTurn) {
    const step = turn.evidence.latestCompletion;
    if (!step) return turn.unpairedCompletion?.metrics;
    const snapshot = turn.stepSnapshot;
    const sample = asRecord(snapshot?.usage);
    const { inputTokens, outputTokens, totalTokens } = step.usage;
    // A snapshot without a request ID can fill missing input only when it corroborates this step.
    const snapshotMatches = totalTokens !== undefined && outputTokens !== undefined
      && sample?.totalTokens === totalTokens && sample?.outputTokens === outputTokens;
    const durationMs = !turn.evidence.hasTools && nativeCount(snapshot?.toolCallCount) === 0
      && turn.firstDeltaAt !== undefined && turn.lastDeltaAt !== undefined
      ? turn.lastDeltaAt - turn.firstDeltaAt : undefined;
    return buildSessionMetrics({
      model: step.model,
      contextUsedTokens: inputTokens ?? (snapshotMatches ? nativeCount(sample?.inputTokens) : undefined),
      contextWindowTokens: nativeCount(snapshot?.contextWindow),
      outputTokens,
      reasoningAccounting: "included",
      durationMs,
      speedBasis: "stream",
    });
  }

  private emitDelta(turn: ActiveTurn, { kind, delta }: Record<string, unknown>) {
    if (typeof delta !== "string" || !delta.length) return;
    const now = Date.now();
    turn.firstDeltaAt ??= now;
    turn.lastDeltaAt = now;
    if (kind === "text_delta") turn.text.push(delta);
    this.emit({ type: kind === "text_delta" ? "text-delta" : "reasoning-delta", messageId: turn.messageId, delta });
  }

  private emitTool(turn: ActiveTurn, payload: Record<string, unknown>) {
    const update = turn.evidence.recordTool(payload);
    if (update) this.emit({ type: "tool-update", messageId: turn.messageId, ...update });
  }

  private finishTurn(turn: ActiveTurn, outcome: Terminal) {
    if (this.activeTurn !== turn) return;
    this.activeTurn = undefined;
    const result: HarnessTurnResult = {
      messageId: turn.messageId,
      nativeSessionId: this.nativeSessionId,
      ...(turn.nativeTurnId && { nativeTurnId: turn.nativeTurnId }),
      accepted: turn.accepted,
      complete: "payload" in outcome,
    };
    if ("error" in outcome) {
      result.error = outcome.error;
      this.emit({ type: "turn-failed", messageId: turn.messageId, error: outcome.error });
    } else {
      const { payload } = outcome;
      const final = typeof payload.response === "string" ? payload.response : undefined;
      const text = final || turn.text.join("");
      if (text) result.text = text;
      if (text && !turn.text.length) this.emitDelta(turn, { kind: "text_delta", delta: text });
      this.lastMetrics = this.stepMetrics(turn);
      if (this.lastMetrics) result.metrics = this.lastMetrics;
      Object.assign(result, turn.evidence.result(payload));
      this.emit({ type: "turn-completed", result });
    }
    turn.resolve(result);
  }

  async status(): Promise<HarnessSessionStatus> {
    const state = this.closing || this.client.isClosed ? "exited" : this.activeTurn ? "running" : "idle";
    const metrics = this.activeTurn ? this.activeTurn.metrics : this.lastMetrics;
    return { state, nativeSessionId: this.nativeSessionId, ...(metrics && { metrics }) };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    if (this.activeTurn) throw conflict("ZCode session already has an active turn.");
    if (this.closing || this.client.isClosed) throw unavailable("ZCode session is closed.");

    let resolve!: ActiveTurn["resolve"];
    const result = new Promise<HarnessTurnResult>(done => { resolve = done; });
    const turn: ActiveTurn = {
      messageId: options.messageId ?? randomUUID(), inputId: randomUUID(), resolve,
      accepted: false, evidence: new ZcodeTurnEvidence(), seenEvents: new Set(), text: [],
    };
    this.activeTurn = turn;
    const onAbort = () => { void this.stopTurn(turn, "Turn interrupted."); };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(() => { void this.stopTurn(turn, "ZCode did not report a terminal result in time."); }, TURN_TIMEOUT_MS);
    timeout.unref();
    try {
      this.emit({ type: "turn-started", messageId: turn.messageId });
      const sendPayload = {
        sessionId: this.nativeSessionId,
        inputId: turn.inputId,
        content: text.trim(),
      };
      let rawAck: unknown;
      try {
        rawAck = await this.client.call("session/send", {
          ...sendPayload,
          ...(this.modelSelection && { modelSelection: this.modelSelection }),
        });
      } catch (err) {
        if (this.modelSelection && /Unrecognized key.*modelSelection/i.test(err instanceof Error ? err.message : String(err))) {
          const sel = this.modelSelection;
          await this.client.call("session/setModel", {
            sessionId: this.nativeSessionId,
            model: { providerId: sel.providerId, modelId: sel.modelId },
          });
          if (sel.options?.reasoningLevel) {
            await this.client.call("session/setThoughtLevel", {
              sessionId: this.nativeSessionId,
              thoughtLevel: sel.options.reasoningLevel,
            }).catch(() => undefined);
          }
          this.modelSelection = undefined;
          rawAck = await this.client.call("session/send", sendPayload);
        } else {
          throw err;
        }
      }
      const ack = asRecord(rawAck);
      if (this.activeTurn === turn) {
        if (ack?.accepted !== true || ack.sessionId !== this.nativeSessionId) {
          throw unavailable("ZCode did not accept the prompt for this session.");
        }
        turn.accepted = true;
        turn.acceptedRevision = nativeCount(ack.stateRevision);
        if (turn.terminal) this.finishTurn(turn, turn.terminal);
        else this.resolveStateFailure(turn);
      }
      return await result;
    } catch (error) {
      this.finishTurn(turn, { error: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      clearTimeout(timeout);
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

  private async stopTurn(turn: ActiveTurn, error: string) {
    if (this.activeTurn !== turn || this.closing || this.client.isClosed) return;
    await (turn.stopping ??= this.client.call("session/stop", { sessionId: this.nativeSessionId }, 5_000)
      .catch(() => undefined).then(() => this.finishTurn(turn, { error })));
  }

  async interrupt() {
    if (this.activeTurn) await this.stopTurn(this.activeTurn, "Turn interrupted.");
  }

  async history(options: HarnessHistoryOptions = {}) {
    const res = asRecord(await this.client.call("session/messages", {
      sessionId: this.nativeSessionId,
      ...(options.limit ? { limit: options.limit } : {}),
    }, 10_000));
    return pageHistory(mapZcodeMessages(Array.isArray(res?.messages) ? res.messages : []), options);
  }

  onEvent(listener: (event: HarnessTurnEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private runRestore() {
    return this.restoreOnce ??= this.restore?.().catch(() => undefined) ?? Promise.resolve();
  }

  close() {
    return this.closing ??= (async () => {
      try {
        if (!this.client.isClosed) await this.client.call("session/close", { sessionId: this.nativeSessionId }, 3_000);
      } catch {}
      finally {
        await this.client.stop();
        await this.runRestore();
      }
    })();
  }

  private emit(event: HarnessTurnEvent) {
    for (const listener of this.listeners) {
      try { listener(event); } catch {}
    }
  }
}
