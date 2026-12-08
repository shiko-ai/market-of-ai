import { EventEmitter, once } from "node:events";
import type { Agent } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { failedPrecondition, isVortexError, unavailable, type ChannelConnectionState } from "@vortex-of-ai/ai-law-contracts";
import { jsonObject, rateLimited, retryAfter, withDeadline, type WireObject } from "./socket-http.js";

export interface SocketSession {
  signal: AbortSignal;
  ready(): void;
  send(frame: WireObject): void;
  reconnect(waitMs?: number): void;
  fail(message: string): void;
  heartbeat(interval: number, tick: () => void, firstDelay?: number): void;
  keepAlive(interval: number): void;
}

export interface SocketTiming {
  reconnectMs?: number;
  handshakeMs?: number;
  heartbeatMs?: number;
}

interface GatewayOptions extends SocketTiming {
  endpoint(signal: AbortSignal): URL | Promise<URL>;
  agent(signal: AbortSignal): Agent | undefined;
  state(state: ChannelConnectionState, error?: string): void;
  protocol(session: SocketSession): {
    open?(): void;
    frame(frame: WireObject): void;
    close?(code: number): void;
  };
}

const stopped = () => unavailable("渠道连接已停止。");
const connecting = () => unavailable("渠道长连接暂不可用。");

export class ChannelSocket {
  private readonly lifetime = new AbortController();
  private readonly events = new EventEmitter();
  private readonly task: Promise<void>;
  private current: ChannelConnectionState = "connecting";
  private lastError?: string;
  private failures = 0;

  constructor(private readonly options: GatewayOptions) {
    options.state("connecting");
    this.task = this.run();
  }

  private state(state: ChannelConnectionState, error?: string) {
    this.current = state;
    this.lastError = error;
    this.options.state(state, error);
    this.events.emit("state");
  }

  private async run() {
    const { signal } = this.lifetime;
    const baseDelay = this.options.reconnectMs ?? 1000;
    while (!signal.aborted) {
      let retry: number | undefined;
      try {
        const url = await this.options.endpoint(signal);
        retry = await this.connect(url);
      } catch (error) {
        if (signal.aborted) break;
        if (isVortexError(error) && ["UNAUTHORIZED", "FORBIDDEN", "FAILED_PRECONDITION"].includes(error.code)) {
          this.state("error", error.message);
          return;
        }
        const wait = isVortexError(error) ? error.details?.retryAfterMs : undefined;
        if (typeof wait === "number") retry = wait;
      }
      if (signal.aborted) break;
      this.state("reconnecting", "渠道连接已断开，正在重试。");
      const backoff = Math.min(baseDelay * 2 ** this.failures++, 30_000);
      await delay(Math.min(retry ?? backoff, 2_147_483_647), undefined, { signal }).catch(() => {});
    }
  }

  private async connect(url: URL): Promise<number | undefined> {
    const attempt = new AbortController();
    const signal = AbortSignal.any([this.lifetime.signal, attempt.signal]);
    signal.throwIfAborted();
    const agent = url.protocol === "wss:" ? this.options.agent(signal) : undefined;
    const socket = new WebSocket(url, {
      agent, handshakeTimeout: this.options.handshakeMs ?? 15_000, maxPayload: 2 * 1024 * 1024,
      followRedirects: false, perMessageDeflate: false,
    });
    let retry: number | undefined, fatal: Error | undefined, handshake: NodeJS.Timeout | undefined;
    const terminate = () => socket.terminate();
    const send = (frame: WireObject) => {
      if (socket.readyState !== WebSocket.OPEN || signal.aborted) throw connecting();
      socket.send(JSON.stringify(frame), error => { if (error) terminate(); });
    };
    const heartbeat: SocketSession["heartbeat"] = (interval, tick, firstDelay = interval) => {
      let timer: NodeJS.Timeout;
      const pulse = () => {
        if (signal.aborted) return;
        try { tick(); } catch { terminate(); }
        if (!signal.aborted) timer = setTimeout(pulse, interval);
      };
      timer = setTimeout(pulse, firstDelay);
      signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    };
    const session: SocketSession = {
      signal, send, heartbeat,
      ready: () => {
        clearTimeout(handshake);
        this.failures = 0;
        this.state("connected");
      },
      fail: message => { fatal = failedPrecondition(message); terminate(); },
      reconnect: wait => { retry = wait; terminate(); },
      keepAlive: interval => {
        let awaiting = false;
        socket.on("pong", () => { awaiting = false; });
        heartbeat(interval, () => {
          if (awaiting) terminate();
          else { awaiting = true; socket.ping(); }
        });
      },
    };
    // Error and close must be observed even while the upgrade is being aborted.
    socket.on("error", () => terminate());
    const closed = new Promise<number>(resolve => socket.once("close", resolve));
    signal.addEventListener("abort", terminate, { once: true });
    try {
      const protocol = this.options.protocol(session);
      socket.on("unexpected-response", (_request, response) => {
        const status = response.statusCode;
        if (status === 429) fatal = rateLimited(retryAfter(response.headers["retry-after"]));
        if (status === 401 || status === 403) fatal = failedPrecondition("渠道长连接鉴权失败。");
        response.destroy();
        terminate();
      });
      socket.once("open", () => {
        try { protocol.open?.(); } catch { terminate(); }
      });
      socket.on("message", (data, binary) => {
        if (binary || signal.aborted) return;
        try { protocol.frame(jsonObject(data.toString())); } catch { terminate(); }
      });
      handshake = setTimeout(terminate, this.options.handshakeMs ?? 15_000);
      const code = await closed;
      if (!signal.aborted && !fatal) protocol.close?.(code);
      if (fatal) throw fatal;
      return retry;
    } finally {
      clearTimeout(handshake);
      attempt.abort(stopped());
      await closed;
      agent?.destroy();
    }
  }

  async ready(signal: AbortSignal) {
    const lifetime = AbortSignal.any([signal, this.lifetime.signal]);
    await withDeadline(lifetime, async deadline => {
      while (this.current !== "connected") {
        if (this.current === "error") throw failedPrecondition(this.lastError ?? "渠道鉴权失败。");
        await once(this.events, "state", { signal: deadline });
      }
      deadline.throwIfAborted();
    });
  }

  async stop() {
    this.lifetime.abort(stopped());
    await this.task;
    this.state("stopped");
  }
}
