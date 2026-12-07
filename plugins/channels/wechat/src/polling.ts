import { setTimeout as delay } from "node:timers/promises";
import { failedPrecondition, isVortexError, unavailable, type ChannelConnectionState } from "@vortex-of-ai/ai-law-contracts";
import { WECHAT_SESSION_EXPIRED_NOTICE } from "./contract.js";
import type { WeChatLogin } from "./session-store.js";
import type { WeChatTransport, WeChatUpdates } from "./transport.js";
import { isLoopbackHttpUrl, normalizeApiBaseUrl, normalizeWeChatUserId, type QrLoginSessionState } from "./types.js";

const fetchFailed = "暂时无法获取微信二维码，可能是网络不通或 API 地址有误。请检查网络和「参数配置」里的 API 地址后重试。";
const invalidEndpoint = "微信返回的连接地址无效，为保护账号未保存本次登录。请检查 API 地址设置后重新扫码。";
type QrFailure = { reason: "network_error" | "expired" | "fetch_failed" | "confirmation_failed"; message: string };
type QrAttempt = { qrcode: string; baseUrl: string; allowLoopback: boolean };

export class WeChatQrLogin {
  private controller?: AbortController;
  private attempt?: QrAttempt;
  snapshot: QrLoginSessionState | null = null;
  failure?: QrFailure;

  constructor(private readonly transport: WeChatTransport, private readonly changed: () => void,
    private readonly confirm: (login: WeChatLogin, signal: AbortSignal) => Promise<void>) {}

  async start(readBaseUrl: () => Promise<string>): Promise<void> {
    this.cancel();
    const { signal } = this.controller = new AbortController();
    let baseUrl: string;
    try {
      baseUrl = await readBaseUrl();
    } catch (error) {
      if (signal.aborted) return;
      this.cancel();
      this.changed();
      throw error;
    }
    if (signal.aborted) return;
    const qr = await this.transport.getBotQrCode(baseUrl, signal).catch(() => undefined);
    if (signal.aborted) return;
    if (!qr) {
      this.fail("fetch_failed", fetchFailed);
      throw unavailable(fetchFailed);
    }
    const { qrcode, qrContent, qrMatrix } = qr;
    const attempt = this.attempt = { qrcode, baseUrl, allowLoopback: isLoopbackHttpUrl(baseUrl) };
    this.snapshot = { status: "wait", qrContent, qrMatrix, updatedAt: new Date().toISOString() };
    this.changed();
    void this.watch(attempt, signal);
  }

  recheck(): void {
    const signal = this.controller?.signal, attempt = this.attempt;
    if (this.failure?.reason !== "network_error" || !attempt || !signal || signal.aborted)
      throw failedPrecondition("当前没有可重新检查的二维码，请获取新二维码。");
    this.failure = undefined;
    this.changed();
    void this.watch(attempt, signal);
  }

  cancel(): void {
    this.controller?.abort();
    this.controller = undefined;
    this.attempt = undefined;
    this.snapshot = null;
    this.failure = undefined;
  }

  private async watch(attempt: QrAttempt, signal: AbortSignal): Promise<void> {
    let failures = 0;
    try {
      while (!signal.aborted && this.snapshot) {
        const result = await this.transport.getQrCodeStatus(attempt.baseUrl, attempt.qrcode, signal).catch(() => undefined);
        if (signal.aborted || !this.snapshot) return;
        if (!result) {
          failures += 1;
          if (failures === 5) {
            this.failure = { reason: "network_error", message: "暂时连不上微信，无法确认扫码结果。请检查网络或代理，恢复后点「重新检查」。" };
            this.changed();
            return;
          }
          await delay(1000, undefined, { signal });
          continue;
        }
        failures = 0;
        if (result.status === "confirmed") {
          const nextUrl = result.baseUrl === undefined ? attempt.baseUrl : normalizeApiBaseUrl(result.baseUrl, attempt.allowLoopback);
          if (!nextUrl) return this.fail("confirmation_failed", invalidEndpoint);
          if (!result.botToken) return this.fail("confirmation_failed", "微信未返回完整的登录信息，请重新扫码。");
          const ownerUserId = normalizeWeChatUserId(result.ownerUserId ?? "") ?? undefined;
          await this.confirm({ botId: result.botId, botToken: result.botToken, ownerUserId, baseUrl: nextUrl }, signal);
          if (!signal.aborted) { this.cancel(); this.changed(); }
          return;
        }
        if (result.status === "expired") return this.fail("expired", "二维码已失效。点击「获取新二维码」，用微信重新扫码确认。");
        if (result.status === "scaned_but_redirect") {
          const host = result.redirectHost;
          let candidate = host || result.baseUrl;
          if (host && !host.includes("://")) {
            const localUrl = "http://" + host;
            candidate = attempt.allowLoopback && isLoopbackHttpUrl(localUrl) ? localUrl : "https://" + host;
          }
          const nextUrl = candidate && normalizeApiBaseUrl(candidate, attempt.allowLoopback);
          if (!nextUrl) return this.fail("confirmation_failed", invalidEndpoint);
          attempt.baseUrl = nextUrl;
          if (this.snapshot.status !== "scaned") this.setStatus("scaned");
        } else if (result.status !== "wait" && result.status !== this.snapshot.status) {
          this.setStatus(result.status);
        }
        await delay(500, undefined, { signal });
      }
    } catch {
      if (!signal.aborted) this.fail("confirmation_failed", "微信已确认扫码，但 Shiko 保存登录信息失败。请重试一次，如仍失败请重启 Shiko。");
    }
  }

  private fail(reason: QrFailure["reason"], message: string): void {
    this.cancel();
    this.failure = { reason, message };
    this.changed();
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
    this.setState("error", WECHAT_SESSION_EXPIRED_NOTICE);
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
