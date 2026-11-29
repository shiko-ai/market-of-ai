import { randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  alreadyExists, CHANNEL_BINDINGS_CHANGED_EVENT, CHANNEL_BRIDGE_CAPABILITY, CHANNEL_STATE_CHANGED_EVENT,
  failedPrecondition, isVortexError, notFound, unavailable, VortexError, type ChannelBridgeInboundResponse,
  type ChannelConfigGetResponse, type ChannelDeliverInput, type ChannelDeliverResponse, type ChannelStatusResponse, type PluginContext,
} from "@vortex-of-ai/ai-law-contracts";
import { SerialQueue, type PluginEventBus } from "@vortex-of-ai/ai-tide-core";
import { DEFAULT_ILINK_BASE_URL, MAIN_APP_PLUGIN_ID, PLUGIN_ID } from "./contract.js";
import { WeChatPolling, WeChatQrLogin } from "./polling.js";
import { RESCAN_NOTICE, WeChatSessionStore, type WeChatLogin } from "./session-store.js";
import { DEFAULT_CONFIG, WeChatStore } from "./store.js";
import { redactSecrets, splitText, type WeChatMessage, type WeChatTransport, type WeChatUpdates } from "./transport.js";
import {
  isLoopbackHttpUrl, normalizeWeChatUserId,
  type BindingUpsertInput, type ChannelBinding, type ConfigSaveInput,
  type PairingSessionState, type WeChatConfig,
} from "./types.js";

const NODE_ID = "local";
const PAIRING_TTL = 10 * 60_000;
const PERMANENT_BRIDGE_ERRORS = new Set(["NOT_FOUND", "INVALID_ARGUMENT", "FORBIDDEN", "FAILED_PRECONDITION"]);

function defaultBinding(externalChatId: string): ChannelBinding {
  return { externalChatId, target: { kind: "secretary" }, groupNotifyMode: "user-only" };
}

export class WeChatService {
  private readonly changes = new SerialQueue();
  private readonly outbound = new SerialQueue();
  private readonly store: WeChatStore;
  private readonly sessions: WeChatSessionStore;
  private readonly polling: WeChatPolling;
  private readonly qr: WeChatQrLogin;
  private config = DEFAULT_CONFIG;
  private initialized = false;
  private disposed = false;
  private pendingStops = 0;
  private pairing: (PairingSessionState & { failures: Set<string> }) | null = null;

  constructor(private readonly context: PluginContext, private readonly events: PluginEventBus,
    private readonly transport: WeChatTransport) {
    this.store = new WeChatStore(context);
    this.sessions = new WeChatSessionStore(context);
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

  status(): Promise<ChannelStatusResponse> {
    return this.withState(() => ({
      state: this.state(), accountLabel: this.accountLabel(), lastError: this.lastError(),
      bindings: this.statusBindings(), nodeId: NODE_ID,
    }));
  }

  configuration(): Promise<ChannelConfigGetResponse> {
    return this.withState(() => {
      const { enabled, selfChatEnabled, bindings, allowedSenders } = this.config;
      const qr = this.qr.snapshot;
      const scanning = qr && qr.status !== "expired";
      const status = qr ? {
        wait: "等待扫码", scaned: "已扫码，等待确认", need_verifycode: "请在微信中完成验证", expired: "二维码已过期，请重新扫码",
      }[qr.status] : this.polling.sessionExpired ? this.polling.lastError : undefined;
      return {
        pluginId: PLUGIN_ID, displayName: "微信（WeChat）", enabled, accountLabel: this.accountLabel(),
        state: this.state(), lastError: this.lastError(), nodeId: NODE_ID, bindings,
        fields: [
          { key: "apiBaseUrl", label: "API 地址", kind: "text", value: this.configuredBaseUrl() },
          { key: "selfChatEnabled", label: "允许与自己聊天", kind: "boolean", value: selfChatEnabled },
        ],
        authFlow: { mode: "qr", qr: scanning ? qr.qrMatrix : undefined, status },
        actions: scanning ? ["cancelQr"] : !this.sessions.current ? ["startQr"]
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
      const addBinding = patch.selfChatEnabled === true && Boolean(owner && !this.findBinding(owner));
      await this.saveConfig({
        ...patch, enabled: enabled ?? this.config.enabled, ...(apiBaseUrl !== undefined ? { apiBaseUrl: nextBaseUrl } : {}),
        ...(addBinding && owner ? { bindings: [...this.config.bindings, defaultBinding(owner)] } : {}),
      });
      if (owner && !this.isAllowed(owner)) await this.forgetToken(owner);
      this.resume();
      this.changed(addBinding);
    });
    return enabled === false ? this.interrupt(work) : work();
  }

  startQr(): Promise<void> {
    return this.qr.start(() => this.withState(() => {
      if (this.sessions.current && !this.polling.sessionExpired) throw failedPrecondition("请先登出当前微信账号。");
      return this.configuredBaseUrl();
    }));
  }

  cancelQr(): void {
    this.qr.cancel();
    this.changed();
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
        : this.config.bindings.filter((binding) => binding.externalChatId !== userId);
      const bindingsChanged = bindings.length !== this.config.bindings.length;
      await this.saveConfig({ allowedSenders, bindings });
      if (!this.isAllowed(userId)) await this.forgetToken(userId);
      this.changed(bindingsChanged);
    });
  }

