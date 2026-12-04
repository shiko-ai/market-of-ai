import { failedPrecondition, isVortexError, unavailable } from "@vortex-of-ai/ai-law-contracts";
import { AUTH_RELINK_NOTICE, type WhatsAppAuthStore } from "./auth-store.js";
import { abortable, type DisconnectDetail, type DisconnectReason, type WhatsAppMessage, type WhatsAppSession, type WhatsAppTransport } from "./transport.js";
import { normalizeWhatsAppJid, type ChannelConnectionState, type LinkChallengeState } from "./types.js";

type LinkRequest = { kind: "qr" } | { kind: "code"; phoneNumber: string };

interface ConnectionHooks {
  enabled(): boolean;
  changed(): void;
  linked(jid: string, signal: AbortSignal): Promise<void>;
  message(message: WhatsAppMessage, signal: AbortSignal): Promise<void>;
}

interface Attempt {
  controller: AbortController;
  session: Promise<WhatsAppSession>;
  ready: Promise<void>;
  firstQr: Promise<void>;
  resolveQr: () => void;
  linking?: boolean;
  temporary?: boolean;
}

const INITIAL_RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;
const QR_TIMEOUT_MS = 30_000;

export class WhatsAppConnection {
  accountJid?: string;
  state: ChannelConnectionState = "stopped";
  lastError?: string;
  linkChallenge: LinkChallengeState | null = null;
  private attempt?: Attempt;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryMs = INITIAL_RETRY_MS;
  private deliveries = new AbortController();
  private disposed = false;

  constructor(
    private readonly transport: WhatsAppTransport,
    private readonly auth: WhatsAppAuthStore,
    private readonly hooks: ConnectionHooks,
    private readonly qrTimeoutMs = QR_TIMEOUT_MS,
  ) {}

  get signal(): AbortSignal {
    return this.deliveries.signal;
  }

  resume(): void {
    if (this.hooks.enabled() && this.accountJid && !this.attempt && !this.retryTimer && !this.disposed) {
      this.open();
    }
  }

  async link(request: LinkRequest): Promise<void> {
    const attempt = this.open({ request, linking: true });
    const signal = attempt.controller.signal;
    try {
      const session = await abortable(attempt.session, signal);
      if (request.kind === "qr") {
        const timeout = AbortSignal.timeout(this.qrTimeoutMs);
        try {
          await abortable(attempt.firstQr, AbortSignal.any([signal, timeout]));
        } catch (error) {
          if (timeout.aborted && !signal.aborted) {
            const message = "获取 WhatsApp 二维码超时，请检查网络或代理设置后重试。";
            await this.disconnected(attempt, "lost", { message });
            throw unavailable(message);
          }
          throw error;
        }
        return;
      }
      const pairingCode = await abortable(session.requestPairingCode(request.phoneNumber), signal);
      if (this.state === "connected" || this.accountJid) return;
      this.linkChallenge = { ...request, pairingCode, updatedAt: new Date().toISOString() };
      this.hooks.changed();
    } catch (error) {
      if (isVortexError(error) && signal.aborted) throw error;
      const detailMessage = error instanceof Error && error.message ? error.message : undefined;
      if (!signal.aborted) await this.disconnected(attempt, "lost", detailMessage ? { message: detailMessage } : undefined);
      if (isVortexError(error)) throw error;
      throw unavailable(this.lastError ?? detailMessage ?? "暂时无法获取 WhatsApp 设备关联信息，请重试。");
    }
  }

