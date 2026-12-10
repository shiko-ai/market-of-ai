import { ChannelBindingRegistry, collectInboundMedia, PERMANENT_BRIDGE_ERRORS, type ChannelAccount, type ProviderConfiguration } from "@shiko-ai/channel-shared";
import { randomInt, randomUUID } from "node:crypto";
import {
  CHANNEL_BRIDGE_CAPABILITY, CHANNEL_STATE_CHANGED_EVENT,
  failedPrecondition, isVortexError, unavailable, VortexError, type ChannelAttachment,
  type ChannelDeliverInput, type ChannelDeliverResponse, type PluginContext,
} from "@vortex-of-ai/ai-law-contracts";
import { SerialQueue } from "@vortex-of-ai/ai-tide-core";
import type { PluginEventBus } from "@vortex-of-ai/ai-tide-core/plugin";
import { DEFAULT_ILINK_BASE_URL, MAIN_APP_PLUGIN_ID, PLUGIN_ID } from "./contract.js";
import { WeChatPolling, WeChatQrLogin } from "./polling.js";
import { RESCAN_NOTICE, WeChatSessionStore, type WeChatLogin } from "./session-store.js";
import { redactSecrets, splitText, type WeChatMessage, type WeChatTransport, type WeChatUpdates } from "./transport.js";
import {
  isLoopbackHttpUrl, normalizeWeChatUserId,
  type ConfigSaveInput,
  type PairingSessionState, type WeChatConfig,
} from "./types.js";

const NODE_ID = "local";
const PAIRING_TTL = 10 * 60_000;

export class WeChatService {
  readonly bindings: ChannelBindingRegistry<WeChatConfig>;
  private readonly changes = new SerialQueue();
  private readonly outbound = new SerialQueue();
  private readonly noticedMessages = new Set<string>();
  private readonly sessions: WeChatSessionStore;
  private readonly polling: WeChatPolling;
  private readonly qr: WeChatQrLogin;
  private get config() { return this.account.config; }
  private initialized = false;
  private disposed = false;
  private pendingStops = 0;
  private pairing: (PairingSessionState & { failures: Set<string> }) | null = null;

  constructor(private readonly context: PluginContext, private readonly events: PluginEventBus,
    private readonly account: ChannelAccount<WeChatConfig>,
    private readonly transport: WeChatTransport) {
    this.bindings = new ChannelBindingRegistry(account, events, {
      run: work => this.withState(work), changed: () => this.changed(true),
      duplicate: "该微信私聊已有绑定。", missing: "正在编辑的微信绑定已不存在。",
    });
    this.sessions = new WeChatSessionStore(account);
    this.polling = new WeChatPolling(transport, {
      changed: () => this.changed(),
      cursor: () => this.sessions.getUpdatesBuf,
      receive: (update, signal) => this.receiveUpdates(update, signal),
    });
    this.qr = new WeChatQrLogin(transport, () => this.changed(), (login, signal) => this.confirmLogin(login, signal));
  }

  start(): void {
    void this.withState(() => undefined).catch(() => undefined);
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.polling.stop();
    this.qr.cancel();
    return this.changes.run(async () => undefined);
  }

  status() {
    return { state: this.state(), accountLabel: this.accountLabel(), lastError: this.lastError() };
  }

  configuration(): Promise<ProviderConfiguration> {
    return this.withState(() => {
      const { enabled, selfChatEnabled, bindings, allowedSenders } = this.config;
      const qr = this.qr.snapshot;
      const failure = this.qr.failure;
      const status = failure?.message ?? (qr ? {
        wait: "等待扫码", scaned: "已扫码，等待确认", need_verifycode: "请在微信中完成验证",
      }[qr.status] : this.polling.sessionExpired ? this.polling.lastError : undefined);
      const authFlow = {
        mode: "qr" as const, qr: qr?.qrMatrix, status,
        reason: failure?.reason ?? (!qr && this.polling.sessionExpired ? "session_expired" : undefined),
      };
      return {
        pluginId: PLUGIN_ID, displayName: "微信（WeChat）", enabled, accountLabel: this.accountLabel(),
        state: this.state(), lastError: this.lastError(), nodeId: NODE_ID, bindings,
        fields: [
          { key: "apiBaseUrl", label: "API 地址", kind: "text", value: this.configuredBaseUrl() },
          { key: "selfChatEnabled", label: "允许与自己聊天", kind: "boolean", value: selfChatEnabled },
        ],
        authFlow,
        actions: qr ? failure?.reason === "network_error" ? ["startQr", "cancelQr"] : ["cancelQr"] : !this.sessions.current ? ["startQr"]
          : this.polling.sessionExpired ? ["startQr", "logout"] : ["logout"],
        pairing: {
          ...this.activePairing(), allowlist: allowedSenders.map(({ userId, displayName, pairedAt }) =>
            ({ senderId: userId, label: displayName, addedAt: pairedAt })),
        },
      };
    });
  }

