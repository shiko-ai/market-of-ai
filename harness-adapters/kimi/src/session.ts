import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import {
  HARNESS_STEER_REASONS, conflict, invalidArgument, timeoutError, unavailable,
  type HarnessHistoryOptions, type HarnessLaunchPlan,
  type HarnessMessage, type HarnessMessagePart, type HarnessSendOptions,
  type HarnessSession, type HarnessSessionStatus, type HarnessSteerOptions,
  type HarnessSteerResult, type HarnessTurnEvent, type HarnessTurnResult,
} from "@vortex-of-ai/ai-law-contracts";
import { JsonRpcPeer, LineTransport, spawnOwned, stopOwned } from "@vortex-of-ai/ai-tide-core";
import { pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import { asRecord, asString, KIMI_TARGET_ID } from "./shared.js";

type ToolPart = Extract<HarnessMessagePart, { type: "tool" }>;

function displayValue(value: unknown): string | undefined {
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

function toolStatus(status: unknown): ToolPart["status"] {
  switch (status) {
    case "streaming":
    case "pending": return "pending";
    case "running":
    case "in_progress": return "running";
    case "completed": return "completed";
    case "failed":
    case "error": return "error";
    default: return undefined;
  }
}

export interface KimiAcpConnection {
  peer: JsonRpcPeer;
  closeSession: boolean;
  stop(): Promise<void>;
}

export async function connectKimiAcp(plan: HarnessLaunchPlan, timeoutMs: number): Promise<KimiAcpConnection> {
  const child = await spawnOwned(plan.command, plan.args, { cwd: plan.cwd, env: plan.env, stdio: ["pipe", "pipe", "pipe"] });
  let stopped: Promise<void> | undefined;
  const stopChild = () => stopped ??= stopOwned(child).then(() => undefined);
  if (!child.stdout || !child.stdin) {
    await stopChild();
    throw unavailable("Kimi ACP did not open its stdio pipes.");
  }
  const peer = new JsonRpcPeer(new LineTransport({ input: child.stdout, output: child.stdin }), { defaultTimeoutMs: timeoutMs });
  const stop = () => {
    peer.close();
    return stopChild();
  };
  peer.onClose(() => void stopChild());
  child.once("error", () => peer.close());
  child.once("exit", () => peer.close());
  try {
    const info = asRecord(await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} }));
    if (info?.protocolVersion !== 1) throw unavailable("Kimi did not negotiate ACP protocol version 1.");
    const sessionCaps = asRecord(asRecord(info.agentCapabilities)?.sessionCapabilities);
    return { peer, stop, closeSession: asRecord(sessionCaps?.close) !== null };
  } catch (error) {
    await stop();
    throw error;
  }
}