  setBindings(bindings: ChannelBinding[]): Promise<void> {
    return this.withState(() => this.saveBindings(bindings));
  }

  upsertBinding({ previousExternalChatId, binding }: BindingUpsertInput): Promise<void> {
    return this.withState(async () => {
      const id = previousExternalChatId ?? binding.externalChatId;
      const bindings = [...this.config.bindings];
      const index = bindings.findIndex((row) => row.externalChatId === id);
      if (id !== binding.externalChatId) {
        if (index < 0) throw notFound("正在编辑的微信绑定已不存在。");
        if (this.findBinding(binding.externalChatId)) throw alreadyExists("该微信私聊已有绑定。");
      }
      if (index < 0) bindings.push(binding);
      else bindings[index] = binding;
      await this.saveBindings(bindings);
    });
  }

  removeBinding(externalChatId: string): Promise<void> {
    return this.withState(() => this.saveBindings(this.config.bindings.filter((row) => row.externalChatId !== externalChatId)));
  }

  deliver({ externalChatId, text }: ChannelDeliverInput, { skipRouteCheck = false } = {}): Promise<ChannelDeliverResponse> {
    const signal = this.polling.signal;
    return this.outbound.run(async () => {
      const externalMessageIds: string[] = [];
      try {
        await this.withState(() => undefined);
        for (const segment of splitText(text)) {
          signal.throwIfAborted();
          const login = this.sessions.current;
          if (!login || this.polling.sessionExpired || this.pendingStops) throw failedPrecondition("请先扫码登录微信。");
          const contextToken = this.sessions.contextToken(externalChatId);
          if (!contextToken) throw failedPrecondition("请先从微信私聊发一条消息激活回推上下文。");
          if (!this.isAllowed(externalChatId) || (!skipRouteCheck && (!this.config.enabled || !this.findBinding(externalChatId)))) {
            throw failedPrecondition("发送需要已授权的微信私聊路由。");
          }
          const id = await this.transport.sendMessage(login.baseUrl ?? this.configuredBaseUrl(), login.botToken, {
            toUserId: externalChatId, text: segment, contextToken, clientId: randomUUID(),
          }, signal).catch((error: unknown) => {
            if (isVortexError(error)) throw new VortexError(error.code, redactSecrets(error.message, [login.botToken, contextToken]));
            throw unavailable("微信消息暂未送达。");
          });
          externalMessageIds.push(id);
        }
        return { delivered: true, externalMessageIds };
      } catch (error) {
        const cause = isVortexError(error) ? error : unavailable("微信发送已中断。");
        if (externalMessageIds.length) {
          throw new VortexError(cause.code, cause.message, { deliveredExternalMessageIds: externalMessageIds });
        }
        throw cause;
      }
    });
  }