  saveConfiguration({ enabled, fields }: ConfigSaveInput): Promise<void> {
    const { apiBaseUrl, ...patch } = fields ?? {};
    const nextBaseUrl = apiBaseUrl === DEFAULT_ILINK_BASE_URL ? undefined : apiBaseUrl || undefined;
    const work = () => this.withState(async () => {
      const baseChanged = apiBaseUrl !== undefined && (nextBaseUrl ?? DEFAULT_ILINK_BASE_URL) !== this.configuredBaseUrl();
      if (baseChanged) {
        this.polling.reset();
        this.qr.cancel();
        if (this.sessions.current || this.sessions.damaged) await this.sessions.clear();
      }
      const owner = this.sessions.current?.ownerUserId;
      const bindings = this.bindings.withDefault(patch.selfChatEnabled === true ? owner : undefined);
      const addBinding = bindings !== this.config.bindings;
      await this.saveConfig({
        ...patch, enabled: enabled ?? this.config.enabled, ...(apiBaseUrl !== undefined ? { apiBaseUrl: nextBaseUrl } : {}),
        bindings,
      });
      if (owner && !this.isAllowed(owner)) await this.forgetToken(owner);
      this.resume();
      this.changed(addBinding);
    });
    return enabled === false ? this.interrupt(work) : work();
  }

  startQr(recheck?: boolean): Promise<void> {
    if (recheck) return this.withState(() => this.qr.recheck());
    return this.qr.start(() => this.withState(() => {
      if (this.sessions.current && !this.polling.sessionExpired) throw failedPrecondition("请先登出当前微信账号。");
      return this.configuredBaseUrl();
    }));
  }

  cancelQr(): Promise<void> {
    this.qr.cancel();
    return this.withState(() => {
      this.changed();
      if (this.sessions.current && !this.polling.sessionExpired) {
        throw failedPrecondition("微信已完成登录。若要断开连接，请点击「退出登录」。", { userFacing: true });
      }
    });
  }

  logout(): Promise<void> {
    return this.interrupt(() => this.changes.run(async () => {
      this.polling.reset();
      this.pairing = null;
      await this.sessions.clear();
    }));
  }

  startPairing(): Promise<PairingSessionState> {
    return this.withState(() => {
      const code = String(randomInt(1_000_000)).padStart(6, "0");
      const expiresAt = new Date(Date.now() + PAIRING_TTL).toISOString();
      this.pairing = { code, expiresAt, failures: new Set() };
      this.changed();
      return { code, expiresAt };
    });
  }

  addSender(userId: string, displayName?: string): Promise<void> {
    return this.withState(async () => this.changed(await this.saveSender(userId, displayName)));
  }

  revokeSender(userId: string): Promise<void> {
    return this.withState(async () => {
      const allowedSenders = this.config.allowedSenders.filter((sender) => sender.userId !== userId);
      if (allowedSenders.length === this.config.allowedSenders.length) return;
      const bindings = this.isSelf(userId) ? this.config.bindings
        : this.bindings.without(userId);
      const bindingsChanged = bindings.length !== this.config.bindings.length;
      await this.saveConfig({ allowedSenders, bindings });
      if (!this.isAllowed(userId)) await this.forgetToken(userId);
      this.changed(bindingsChanged);
    });
  }

  deliver({ externalChatId, text, attachments }: ChannelDeliverInput, { skipRouteCheck = false } = {}): Promise<ChannelDeliverResponse> {
    const signal = this.polling.signal;
    return this.outbound.run(async () => {
      const externalMessageIds: string[] = [];
      try {
        await this.withState(() => undefined);
        const beforeSend = () => {
          signal.throwIfAborted();
          const login = this.sessions.current;
          if (!login || this.polling.sessionExpired || this.pendingStops) throw failedPrecondition("请先扫码登录微信。");
          const contextToken = this.sessions.contextToken(externalChatId);
          if (!contextToken) throw failedPrecondition("请先在微信私聊发一条消息激活回推上下文。", {
            code: "WECHAT_CONTEXT_MISSING", deliveryUncertain: false,
          });
          if (!this.isAllowed(externalChatId) || (!skipRouteCheck && (!this.config.enabled || !this.bindings.find(externalChatId)))) {
            throw failedPrecondition("发送需要已授权的微信私聊路由。");
          }
          return { login, contextToken };
        };
        const send = async (segment: string, attachment?: ChannelAttachment) => {
          const { login, contextToken } = beforeSend();
          const id = await this.transport.sendMessage(login.baseUrl ?? this.configuredBaseUrl(), login.botToken, {
            toUserId: externalChatId, text: segment, contextToken, clientId: randomUUID(), ...(attachment && { attachment, beforeSend }),
          }, signal).catch(async (error: unknown) => {
            if (!isVortexError(error)) throw unavailable("微信消息送达结果未知。", { deliveryUncertain: true });
            const code = error.details?.code;
            if (code === "WECHAT_SESSION_EXPIRED" && !signal.aborted) this.polling.expire();
            if (code === "WECHAT_CONTEXT_TOKEN_REJECTED") await this.changes.run(async () => {
              if (signal.aborted || this.sessions.contextToken(externalChatId) !== contextToken) return;
              await this.forgetToken(externalChatId);
            }).catch(() => this.context.logger.warn("微信回推上下文清理未能保存。"));
            throw new VortexError(error.code, redactSecrets(error.message, [login.botToken, contextToken]), error.details);
          });
          externalMessageIds.push(id);
        };
        for (const segment of splitText(text)) await send(segment);
        for (const attachment of attachments ?? []) await send('', attachment);
        return { delivered: true, externalMessageIds };
      } catch (error) {
        const cause = isVortexError(error) ? error : unavailable("微信发送已中断。", { deliveryUncertain: true });
        if (externalMessageIds.length) {
          throw new VortexError(cause.code, cause.message, { ...cause.details, deliveredExternalMessageIds: externalMessageIds });
        }
        throw cause;
      }
    });
  }