export class KimiAcpSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId = KIMI_TARGET_ID;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly transcript: HarnessMessage[] = [];
  private activeTurn?: {
    messageId: string;
    text: string[];
    tools: Map<string, ToolPart>;
    response: Promise<unknown>;
    cancellation?: Promise<void>;
  };
  private closing?: Promise<void>;

  constructor(private readonly connection: KimiAcpConnection, readonly nativeSessionId: string) {
    connection.peer.onNotification("session/update", (params) => {
      if (params.sessionId !== this.nativeSessionId || !this.activeTurn) return;
      const update = asRecord(params.update);
      if (!update) return;
      const type = update.sessionUpdate;
      if (type === "agent_message_chunk" || type === "agent_thought_chunk") {
        const content = asRecord(update.content);
        if (content?.type !== "text" || typeof content.text !== "string" || !content.text) return;
        if (type === "agent_message_chunk") this.activeTurn.text.push(content.text);
        this.emit({
          type: type === "agent_message_chunk" ? "text-delta" : "reasoning-delta",
          messageId: this.activeTurn.messageId,
          delta: content.text,
        });
      } else if (type === "tool_call" || type === "tool_call_update") {
        const callId = asString(update.toolCallId);
        if (!callId) return;
        const prev = this.activeTurn.tools.get(callId);
        const tool: ToolPart = {
          type: "tool",
          callId,
          name: asString(update.name) ?? prev?.name ?? asString(update.kind) ?? "tool",
          title: asString(update.title) ?? prev?.title,
          status: toolStatus(update.status) ?? prev?.status ?? "pending",
          input: displayValue(update.rawInput) ?? prev?.input,
          output: contentText(update.content) ?? displayValue(update.rawOutput) ?? prev?.output,
        };
        this.activeTurn.tools.set(callId, tool);
        const { type: _t, ...fields } = tool;
        this.emit({ ...fields, type: "tool-update", messageId: this.activeTurn.messageId, status: tool.status ?? "pending" });
      }
    });
    connection.peer.onRequest("session/request_permission", (params) => {
      const options = Array.isArray(params.options) ? params.options : [];
      const reject = options.map(asRecord).find((opt) => opt?.kind === "reject_once");
      const optionId = asString(reject?.optionId);
      return { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } };
    });
    connection.peer.onClose((error) => {
      this.emit({ type: "session-closed", reason: this.closing ? undefined : error?.message ?? "Kimi ACP disconnected." });
      this.listeners.clear();
    });
  }

  async status(): Promise<HarnessSessionStatus> {
    const state = this.closing || this.connection.peer.isClosed ? "exited" : this.activeTurn ? "running" : "idle";
    return { state, nativeSessionId: this.nativeSessionId };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    if (this.activeTurn) throw conflict("Kimi session already has an active turn.");
    if (this.closing || this.connection.peer.isClosed) throw unavailable("Kimi session is closed.");

    const messageId = options.messageId ?? randomUUID();
    const userText = text.trim();
    this.transcript.push({ id: `user-${messageId}`, role: "user", createdAt: new Date().toISOString(), parts: [{ type: "text", text: userText }] });
    const turn = {
      messageId,
      text: [] as string[],
      tools: new Map<string, ToolPart>(),
      response: this.connection.peer.call("session/prompt", {
        sessionId: this.nativeSessionId,
        prompt: [{ type: "text", text: userText }],
      }, 900_000),
    };
    this.activeTurn = turn;
    const onAbort = () => { void this.interrupt().catch(() => {}); };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      this.emit({ type: "turn-started", messageId });
      const res = asRecord(await turn.response);
      const reason = asString(res?.stopReason);
      const complete = reason === "end_turn" || reason === "max_tokens" || reason === "max_turn_requests" || reason === "refusal";
      const reply = turn.text.join("") || undefined;
      if (reply) {
        this.transcript.push({ id: messageId, role: "assistant", createdAt: new Date().toISOString(), parts: [{ type: "text", text: reply }] });
      }
      const error = reason === "cancelled" ? "Turn interrupted." : !complete ? "Kimi did not report a completed turn." : undefined;
      const result: HarnessTurnResult = {
        messageId,
        nativeSessionId: this.nativeSessionId,
        accepted: true,
        complete: !error,
        text: reply,
        ...(error ? { error } : {}),
      };
      this.emit(error ? { type: "turn-failed", messageId, error } : { type: "turn-completed", result });
      return result;
    } catch (error) {
      this.emit({ type: "turn-failed", messageId, error: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      this.activeTurn = undefined;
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
    const turn = this.activeTurn;
    if (!turn || this.closing || this.connection.peer.isClosed) return;
    return turn.cancellation ??= (async () => {
      this.connection.peer.notify("session/cancel", { sessionId: this.nativeSessionId });
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          turn.response.catch(() => undefined),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(timeoutError("Kimi did not acknowledge the interruption.")), 5_000);
            timer.unref();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    })();
  }

  async history(options: HarnessHistoryOptions = {}) {
    return pageHistory(this.transcript, options);
  }

  onEvent(listener: (event: HarnessTurnEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  close() {
    return this.closing ??= (async () => {
      try {
        if (!this.connection.peer.isClosed && this.connection.closeSession) {
          await this.connection.peer.call("session/close", { sessionId: this.nativeSessionId }, 3_000);
        }
      } catch {}
      finally { await this.connection.stop(); }
    })();
  }

  private emit(event: HarnessTurnEvent) {
    for (const l of this.listeners) {
      try { l(event); } catch {}
    }
  }
}

export class KimiDaimonSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId = KIMI_TARGET_ID;
  readonly nativeSessionId: string;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly transcript: HarnessMessage[] = [];
  private activeChild?: ChildProcess;
  private closed = false;

  constructor(
    private readonly plan: HarnessLaunchPlan,
    nativeSessionId: string,
    private readonly model?: string,
    private readonly thinking?: string,
  ) {
    this.nativeSessionId = nativeSessionId;
  }

  async status(): Promise<HarnessSessionStatus> {
    return {
      state: this.closed ? "exited" : this.activeChild ? "running" : "idle",
      nativeSessionId: this.nativeSessionId,
    };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    if (this.activeChild) throw conflict("Kimi session already has an active turn.");
    if (this.closed) throw unavailable("Kimi session is closed.");

    const messageId = options.messageId ?? randomUUID();
    const userText = text.trim();
    this.transcript.push({ id: `user-${messageId}`, role: "user", createdAt: new Date().toISOString(), parts: [{ type: "text", text: userText }] });

    const args = [
      "run",
      "--prompt", userText,
      "--session", this.nativeSessionId,
      ...(this.model ? ["--model", this.model] : []),
      ...(this.thinking && this.thinking !== "default" ? ["--thinking", this.thinking] : []),
    ];

    const child = await spawnOwned(this.plan.command, args, {
      cwd: this.plan.cwd,
      env: this.plan.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.activeChild = child;
    let interrupted = false;
    const onAbort = () => {
      interrupted = true;
      void stopOwned(child).catch(() => {});
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const chunks: string[] = [];
    let stderr = "";
    this.emit({ type: "turn-started", messageId });

    try {
      const code = await new Promise<number | null>((resolveCode, rejectErr) => {
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          chunks.push(chunk);
          this.emit({ type: "text-delta", messageId, delta: chunk });
        });
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
        child.once("error", rejectErr);
        child.once("exit", (exitCode) => resolveCode(exitCode));
      });

      const reply = chunks.join("").trim() || undefined;
      if (reply) {
        this.transcript.push({ id: messageId, role: "assistant", createdAt: new Date().toISOString(), parts: [{ type: "text", text: reply }] });
      }
      const error = interrupted
        ? "Turn interrupted."
        : code !== 0
          ? `kimi-daimon exited with code ${code}: ${stderr.trim() || "unknown error"}`
          : undefined;
      const result: HarnessTurnResult = {
        messageId,
        nativeSessionId: this.nativeSessionId,
        accepted: true,
        complete: !error,
        text: reply,
        servedModel: this.model,
        ...(error ? { error } : {}),
      };
      this.emit(error ? { type: "turn-failed", messageId, error } : { type: "turn-completed", result });
      return result;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      this.activeChild = undefined;
    }
  }

  async steer(text: string, options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    return {
      accepted: false,
      outcome: "not-sent",
      reason: this.activeChild ? HARNESS_STEER_REASONS.STATE_UNKNOWN : HARNESS_STEER_REASONS.TURN_ENDED,
    };
  }

  async interrupt() {
    if (this.activeChild) await stopOwned(this.activeChild).catch(() => {});
  }

  async history(options: HarnessHistoryOptions = {}) {
    return pageHistory(this.transcript, options);
  }

  onEvent(listener: (event: HarnessTurnEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.interrupt();
    this.emit({ type: "session-closed" });
    this.listeners.clear();
  }

  private emit(event: HarnessTurnEvent) {
    for (const l of this.listeners) {
      try { l(event); } catch {}
    }
  }
}