  private withState<T>(work: () => T | Promise<T>): Promise<T> {
    return this.changes.run(async () => {
      if (!this.initialized) {
        this.config = await this.store.readConfig();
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
      this.polling.reset();
      const { ownerUserId } = login;
      try {
        if (ownerUserId && this.config.selfChatEnabled && !this.findBinding(ownerUserId)) {
          await this.saveBindings([...this.config.bindings, defaultBinding(ownerUserId)]);
        }
      } finally {
        this.resume();
      }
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
      if (!text) return { notice: "当前版本仅支持纯文本消息。" };
      const target = this.findBinding(userId)?.target;
      return target ? { target } : { notice: "当前私聊尚未绑定，请在 Shiko 中检查路由绑定。" };
    });
    if (!action || signal.aborted) return;
    if (action.notice) return this.notify(userId, action.notice, signal);
    for (let retries = 0; action.target && !signal.aborted; retries += 1) {
      if (!this.hasBridge()) return this.notify(userId, "主应用渠道桥接尚未就绪，消息暂未送达。", signal);
      try {
        const result = await this.callBridge<ChannelBridgeInboundResponse>("channelBridge.inbound", {
          externalChatId: userId, externalMessageId, senderId: userId, text, target: action.target,
        });
        if (message.hasNonText && !result.duplicate) {
          return this.notify(userId, "当前版本仅支持纯文本消息，本条非文本附件未转达。", signal);
        }
        return;
      } catch (error) {
        const code = isVortexError(error) ? error.code : "INTERNAL";
        if (code === "ALREADY_EXISTS") return;
        if (code !== "UNAVAILABLE" || retries === 3) {
          return this.notify(userId, PERMANENT_BRIDGE_ERRORS.has(code)
            ? "当前绑定的目标不可用，请在 Shiko 中检查路由绑定。" : "主应用暂时不可用，请稍后重试。", signal);
        }
        await delay(150, undefined, { signal });
      }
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

  private async saveConfig(patch: Partial<WeChatConfig>): Promise<void> {
    this.config = await this.store.writeConfig({ ...this.config, ...patch });
  }

  private async saveBindings(bindings: ChannelBinding[]): Promise<void> {
    await this.saveConfig({ bindings });
    this.changed(true);
  }

  private async saveSender(userId: string, displayName?: string): Promise<boolean> {
    const addBinding = !this.findBinding(userId);
    const sender = { userId, displayName, pairedAt: new Date().toISOString() };
    await this.saveConfig({
      allowedSenders: [...this.config.allowedSenders, sender],
      bindings: addBinding ? [...this.config.bindings, defaultBinding(userId)] : this.config.bindings,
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

  private findBinding(id: string): ChannelBinding | undefined {
    return this.config.bindings.find((binding) => binding.externalChatId === id);
  }

  private statusBindings(): ChannelStatusResponse["bindings"] {
    return this.config.bindings.map(({ externalChatId, target, groupNotifyMode }) => ({ externalChatId, target, groupNotifyMode }));
  }

  private changed(bindings = false): void {
    if (this.disposed) return;
    if (bindings) this.events.emit(CHANNEL_BINDINGS_CHANGED_EVENT, { bindings: this.statusBindings() });
    this.events.emit(CHANNEL_STATE_CHANGED_EVENT, { state: this.state() });
  }

  private configuredBaseUrl() { return this.config.apiBaseUrl ?? DEFAULT_ILINK_BASE_URL; }
  private accountLabel() { return this.sessions.current?.ownerUserId ?? this.sessions.current?.botId; }
  private state() { return this.qr.lastError || this.sessions.damaged ? "error" as const : this.polling.state; }
  private lastError() { return this.qr.lastError ?? this.polling.lastError ?? (this.sessions.damaged ? RESCAN_NOTICE : undefined); }
}