  private withState<T>(work: () => T | Promise<T>): Promise<T> {
    return this.changes.run(async () => {
      if (this.disposed) throw failedPrecondition("微信渠道账号已停止。");
      if (!this.initialized) {

        await this.sessions.load(isLoopbackHttpUrl(this.configuredBaseUrl()));
        this.initialized = true;
        this.resume();
      }
      return work();
    });
  }

  private resume(): void {
    const login = this.sessions.current;
    if (login && this.config.enabled && !this.pendingStops && !this.disposed) {
      this.polling.start(login.baseUrl ?? this.configuredBaseUrl(), login.botToken);
    }
  }

  private interrupt<T>(work: () => Promise<T>): Promise<T> {
    this.pendingStops += 1;
    this.polling.stop();
    this.qr.cancel();
    return work().finally(() => {
      this.pendingStops -= 1;
      this.resume();
      this.changed();
    });
  }

  private confirmLogin(login: WeChatLogin, signal: AbortSignal): Promise<void> {
    return this.changes.run(async () => {
      signal.throwIfAborted();
      await this.sessions.saveLogin(login, signal);
      const { ownerUserId } = login;
      const bindings = this.bindings.withDefault(this.config.selfChatEnabled ? ownerUserId : undefined);
      const addBinding = bindings !== this.config.bindings;
      try {
        signal.throwIfAborted();
        if (!this.config.enabled || addBinding) {
          await this.saveConfig({ enabled: true, bindings }, signal);
          this.changed(addBinding);
        }
      } catch (error) {
        await this.sessions.clear().catch(() => undefined);
        throw error;
      }
      this.polling.reset();
      this.resume();
    });
  }

  private async receiveUpdates(update: WeChatUpdates, signal: AbortSignal): Promise<void> {
    for (const message of update.messages ?? []) {
      if (signal.aborted) return;
      await this.receiveMessage(message, signal);
    }
    await this.changes.run(async () => {
      if (!signal.aborted) await this.sessions.flush(update.getUpdatesBuf);
    });
  }

