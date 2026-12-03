import { pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import { codexHistoryHome, codexRolloutOffset, readCodexRollout, threadMessages } from "./history.js";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import {
  HARNESS_STEER_REASONS,
  conflict,
  failedPrecondition,
  invalidArgument,
  unavailable,
  type HarnessHistoryOptions,
  type HarnessHistoryResult,
  type HarnessLaunchPlan,
  type HarnessSendOptions,
  type HarnessSession,
  type HarnessSessionStatus,
  type HarnessSteerOptions,
  type HarnessSteerResult,
  type HarnessTurnEvent,
  type HarnessTurnResult,
} from "@vortex-of-ai/ai-law-contracts";
import { JsonRpcPeer, stopOwned } from "@vortex-of-ai/ai-tide-core";
import { CODEX_TARGET_ID } from "./location.js";
import {
  CODEX_EXPERIMENTAL_API,
  asRecord,
  asString,
  isActiveWriterError,
  spawnCodexAppServer,
  type AppServerConn,
} from "./app-server.js";
import { queueCodexMessage, readQueuedTurn } from "./desktop-queue.js";
import { handleTurnNotification, type PendingTurn } from "./turn-events.js";

const TERMINAL_TURN_STATUSES = new Set(["completed", "failed", "interrupted"]);

function resolveEffectiveSandboxOverride(raw: Record<string, unknown> | null): string | undefined {
  const config = asRecord(raw?.config);
  const layers = Array.isArray(raw?.layers) ? raw.layers : null;
  if (layers && layers.length > 0) {
    for (const entry of layers) {
      const layer = asRecord(entry);
      if (!layer || layer.disabledReason != null) continue;
      const layerConfig = asRecord(layer.config);
      if (!layerConfig) continue;
      // Within the same layer, named default_permissions takes precedence over legacy sandbox_mode.
      // Across layers, higher-precedence layers come first in config/read({ includeLayers: true }).
      if (asString(layerConfig.default_permissions)) return undefined;
      const sandboxMode = asString(layerConfig.sandbox_mode);
      if (sandboxMode) return sandboxMode;
    }
    return undefined;
  }
  if (asString(config?.default_permissions)) return undefined;
  return asString(config?.sandbox_mode) ?? undefined;
}

async function readCodexPermissionOverrides(
  peer: JsonRpcPeer,
  cwd: string,
  baseConfig?: Record<string, unknown>,
  timeoutMs?: number,
  experimentalApi = CODEX_EXPERIMENTAL_API,
): Promise<Record<string, unknown>> {
  try {
    const raw = asRecord(
      await peer.call("config/read", { cwd, includeLayers: true }, Math.min(timeoutMs ?? 5_000, 5_000)),
    );
    const config = asRecord(raw?.config);
    if (!config) return {};
    const overrides: Record<string, unknown> = {};
    const approvalPolicy = config.approval_policy;
    if (asString(approvalPolicy) || (experimentalApi && asRecord(approvalPolicy))) {
      overrides.approvalPolicy = approvalPolicy;
    } else if (asRecord(approvalPolicy)) {
      // Under experimentalApi: false, passing granular via top-level approvalPolicy fails with -32600,
      // while merging it into config.approval_policy applies the granular policy cleanly.
      overrides.config = { ...(baseConfig ?? {}), approval_policy: approvalPolicy };
    }
    const sandboxMode = resolveEffectiveSandboxOverride(raw);
    if (sandboxMode) {
      overrides.sandbox = sandboxMode;
    }
    return overrides;
  } catch {
    return {};
  }
}

export class CodexAppServerSession implements HarnessSession {
  readonly id: string;
  readonly targetId = CODEX_TARGET_ID;
  readonly nativeSessionId: string;

  private conn: AppServerConn | null;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly launch: HarnessLaunchPlan;
  private readonly threadSettings: Record<string, unknown>;
  private readonly configuredMcpServers: ReadonlySet<string>;
  private readonly timeoutMs?: number;
  private readonly model?: string;
  private readonly reasoningEffort?: string;
  private readonly cleanupLinks: string[];
  private readonly onCloseCleanup?: () => Promise<void>;
  private readonly pollIntervalMs: number;
  private readonly isGateway: boolean;

  private acquiringConn: Promise<AppServerConn> | null = null;
  private pendingAcquiringInterrupt = false;
  private pendingTurn: PendingTurn | null = null;
  private externalSending = false;
  private externalQueueReady: Promise<boolean> | null = null;
  private externalSteerTail = Promise.resolve();
  private threadState: "idle" | "error" = "idle";
  private threadErrorReason?: string;
  private closed = false;

  constructor(params: {
    conn: AppServerConn | null;
    nativeSessionId: string;
    launch: HarnessLaunchPlan;
    threadSettings: Record<string, unknown>;
    configuredMcpServers: ReadonlySet<string>;
    timeoutMs?: number;
    model?: string;
    reasoningEffort?: string;
    cleanupLinks?: string[];
    onCloseCleanup?: () => Promise<void>;
    pollIntervalMs?: number;
    isGateway?: boolean;
  }) {
    this.id = `codex-${randomUUID()}`;
    this.conn = params.conn;
    this.nativeSessionId = params.nativeSessionId;
    this.launch = params.launch;
    this.threadSettings = params.threadSettings;
    this.configuredMcpServers = params.configuredMcpServers;
    this.timeoutMs = params.timeoutMs;
    this.model = params.model;
    this.reasoningEffort = params.reasoningEffort;
    this.cleanupLinks = params.cleanupLinks ?? [];
    this.onCloseCleanup = params.onCloseCleanup;
    this.pollIntervalMs = params.pollIntervalMs ?? 500;
    this.isGateway = params.isGateway ?? false;
    if (this.conn) this.attachConn(this.conn);
  }

  private attachConn(conn: AppServerConn): void {
    conn.peer.onAnyNotification((method, payload) => {
      if (this.conn === conn) handleTurnNotification(method, payload, this.nativeSessionId, this.pendingTurn,
        event => this.emit(event), (status, detail) => this.finishTurn(status, detail), () => this.interrupt());
    });
    conn.child.once("exit", (code, signal) => {
      if (conn.releasing) return;
      void stopOwned(conn.child).catch(() => {});
      if (this.conn !== conn) return;
      this.conn = null;
      const turn = this.clearPendingTurn();
      if (turn) {
        const reason = `Codex app-server exited (code=${String(code)}, signal=${String(signal)})`;
        this.threadState = "error";
        this.threadErrorReason = reason;
        turn.reject(unavailable(reason));
      }
    });
  }

  private async releaseConn(target?: AppServerConn | null): Promise<void> {
    const conn = target ?? this.conn;
    if (!conn || conn.releasing) return;
    conn.releasing = true;
    if (this.conn === conn) this.conn = null;
    conn.peer.close();
    await stopOwned(conn.child).catch(() => {});
  }

  private async acquireForTurn(): Promise<AppServerConn> {
    if (this.conn && !this.conn.peer.isClosed && this.conn.child.exitCode === null) {
      return this.conn;
    }
    const { child, peer } = await spawnCodexAppServer({
      launch: this.launch,
      timeoutMs: this.timeoutMs,
      configuredMcpServers: this.configuredMcpServers,
    });
    let externalWriter = false;
    try {
      const permissionOverrides = await readCodexPermissionOverrides(
        peer,
        this.launch.cwd,
        asRecord(this.threadSettings.config) ?? undefined,
        this.timeoutMs,
      );
      await peer.call("thread/resume", {
        ...this.threadSettings,
        ...permissionOverrides,
        threadId: this.nativeSessionId,
      });
    } catch (error) {
      if (!isActiveWriterError(error)) {
        peer.close();
        await stopOwned(child).catch(() => {});
        throw error;
      }
      if (this.isGateway) {
        peer.close();
        await stopOwned(child).catch(() => {});
        throw failedPrecondition(
          "This gateway Codex thread already has an active writer; gateway sessions cannot fall back to Codex Desktop queue.",
          { code: "GATEWAY_DESKTOP_CONFLICT" },
        );
      }
      externalWriter = true;
    }
    const conn: AppServerConn = { child, peer, externalWriter };
    this.conn = conn;
    this.attachConn(conn);
    return conn;
  }

  async status(): Promise<HarnessSessionStatus> {
    const nativeSessionId = this.nativeSessionId;
    if (this.closed) return { state: "exited", nativeSessionId };
    if (this.acquiringConn || this.pendingTurn || this.externalSending) return { state: "running", nativeSessionId };
    return {
      state: this.threadState,
      nativeSessionId,
      ...(this.threadState === "error" && this.threadErrorReason ? { reason: this.threadErrorReason } : {}),
    };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    const trimmed = text.trim();
    if (!trimmed) throw invalidArgument("Message text must not be empty.");
    if (this.closed) {
      throw unavailable("Codex session is closed.");
    }
    if (this.acquiringConn || this.pendingTurn || this.externalSending) {
      throw conflict("Codex session already has an active turn in progress.");
    }

    this.pendingAcquiringInterrupt = false;
    const messageId = options.messageId ?? randomUUID();
    const acquiring = this.acquireForTurn();
    this.acquiringConn = acquiring;
    let acquired: AppServerConn | undefined;
    try {
      const conn = await acquiring;
      acquired = conn;
      options.signal?.throwIfAborted();
      if (this.closed) throw unavailable("Codex session is closed.");
      if (conn.externalWriter) {
        if (this.isGateway) {
          throw failedPrecondition(
            "This gateway Codex thread already has an active writer; gateway sessions cannot fall back to Codex Desktop queue.",
            { code: "GATEWAY_DESKTOP_CONFLICT" },
          );
        }
        return await this.sendViaQueue(conn.peer, trimmed, messageId, options);
      }
      const input = [{ type: "text", text: trimmed }];

      let resolveTurn!: (result: HarnessTurnResult) => void;
      let rejectTurn!: (error: Error) => void;
      const turnPromise = new Promise<HarnessTurnResult>((res, rej) => {
        resolveTurn = res;
        rejectTurn = rej;
      });
      let resolveTurnId!: PendingTurn["resolveTurnId"];
      const turnIdReady = new Promise<string | null>((resolveId) => { resolveTurnId = resolveId; });
      const pending: PendingTurn = {
        messageId,
        turnId: null,
        turnIdReady,
        resolveTurnId,
        text: "",
        interruptRequested: this.pendingAcquiringInterrupt,
        resolve: resolveTurn,
        reject: rejectTurn,
      };
      this.pendingAcquiringInterrupt = false;
      this.pendingTurn = pending;
      this.acquiringConn = null;
      if (options.signal) {
        const onAbort = () => {
          void this.interrupt().catch(() => undefined);
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        pending.signalCleanup = () => options.signal?.removeEventListener("abort", onAbort);
      }
      const start = async () => {
        const response = asRecord(
          await conn.peer.call("turn/start", {
            threadId: this.nativeSessionId,
            input,
            ...(this.model ? { model: this.model } : {}),
            ...(this.reasoningEffort ? { effort: this.reasoningEffort } : {}),
          }),
        );
        const turn = asRecord(response?.turn);
        const turnId = asString(turn?.id);
        const turnStatus = asString(turn?.status) ?? "inProgress";

        if (this.pendingTurn !== pending) return;
        if (TERMINAL_TURN_STATUSES.has(turnStatus)) {
          this.finishTurn(turnStatus, asString(asRecord(turn?.error)?.message) ?? undefined);
        } else if (turnId) {
          pending.turnId = turnId;
          pending.resolveTurnId(turnId);
          if (pending.interruptRequested) await this.interrupt();
        } else if (!pending.turnId) {
          throw unavailable("Codex app-server did not return a turn id.");
        }
      };
      try {
        const [, result] = await Promise.all([start(), turnPromise]);
        return result;
      } catch (error) {
        if (this.pendingTurn === pending) this.clearPendingTurn();
        throw error;
      }
    } finally {
      if (this.acquiringConn === acquiring) {
        this.acquiringConn = null;
        this.pendingAcquiringInterrupt = false;
      }
      // Release app-server immediately when idle so Codex Desktop never sees "This is open in another app".
      if (acquired) await this.releaseConn(acquired);
    }
  }

  async steer(text: string, options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    options.signal?.throwIfAborted();
    const trimmed = text.trim();
    if (!trimmed) throw invalidArgument("Message text must not be empty.");
    const ended = { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.TURN_ENDED } as const;
    if (this.closed) return ended;
    if (this.acquiringConn) {
      const conn = await this.acquiringConn.catch(() => null);
      if (!conn || this.conn !== conn || this.closed) return ended;
    }

    const ready = this.externalQueueReady;
    if (ready) {
      const result = this.externalSteerTail.then(async () => {
        if (!(await ready) || this.externalQueueReady !== ready || this.closed) return ended;
        options.signal?.throwIfAborted();
        await queueCodexMessage(this.launch, this.nativeSessionId, trimmed, options.signal);
        return { accepted: true, mode: "queued" } as const;
      });
      this.externalSteerTail = result.then(() => undefined, () => undefined);
      return result;
    }

    const pending = this.pendingTurn;
    const conn = this.conn;
    if (!pending || !conn || conn.externalWriter) return ended;
    await pending.turnIdReady;
    const expectedTurnId = pending.turnId;
    if (!expectedTurnId || this.pendingTurn !== pending || this.conn !== conn || conn.peer.isClosed || this.closed) {
      return ended;
    }
    options.signal?.throwIfAborted();
    try {
      const result = await conn.peer.call<{ turnId?: string }>("turn/steer", {
        threadId: this.nativeSessionId,
        expectedTurnId,
        input: [{ type: "text", text: trimmed }],
        ...(options.messageId ? { clientUserMessageId: options.messageId } : {}),
      });
      return { accepted: true, mode: "native", turnId: result.turnId ?? expectedTurnId };
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "no active turn to steer" || /^expected active turn id .+ but found .+$/.test(message)) {
        return ended;
      }
      throw error;
    }
  }

  async interrupt(): Promise<void> {
    if (this.closed) return;
    let acquired: AppServerConn | null = null;
    if (this.acquiringConn) {
      this.pendingAcquiringInterrupt = true;
      acquired = await this.acquiringConn.catch(() => null);
      if (this.closed) return;
    }
    if (this.externalSending || acquired?.externalWriter) {
      throw failedPrecondition("Codex Desktop owns this turn and cannot be interrupted from Shiko.", {
        code: "INTERRUPT_EXTERNAL_WRITER",
      });
    }
    const pending = this.pendingTurn;
    const peer = this.conn?.peer;
    if (!pending || !peer || peer.isClosed) return;
    pending.interruptRequested = true;
    if (!pending.turnId || pending.interruptSent) return;
    pending.interruptSent = true;
    try {
      await peer.call("turn/interrupt", { threadId: this.nativeSessionId, turnId: pending.turnId });
    } catch (error) {
      pending.interruptSent = false;
      throw error;
    }
  }

  async history(options: HarnessHistoryOptions = {}): Promise<HarnessHistoryResult> {
    if (this.closed) throw unavailable("Codex session is closed.");
    const rollout = () => readCodexRollout(codexHistoryHome({ env: this.launch.env }), this.nativeSessionId, options);
    if (this.pendingTurn || this.acquiringConn || this.externalSending || codexRolloutOffset(options.beforeId) !== undefined)
      return rollout();
    let temporary: { child: ChildProcess; peer: JsonRpcPeer } | undefined;
    try {
      const peer = this.conn && !this.conn.peer.isClosed ? this.conn.peer
        : (temporary = await spawnCodexAppServer({ launch: this.launch, timeoutMs: this.timeoutMs,
            configuredMcpServers: this.configuredMcpServers })).peer;
      const source = await peer.call("thread/read", { threadId: this.nativeSessionId, includeTurns: true });
      const messages = threadMessages(source);
      if (options.beforeId && !messages.some(({ id }) => id === options.beforeId)) return rollout();
      return pageHistory(messages, options);
    } catch {
      return rollout();
    } finally {
      if (temporary) {
        temporary.peer.close();
        await stopOwned(temporary.child).catch(() => {});
      }
    }
  }

  onEvent(listener: (event: HarnessTurnEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async sendViaQueue(
    peer: JsonRpcPeer, text: string, messageId: string, options: HarnessSendOptions,
  ): Promise<HarnessTurnResult> {
    let resolveQueueReady!: (queued: boolean) => void;
    this.externalQueueReady = new Promise((resolveReady) => { resolveQueueReady = resolveReady; });
    this.externalSending = true;
    this.acquiringConn = null;
    try {
      const { result, interrupted } = await readQueuedTurn(peer, this.launch, this.nativeSessionId, text, messageId,
        this.pollIntervalMs, options.signal, () => this.closed, () => resolveQueueReady(true), event => this.emit(event));
      this.threadState = result.complete || interrupted ? "idle" : "error";
      this.threadErrorReason = result.complete || interrupted ? undefined : result.error;
      if (result.error) this.emit({ type: "turn-failed", messageId, error: result.error });
      else this.emit({ type: "turn-completed", result });
      return result;
    } finally {
      resolveQueueReady(false);
      this.externalQueueReady = null;
      this.externalSending = false;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearPendingTurn()?.reject(unavailable("Codex session is closed."));
    try {
      await this.releaseConn();
    } finally {
      await this.onCloseCleanup?.().catch(() => undefined);
      for (const link of this.cleanupLinks) await rm(link, { force: true }).catch(() => undefined);
      this.emit({ type: "session-closed" });
    }
  }

  private emit(event: HarnessTurnEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  private clearPendingTurn(): PendingTurn | null {
    const pending = this.pendingTurn;
    this.pendingTurn = null;
    pending?.resolveTurnId(null);
    pending?.signalCleanup?.();
    return pending;
  }

  private finishTurn(status: string, detail?: string): void {
    const complete = status === "completed";
    const interrupted = status === "interrupted";
    const errorMessage = complete ? undefined : interrupted ? "Turn interrupted." : detail ?? this.pendingTurn?.error ?? "Codex turn failed.";
    this.threadState = complete || interrupted ? "idle" : "error";
    this.threadErrorReason = complete || interrupted ? undefined : errorMessage;
    const pending = this.clearPendingTurn();
    if (!pending) return;

    const result: HarnessTurnResult = {
      messageId: pending.messageId,
      nativeSessionId: this.nativeSessionId,
      accepted: true,
      complete,
      ...(pending.text ? { text: pending.text } : {}),
      ...(errorMessage ? { error: errorMessage } : {}),
    };
    if (errorMessage) {
      this.emit({ type: "turn-failed", messageId: pending.messageId, error: errorMessage });
    } else {
      this.emit({ type: "turn-completed", result });
    }
    pending.resolve(result);
  }

}
