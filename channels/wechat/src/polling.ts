import { setTimeout as delay } from "node:timers/promises";
import { isVortexError, unavailable, type ChannelConnectionState } from "@vortex-of-ai/ai-law-contracts";
import type { WeChatLogin } from "./session-store.js";
import type { WeChatTransport, WeChatUpdates } from "./transport.js";
import { isLoopbackHttpUrl, normalizeApiBaseUrl, normalizeWeChatUserId, type QrLoginSessionState } from "./types.js";

export class WeChatQrLogin {
  private controller?: AbortController;
  snapshot: QrLoginSessionState | null = null;
  lastError?: string;

  constructor(private readonly transport: WeChatTransport, private readonly changed: () => void,
    private readonly confirm: (login: WeChatLogin, signal: AbortSignal) => Promise<void>) {}

  async start(readBaseUrl: () => Promise<string>): Promise<void> {
    this.cancel();
    const { signal } = this.controller = new AbortController();
    try {
      const baseUrl = await readBaseUrl();
      signal.throwIfAborted();
      const { qrcode, qrContent, qrMatrix } = await this.transport.getBotQrCode(baseUrl, signal)
        .catch(() => { throw unavailable("无法获取微信登录二维码，请重试。"); });
      if (signal.aborted) return;
      this.snapshot = { status: "wait", qrContent, qrMatrix, updatedAt: new Date().toISOString() };
      this.changed();
      void this.watch(baseUrl, qrcode, signal);
    } catch (error) {
      if (signal.aborted) return;
      this.cancel();
      this.changed();
      throw error;
    }
  }

  cancel(): void {
    this.controller?.abort();
    this.controller = undefined;
    this.snapshot = null;
    this.lastError = undefined;
  }

  private async watch(baseUrl: string, qrcode: string, signal: AbortSignal): Promise<void> {
    const allowLoopback = isLoopbackHttpUrl(baseUrl);
    let activeBaseUrl = baseUrl;
    let failures = 0;
    try {
      while (!signal.aborted && this.snapshot) {
        const result = await this.transport.getQrCodeStatus(activeBaseUrl, qrcode, signal).catch(() => undefined);
        if (signal.aborted || !this.snapshot) return;
        if (!result) {
          failures += 1;
          if (failures === 5) return this.expire("微信扫码登录未完成，请重新扫码。");
          await delay(1000, undefined, { signal });
          continue;
        }
        failures = 0;
        if (result.status === "confirmed") {
          const nextUrl = result.baseUrl === undefined ? activeBaseUrl : normalizeApiBaseUrl(result.baseUrl, allowLoopback);
          if (!nextUrl) return this.expire("微信返回的接口基址无效，拒绝保存登录凭据。");
          if (!result.botToken) return this.expire("微信未返回登录凭据，请重新扫码。");
          const ownerUserId = normalizeWeChatUserId(result.ownerUserId ?? "") ?? undefined;
          await this.confirm({ botId: result.botId, botToken: result.botToken, ownerUserId, baseUrl: nextUrl }, signal);
          if (!signal.aborted) { this.cancel(); this.changed(); }
          return;
        }
        if (result.status === "scaned_but_redirect") {
          const host = result.redirectHost;
          let candidate = host || result.baseUrl;
          if (host && !host.includes("://")) {
            const localUrl = "http://" + host;
            candidate = allowLoopback && isLoopbackHttpUrl(localUrl) ? localUrl : "https://" + host;
          }
          const nextUrl = candidate && normalizeApiBaseUrl(candidate, allowLoopback);
          if (!nextUrl) return this.expire("微信返回的接口基址无效，拒绝切换接入点。");
          activeBaseUrl = nextUrl;
          if (this.snapshot.status !== "scaned") this.setStatus("scaned");
        } else if (result.status !== "wait" && result.status !== this.snapshot.status) {
          this.setStatus(result.status);
        }
        if (result.status === "expired") return;
        await delay(500, undefined, { signal });
      }
    } catch {
      if (!signal.aborted) this.expire("微信扫码登录未完成，请重新扫码。");
    }
  }

  private expire(error: string): void {
    this.lastError = error;
    this.setStatus("expired");
  }

  private setStatus(status: QrLoginSessionState["status"]): void {
    if (this.snapshot) this.snapshot = { ...this.snapshot, status, updatedAt: new Date().toISOString() };
    this.changed();
  }
}

export class WeChatPolling {
  private controller = new AbortController();
  private active = false;
  sessionExpired = false;
  state: ChannelConnectionState = "stopped";
  lastError?: string;

  constructor(private readonly transport: WeChatTransport, private readonly events: {
    changed(): void;
    cursor(): string;
    receive(update: WeChatUpdates, signal: AbortSignal): Promise<void>;
  }) {}

  get signal(): AbortSignal { return this.controller.signal; }

  stop(): void {
    this.controller.abort();
    this.controller = new AbortController();
    this.active = false;
    if (!this.sessionExpired) this.setState("stopped");
  }

  reset(): void {
    this.sessionExpired = false;
    this.stop();
  }

  expire(): void {
    this.sessionExpired = true;
    this.stop();
    this.setState("error", "微信登录会话已失效（-14），请重新扫码。");
  }

  start(baseUrl: string, botToken: string): void {
    if (this.active || this.sessionExpired) return;
    this.active = true;
    this.setState("connecting");
    void this.poll(baseUrl, botToken, this.signal).catch(() => undefined);
  }

  private async poll(baseUrl: string, botToken: string, signal: AbortSignal): Promise<void> {
    let retryMs = 1_000;
    while (!signal.aborted) {
      try {
        const update = await this.transport.getUpdates(baseUrl, botToken, this.events.cursor(), signal);
        if (signal.aborted) return;
        if (update.sessionExpired) {
          this.expire();
          return;
        }
        if (update.longPollTimeout) {
          retryMs = 1_000;
          this.setState(this.state === "reconnecting" ? "connecting" : this.state);
          continue;
        }
        await this.events.receive(update, signal);
        if (signal.aborted) return;
        this.setState("connected");
        retryMs = 1_000;
        if (!update.messages?.length) await delay(250, undefined, { signal });
      } catch (error) {
        if (signal.aborted) return;
        this.setState("reconnecting", isVortexError(error) ? error.message : "微信轮询暂时不可用，正在重试。");
        await delay(retryMs, undefined, { signal });
        retryMs = Math.min(retryMs * 2, 30_000);
      }
    }
  }

  private setState(state: ChannelConnectionState, lastError?: string): void {
    if (this.state === state && this.lastError === lastError) return;
    this.state = state;
    this.lastError = lastError;
    this.events.changed();
  }
}