  private async receiveMessage(message: WeChatMessage, signal: AbortSignal): Promise<void> {
    const { externalMessageId, contextToken } = message;
    const userId = normalizeWeChatUserId(message.fromUserId);
    if (!userId || message.isGroup || !externalMessageId) return;
    const text = message.text?.trim() ?? "";
    const action = await this.changes.run(async () => {
      if (signal.aborted) return;
      if (/^\/pair(?:\s|$)/.test(text)) {
        const code = text.slice(5).trim();
        if (this.isAllowed(userId) || !code || !this.activePairing() || !this.pairing) return;
        if (this.pairing.code !== code) {
          this.pairing.failures.add(`${userId}\0${externalMessageId}`);
          if (this.pairing.failures.size === 3) { this.pairing = null; this.changed(); }
          return;
        }
        const added = await this.saveSender(userId);
        this.pairing = null;
        if (contextToken) this.sessions.rememberToken(userId, contextToken);
        this.changed(added);
        return { notice: "配对成功，可以发送消息了。" };
      }
      if (!this.isAllowed(userId)) return;
      if (contextToken && this.sessions.rememberToken(userId, contextToken)) this.changed();
      const target = this.bindings.find(userId)?.target;
      return target ? { target, secretaryId: this.account.metadata.secretaryId } : { notice: "当前私聊尚未绑定，请在 Shiko 中检查路由绑定。" };
    });
    if (!action || signal.aborted) return;
    const notice = async (body: string) => {
      const key = userId + "\0" + externalMessageId;
      if (this.noticedMessages.has(key)) return;
      this.noticedMessages.add(key);
      if (this.noticedMessages.size > 500) this.noticedMessages.delete(this.noticedMessages.values().next().value!);
      await this.notify(userId, body, signal);
    };
    if (action.notice) return notice(action.notice);
    if (!action.target) return;
    if (!this.hasBridge()) throw unavailable("主应用渠道桥接尚未就绪，微信将继续重试。");
    try {
      const { attachments, notices } = await collectInboundMedia(message.media ?? [], signal);
      const unsupported = "[此微信消息包含暂不支持的类型（如视频），请在原渠道查看]";
      if (!text && !attachments.length && !notices.length) return notice(unsupported);
      if (signal.aborted || !this.isAllowed(userId) || !this.bindings.matchesTarget(userId, action.target, action.secretaryId)) return;
      const body = [text, ...(message.quotedText ? ["[微信引用]\n" + message.quotedText] : []),
        ...notices, ...(message.hasUnsupportedMedia || (message.hasNonText && !message.media?.length) ? [unsupported] : [])].filter(Boolean).join("\n\n");
      await this.callBridge("channelBridge.inbound", {
        accountId: this.account.accountId, externalChatId: userId, externalMessageId, senderId: userId,
        text: body, ...(attachments.length && { attachments }), target: action.target,
      });
    } catch (error) {
      const code = isVortexError(error) ? error.code : "INTERNAL";
      if (code === "ALREADY_EXISTS") return;
      if (!PERMANENT_BRIDGE_ERRORS.has(code)) throw unavailable("主应用暂时无法接收微信消息，微信将继续重试。");
      await notice("当前绑定的目标不可用，请在 Shiko 中检查路由绑定。");
    }
  }

  private async notify(userId: string, text: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted || !this.sessions.contextToken(userId)) return;
    await this.deliver({ externalChatId: userId, text }, { skipRouteCheck: true }).catch(() => {
      if (!signal.aborted) this.context.logger.warn("微信提示消息暂未送达。");
    });
  }

  private hasBridge(): boolean {
    return this.context.host.listCapabilityProviders(CHANNEL_BRIDGE_CAPABILITY).some(({ pluginId }) => pluginId === MAIN_APP_PLUGIN_ID);
  }

  private callBridge<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    return this.context.host.callCapability<T>(CHANNEL_BRIDGE_CAPABILITY, method, params, { pluginId: MAIN_APP_PLUGIN_ID });
  }

  private async saveConfig(patch: Partial<WeChatConfig>, signal?: AbortSignal): Promise<void> {
    await this.account.saveConfig({ ...this.config, ...patch }, signal);
  }

  private async saveSender(userId: string, displayName?: string): Promise<boolean> {
    const bindings = this.bindings.withDefault(userId);
    const addBinding = bindings !== this.config.bindings;
    const sender = { userId, displayName, pairedAt: new Date().toISOString() };
    await this.saveConfig({
      allowedSenders: [...this.config.allowedSenders, sender],
      bindings,
    });
    return addBinding;
  }

  private async forgetToken(userId: string): Promise<void> {
    this.sessions.forgetToken(userId);
    await this.sessions.flush();
  }

  private activePairing(): PairingSessionState | null {
    if (this.pairing && Date.parse(this.pairing.expiresAt) <= Date.now()) this.pairing = null;
    return this.pairing ? { code: this.pairing.code, expiresAt: this.pairing.expiresAt } : null;
  }

  private isSelf(id: string): boolean {
    return this.config.selfChatEnabled && id === this.sessions.current?.ownerUserId;
  }

  private isAllowed(id: string): boolean {
    return this.isSelf(id) || this.config.allowedSenders.some((sender) => sender.userId === id);
  }

  private changed(bindings = false): void {
    if (this.disposed) return;
    if (bindings) this.bindings.emitChanged();
    this.events.emit(CHANNEL_STATE_CHANGED_EVENT, { accountId: this.account.accountId, state: this.state() });
  }

  private configuredBaseUrl() { return this.config.apiBaseUrl ?? DEFAULT_ILINK_BASE_URL; }
  private accountLabel() { return this.sessions.current?.ownerUserId ?? this.sessions.current?.botId; }
  private state() {
    if (this.qr.failure?.reason === "network_error") return "reconnecting" as const;
    if (this.qr.snapshot) return "connecting" as const;
    if (this.qr.failure && this.qr.failure.reason !== "expired") return "error" as const;
    return this.sessions.damaged ? "error" as const : this.polling.state;
  }
  private lastError() {
    if (this.qr.failure || this.qr.snapshot) return this.qr.failure?.message;
    return this.polling.lastError ?? (this.sessions.damaged ? RESCAN_NOTICE : undefined);
  }
}