  async useSession<T>(
    test: boolean, signal: AbortSignal, use: (session: WhatsAppSession, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    const attempt = this.attempt ?? (test && this.accountJid && !this.hooks.enabled()
      ? this.open({ temporary: true }) : undefined);
    if (!attempt || (!test && this.state !== "connected")) throw unavailable("WhatsApp 尚未连接。");
    const active = AbortSignal.any([signal, attempt.controller.signal]);
    try {
      const session = await abortable(attempt.session, active);
      if (this.state !== "connected") {
        await abortable(attempt.ready, AbortSignal.any([active, AbortSignal.timeout(30_000)]));
      }
      active.throwIfAborted();
      return await use(session, active);
    } finally {
      if (attempt.temporary && this.attempt === attempt) {
        this.attempt = undefined;
        attempt.controller.abort();
        await this.close(attempt);
        this.resume();
      }
    }
  }

  stop(logout = false): Promise<void> {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryMs = INITIAL_RETRY_MS;
    const attempt = this.detach();
    if (logout) this.accountJid = undefined;
    this.update("stopped");
    return this.close(attempt, logout);
  }

  dispose(): Promise<void> {
    this.disposed = true;
    return this.stop();
  }

  private open({ request, linking, temporary }: {
    request?: LinkRequest; linking?: boolean; temporary?: boolean;
  } = {}): Attempt {
    if (this.disposed) throw failedPrecondition("WhatsApp 渠道已关闭。");
    const controller = new AbortController();
    const { signal } = controller;
    let ready!: () => void;
    let resolveQr!: () => void;
    const firstQr = new Promise<void>((resolve) => { resolveQr = resolve; });
    const attempt: Attempt = {
      controller, linking, temporary, firstQr, resolveQr,
      ready: new Promise<void>((resolve) => { ready = resolve; }),
      session: Promise.resolve().then(() => this.transport.connect(this.auth, {
        onQr: (qr, qrMatrix) => {
          if (signal.aborted || request?.kind !== "qr") return;
          this.linkChallenge = { kind: "qr", qr, qrMatrix, updatedAt: new Date().toISOString() };
          attempt.resolveQr();
          this.hooks.changed();
        },
        onConnected: (account) => {
          if (signal.aborted) return;
          const jid = normalizeWhatsAppJid(account);
          if (!jid) { void this.disconnected(attempt, "invalidAuth"); return; }
          this.accountJid = jid;
          this.linkChallenge = null;
          this.retryMs = INITIAL_RETRY_MS;
          attempt.resolveQr();
          if (temporary) {
            ready();
            return;
          }
          if (attempt.linking) {
            attempt.linking = false;
            void this.hooks.linked(jid, signal).then(() => {
              if (signal.aborted || this.attempt !== attempt) return;
              if (!this.hooks.enabled()) {
                void this.stop();
                return;
              }
              this.update("connected");
              ready();
            }).catch(() => {
              if (signal.aborted || this.attempt !== attempt) return;
              this.detach();
              void this.close(attempt);
              this.update("error", "WhatsApp 设备关联已完成，但保存启用状态失败。");
            });
            return;
          }
          this.update("connected");
          ready();
          if (!this.hooks.enabled()) setImmediate(() => {
            if (!signal.aborted && !this.hooks.enabled()) void this.stop();
          });
        },
        onDisconnected: (reason, detail) => { void this.disconnected(attempt, reason, detail); },
        onMessage: (message) => temporary || signal.aborted ? Promise.resolve() : this.hooks.message(message, signal),
      }, signal)),
    };
    this.attempt = attempt;
    if (!temporary) this.update("connecting");
    void attempt.session.catch((error) => this.disconnected(attempt, this.auth.relinkRequired ? "invalidAuth" : "lost",
      error instanceof Error && error.message ? { message: error.message } : undefined));
    return attempt;
  }

  private formatDisconnectError(reason: DisconnectReason, detail?: DisconnectDetail): string {
    const codeSuffix = detail?.statusCode !== undefined
      ? `（状态码 ${detail.statusCode}${detail.message ? `：${detail.message}` : ""}）` : "";
    if (reason === "restricted") return `设备协议不兼容或账号受限${codeSuffix}，请重新关联。`;
    if (reason === "loggedOut" || reason === "invalidAuth") return AUTH_RELINK_NOTICE;
    if (detail?.statusCode !== undefined) return `WhatsApp 连接被拒绝${codeSuffix}，请检查网络或代理后重试。`;
    if (detail?.message) return detail.message;
    return "WhatsApp 设备关联未完成，请重试。";
  }

  private disconnected(attempt: Attempt, reason: DisconnectReason, detail?: DisconnectDetail): Promise<void> {
    if (this.attempt !== attempt) return Promise.resolve();
    const errorMessage = this.formatDisconnectError(reason, detail);
    const shouldRetry = (this.hooks.enabled() && Boolean(this.accountJid)) || (Boolean(attempt.linking) && reason === "restart");
    const abortReason = reason === "restricted" || reason === "loggedOut" || reason === "invalidAuth" || (!attempt.temporary && !shouldRetry)
      ? unavailable(errorMessage) : undefined;
    this.detach(abortReason);
    const closing = this.close(attempt);
    if (reason === "restricted") {
      this.accountJid = undefined;
      this.update("error", errorMessage);
    } else if (reason === "loggedOut" || reason === "invalidAuth") {
      this.accountJid = undefined;
      if (reason === "loggedOut") {
        void this.auth.clear().catch(() => this.update("stopped", "无法清除本机认证状态，请重试登出。"));
      }
      this.update("stopped", AUTH_RELINK_NOTICE);
    } else if (attempt.temporary) {
      this.update("stopped", "WhatsApp 连接中断，测试消息暂未送达。");
    } else if (shouldRetry) {
      this.update("reconnecting", "WhatsApp 连接中断，正在重连。");
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        this.open({ linking: attempt.linking });
      }, this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
    } else {
      this.update("error", errorMessage);
    }
    this.hooks.changed();
    return closing;
  }

  private detach(attemptReason?: Error): Attempt | undefined {
    const attempt = this.attempt;
    this.attempt = undefined;
    this.linkChallenge = null;
    const reason = failedPrecondition("WhatsApp 连接已关闭，发送已取消。");
    this.deliveries.abort(reason);
    this.deliveries = new AbortController();
    attempt?.controller.abort(attemptReason ?? reason);
    return attempt;
  }

  private async close(attempt?: Attempt, logout = false): Promise<void> {
    const session = await attempt?.session.catch(() => undefined);
    if (!session) return;
    try {
      if (logout) await abortable(session.logout(), AbortSignal.timeout(5_000));
    } catch {
      // The companion may already be offline. Local credentials are cleared independently.
    } finally {
      await session.close().catch(() => undefined);
    }
  }

  private update(state: ChannelConnectionState, lastError?: string): void {
    if (this.state === state && this.lastError === lastError) return;
    this.state = state;
    this.lastError = lastError;
    this.hooks.changed();
  }
}
