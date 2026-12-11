import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  HARNESS_STEER_REASONS,
  failedPrecondition,
  unavailable,
  type HarnessHistoryOptions,
  type HarnessHistoryResult,
  type HarnessLaunchPlan,
  type HarnessMessage,
  type HarnessSendOptions,
  type HarnessSession,
  type HarnessSessionStatus,
  type HarnessSteerOptions,
  type HarnessSteerResult,
  type HarnessTurnEvent,
  type HarnessTurnResult,
} from "@vortex-of-ai/ai-law-contracts";
import { pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import { isPathWithin } from "@vortex-of-ai/ai-tide-core";

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

interface PendingCommand {
  resolve: (data: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveTurn {
  messageId: string;
  textParts: string[];
  finalText?: string;
  error?: string;
  resolve: (result: HarnessTurnResult) => void;
}

/**
 * Bidirectional JSONL RPC session for `pi --mode rpc`.
 * Per Pi's `docs/rpc.md`, frames are split strictly on LF (`\n`), never via Node's `readline`
 * which splits on U+2028/U+2029 inside JSON string payloads.
 */
export class PiRpcSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId: string;
  nativeSessionId: string | null = null;

  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, PendingCommand>();
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly nativeListeners = new Set<(nativeSessionId: string) => void>();
  private readonly messages: HarnessMessage[] = [];
  private activeTurn?: ActiveTurn;
  private closed = false;
  private stdoutBuf = "";
  private stderrTail = "";
  private cleanupPromise?: Promise<void>;
  private readonly sessionsDir: string;

  constructor(
    targetId: string,
    plan: HarnessLaunchPlan,
    private readonly cleanup: () => Promise<void>,
  ) {
    this.targetId = targetId;
    this.sessionsDir = join(plan.env.PI_CODING_AGENT_DIR, "sessions");
    this.child = spawn(plan.command, plan.args, {
      cwd: plan.cwd,
      env: plan.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-8192);
    });
    this.child.on("close", (code, signal) => {
      const reason = this.closed ? undefined : this.stderrTail.trim() || `Pi RPC exited (${code ?? signal ?? "unknown"}).`;
      this.closed = true;
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(unavailable(reason ?? "Pi RPC process closed."));
        this.pending.delete(id);
      }
      if (this.activeTurn) {
        const turn = this.activeTurn;
        this.activeTurn = undefined;
        const err = reason ?? "Pi RPC process closed during turn.";
        this.emit({ type: "turn-failed", messageId: turn.messageId, error: err });
        turn.resolve({
          messageId: turn.messageId,
          nativeSessionId: this.nativeSessionId ?? this.id,
          accepted: true,
          complete: false,
          error: err,
        });
      }
      this.emit({ type: "session-closed", ...(reason ? { reason } : {}) });
      this.listeners.clear();
      this.nativeListeners.clear();
      void this.runCleanup();
    });
  }

  async initialize(timeoutMs = 15_000): Promise<void> {
    const res = await this.command({ type: "get_state" }, timeoutMs);
    const data = asRecord(res.data);
    const sid = typeof data?.sessionId === "string" && data.sessionId.trim() ? data.sessionId.trim() : undefined;
    if (sid) {
      this.nativeSessionId = sid;
      for (const listener of this.nativeListeners) listener(sid);
    }
  }

  async command(payload: Record<string, unknown>, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    if (this.closed) throw unavailable("Pi RPC session is closed.");
    const id = `shiko-${randomUUID()}`;
    return new Promise<Record<string, unknown>>((resolveCmd, rejectCmd) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCmd(unavailable(`Pi RPC command "${String(payload.type)}" timed out.`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve: resolveCmd, reject: rejectCmd, timer });
      const line = JSON.stringify({ id, ...payload }) + "\n";
      this.child.stdin.write(line, "utf8", (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          rejectCmd(unavailable(`Failed to write Pi RPC command: ${err.message}`));
        }
      });
    });
  }

  async fileSize(): Promise<number | null> {
    if (this.closed) return null;
    try {
      const data = asRecord((await this.command({ type: "get_state" })).data);
      const file = typeof data?.sessionFile === "string" ? resolve(data.sessionFile) : undefined;
      const root = await realpath(this.sessionsDir);
      if (file && isPathWithin(root, await realpath(file))) {
        const info = await lstat(file);
        if (!this.closed && info.isFile()) return info.size;
      }
    } catch { /* Session file may not be written yet. */ }
    return null;
  }

  async status(): Promise<HarnessSessionStatus> {
    return {
      state: this.closed ? "exited" : this.activeTurn ? "running" : "idle",
      nativeSessionId: this.nativeSessionId,
    };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    const trimmed = text.trim();
    if (!trimmed) throw failedPrecondition("Message text must not be empty.");
    if (this.closed) throw unavailable("Pi RPC session is closed.");
    if (this.activeTurn) throw failedPrecondition("Pi RPC session already has an active turn.");

    const messageId = options.messageId ?? randomUUID();
    this.emit({ type: "turn-started", messageId });
    this.messages.push({
      id: `${messageId}:user`,
      role: "user",
      createdAt: new Date().toISOString(),
      parts: [{ type: "text", text: trimmed }],
    });

    return new Promise<HarnessTurnResult>((resolveTurn) => {
      const turn: ActiveTurn = { messageId, textParts: [], resolve: resolveTurn };
      this.activeTurn = turn;
      const onAbort = () => {
        void this.interrupt().catch(() => undefined);
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      this.command({ type: "prompt", message: trimmed }, 30_000).then(
        (res) => {
          const data = asRecord(res.data);
          if (res.success === false) {
            options.signal?.removeEventListener("abort", onAbort);
            const err = typeof res.error === "string" ? res.error : "Pi rejected prompt.";
            this.finishTurn(turn, err);
            return;
          }
          if (data?.disposition === "handled") {
            options.signal?.removeEventListener("abort", onAbort);
            this.finishTurn(turn);
          }
        },
        (error: unknown) => {
          options.signal?.removeEventListener("abort", onAbort);
          this.finishTurn(turn, error instanceof Error ? error.message : String(error));
        },
      );
    });
  }

  async steer(text: string, _options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    const trimmed = text.trim();
    if (!trimmed) throw failedPrecondition("Steer text must not be empty.");
    if (this.closed || !this.activeTurn) {
      return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.TURN_ENDED };
    }
    try {
      const res = await this.command({ type: "steer", message: trimmed }, 10_000);
      if (res.success === true) {
        return { accepted: true, mode: "native" };
      }
      return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.UNVERIFIED };
    } catch {
      return { accepted: false, outcome: "unverified", reason: HARNESS_STEER_REASONS.UNVERIFIED };
    }
  }

  async interrupt(): Promise<void> {
    if (this.closed) return;
    await this.command({ type: "abort" }, 10_000).catch(() => {
      this.child.kill("SIGTERM");
    });
  }

  async history(options: HarnessHistoryOptions = {}): Promise<HarnessHistoryResult> {
    return pageHistory(this.messages, options);
  }

  onEvent(listener: (event: HarnessTurnEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onNativeSession(listener: (nativeSessionId: string) => void): () => void {
    this.nativeListeners.add(listener);
    if (this.nativeSessionId) listener(this.nativeSessionId);
    return () => this.nativeListeners.delete(listener);
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.child.stdin.end();
      await new Promise<void>((resolveClose) => {
        const timer = setTimeout(() => {
          this.child.kill("SIGTERM");
          resolveClose();
        }, 1_500);
        timer.unref();
        this.child.once("close", () => {
          clearTimeout(timer);
          resolveClose();
        });
      });
    }
    await this.runCleanup();
  }

  private runCleanup(): Promise<void> {
    this.cleanupPromise ??= this.cleanup().catch(() => undefined);
    return this.cleanupPromise;
  }

  private onStdout(chunk: Buffer): void {
    this.stdoutBuf += chunk.toString("utf8");
    let lf = this.stdoutBuf.indexOf("\n");
    while (lf >= 0) {
      const line = this.stdoutBuf.slice(0, lf).replace(/\r$/, "");
      this.stdoutBuf = this.stdoutBuf.slice(lf + 1);
      if (line.trim()) this.handleRecord(line);
      lf = this.stdoutBuf.indexOf("\n");
    }
  }

  private handleRecord(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const rec = asRecord(parsed);
    if (!rec) return;

    if (rec.type === "response" && typeof rec.id === "string") {
      const pending = this.pending.get(rec.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(rec.id);
        pending.resolve(rec);
      }
      return;
    }

    const turn = this.activeTurn;
    if (!turn) return;

    if (rec.type === "message_update") {
      const ev = asRecord(rec.assistantMessageEvent);
      if (!ev) return;
      if (ev.type === "text_delta" && typeof ev.delta === "string" && ev.delta) {
        turn.textParts.push(ev.delta);
        this.emit({ type: "text-delta", messageId: turn.messageId, delta: ev.delta });
      } else if (ev.type === "thinking_delta" && typeof ev.delta === "string" && ev.delta) {
        this.emit({ type: "reasoning-delta", messageId: turn.messageId, delta: ev.delta });
      } else if (ev.type === "error") {
        turn.error = typeof ev.error === "string" ? ev.error : "Pi provider stream error.";
      }
    } else if (rec.type === "tool_execution_start" && typeof rec.toolName === "string") {
      this.emit({
        type: "tool-update",
        messageId: turn.messageId,
        callId: typeof rec.toolCallId === "string" ? rec.toolCallId : undefined,
        name: rec.toolName,
        status: "running",
        input: rec.args !== undefined ? JSON.stringify(rec.args) : undefined,
      });
    } else if (rec.type === "tool_execution_end" && typeof rec.toolName === "string") {
      this.emit({
        type: "tool-update",
        messageId: turn.messageId,
        callId: typeof rec.toolCallId === "string" ? rec.toolCallId : undefined,
        name: rec.toolName,
        status: rec.isError === true ? "error" : "completed",
        output: rec.result !== undefined ? JSON.stringify(rec.result) : undefined,
      });
    } else if (rec.type === "message_end") {
      const msg = asRecord(rec.message);
      if (msg?.role === "assistant") {
        if (typeof msg.errorMessage === "string" && msg.errorMessage.trim()) {
          turn.error = msg.errorMessage.trim();
        }
        const content = Array.isArray(msg.content) ? msg.content : [];
        const extracted = content
          .map((block) => {
            const b = asRecord(block);
            return b?.type === "text" && typeof b.text === "string" ? b.text : "";
          })
          .join("");
        if (extracted) turn.finalText = extracted;
      }
    } else if (rec.type === "agent_settled") {
      const err = turn.error ?? (rec.aborted === true ? "Pi turn aborted." : undefined);
      this.finishTurn(turn, err);
    } else if (rec.type === "agent_end" && rec.willRetry === false) {
      // Wait briefly for agent_settled, or settle if a minimal server only emits agent_end.
      setTimeout(() => {
        if (this.activeTurn === turn) {
          this.finishTurn(turn, turn.error);
        }
      }, 25).unref();
    }
  }

  private finishTurn(turn: ActiveTurn, error?: string): void {
    if (this.activeTurn !== turn) return;
    this.activeTurn = undefined;
    const text = turn.textParts.length ? turn.textParts.join("") : (turn.finalText ?? "");
    if (error) {
      this.emit({ type: "turn-failed", messageId: turn.messageId, error });
      turn.resolve({
        messageId: turn.messageId,
        nativeSessionId: this.nativeSessionId ?? this.id,
        accepted: true,
        complete: false,
        error,
      });
      return;
    }
    if (!turn.textParts.length && text) {
      this.emit({ type: "text-delta", messageId: turn.messageId, delta: text });
    }
    const assistantMessage: HarnessMessage = {
      id: `${turn.messageId}:assistant`,
      role: "assistant",
      createdAt: new Date().toISOString(),
      parts: [{ type: "text", text }],
    };
    this.messages.push(assistantMessage);
    const result: HarnessTurnResult = {
      messageId: turn.messageId,
      nativeSessionId: this.nativeSessionId ?? this.id,
      accepted: true,
      complete: true,
      text,
      messages: [assistantMessage],
    };
    this.emit({ type: "turn-completed", result });
    turn.resolve(result);
  }

  private emit(event: HarnessTurnEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures.
      }
    }
  }
}
