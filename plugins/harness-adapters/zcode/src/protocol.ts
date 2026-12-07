import { createInterface, type Interface } from "node:readline";
import type { ChildProcess } from "node:child_process";
import { timeoutError, unavailable, type HarnessLaunchPlan } from "@vortex-of-ai/ai-law-contracts";
import { spawnOwned, stopOwned } from "@vortex-of-ai/ai-tide-core";
import { asRecord, asString } from "./shared.js";

export type ZcodeNotificationHandler = (method: string, params: Record<string, unknown>) => void;

export class ZcodeProtocolClient {
  private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly notifyListeners = new Set<ZcodeNotificationHandler>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private readonly rl: Interface;
  private seq = 0;
  private closed = false;
  private stopped?: Promise<void>;

  constructor(private readonly child: ChildProcess, private readonly defaultTimeoutMs: number) {
    if (!child.stdout || !child.stdin) {
      throw unavailable("ZCode app-server did not open its stdio pipes.");
    }
    child.stderr?.resume();
    this.rl = createInterface({ input: child.stdout });
    this.rl.on("line", (line) => this.handleLine(line));
    child.once("error", (err) => this.handleClose(err));
    child.once("exit", (code, signal) => {
      this.handleClose(code === 0 ? undefined : unavailable(`ZCode app-server exited (code=${code}, signal=${signal}).`));
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onNotification(handler: ZcodeNotificationHandler): () => void {
    this.notifyListeners.add(handler);
    return () => { this.notifyListeners.delete(handler); };
  }

  onClose(handler: (error?: Error) => void): () => void {
    this.closeListeners.add(handler);
    return () => { this.closeListeners.delete(handler); };
  }

  call<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs = this.defaultTimeoutMs): Promise<T> {
    if (this.closed || !this.child.stdin?.writable) {
      return Promise.reject(unavailable("ZCode app-server connection is closed."));
    }
    const id = String(++this.seq);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(timeoutError(`ZCode Protocol method timed out: ${method}`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      const payload = JSON.stringify({ id, method, ...(params !== undefined ? { params } : {}) }) + "\n";
      this.child.stdin!.write(payload, (err) => {
        if (!err) return;
        const entry = this.pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
          entry.reject(unavailable(`Failed to write to ZCode app-server: ${err.message}`));
        }
      });
    });
  }

  async stop(): Promise<void> {
    this.handleClose();
    return this.stopped ??= stopOwned(this.child).catch(() => undefined).then(() => undefined);
  }

  private handleLine(line: string) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    const msg = asRecord(parsed);
    if (!msg) return;

    const id = typeof msg.id === "string" || typeof msg.id === "number" ? String(msg.id) : undefined;
    const method = asString(msg.method);

    // Reverse server -> client request
    if (id !== undefined && method) {
      const result = method === "session/requestRuntimePreferences"
        ? { nativeSearchEnhancementsEnabled: false }
        : {};
      if (this.child.stdin?.writable) {
        this.child.stdin.write(JSON.stringify({ id, result }) + "\n");
      }
      return;
    }

    // Response to client -> server request
    if (id !== undefined && this.pending.has(id)) {
      const entry = this.pending.get(id)!;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      const err = asRecord(msg.error);
      if (err) {
        entry.reject(unavailable(asString(err.message) ?? "ZCode Protocol error"));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Server notification
    if (method) {
      const params = asRecord(msg.params) ?? {};
      for (const listener of this.notifyListeners) {
        try { listener(method, params); } catch {}
      }
    }
  }

  private handleClose(error?: Error) {
    if (this.closed) return;
    this.closed = true;
    this.rl.close();
    const closeErr = error ?? unavailable("ZCode app-server connection closed.");
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(closeErr);
    }
    this.pending.clear();
    for (const listener of this.closeListeners) {
      try { listener(error); } catch {}
    }
    this.closeListeners.clear();
    this.notifyListeners.clear();
  }
}

export async function connectZcodeAppServer(plan: HarnessLaunchPlan, timeoutMs: number): Promise<ZcodeProtocolClient> {
  const child = await spawnOwned(plan.command, plan.args, {
    cwd: plan.cwd,
    env: plan.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const client = new ZcodeProtocolClient(child, timeoutMs);
  try {
    await client.call("runtime/capabilities", {}, timeoutMs);
  } catch (error) {
    if (!String(error).includes("Method not found")) {
      await client.stop();
      throw error;
    }
  }
  return client;
}
