import { randomInt } from "node:crypto";
import {
  alreadyExists, CHANNEL_STATE_CHANGED_EVENT, failedPrecondition, invalidArgument, isVortexError, notFound,
  type ChannelConfigGetResponse, type PluginContext,
} from "@vortex-of-ai/ai-law-contracts";
import { SerialQueue, type PluginEventBus } from "@vortex-of-ai/ai-tide-core";
import { CHANNEL_BINDINGS_CHANGED_EVENT, CHANNEL_BRIDGE_CAPABILITY, MAIN_APP_PLUGIN_ID, PLUGIN_ID } from "./contract.js";
import { LarkApi, type LarkBotInfo, type LarkCredentials } from "./lark-api.js";
import { DEFAULT_CONFIG, LarkStore } from "./store.js";
import type { LarkConnectionHandle, LarkInboundMessage, LarkTransport } from "./transport.js";
import { LARK_CHAT_ID_RE, LARK_MESSAGE_ID_RE, LARK_OPEN_ID_RE, resolveLarkBaseUrl } from "./types.js";
import type {
  BindingUpsertInput, ChannelBinding, ChannelConnectionState, ChannelDeliverInput,
  ChannelDeliverResponse, ChannelStatusResponse, ConfigSaveInput, LarkConfig, LarkTestResponse,
  PairingSessionState,
} from "./types.js";

const NODE_ID = "local";
const PAIRING_TTL_MS = 10 * 60_000;
const PERMANENT_BRIDGE_ERRORS = new Set(["NOT_FOUND", "INVALID_ARGUMENT", "FORBIDDEN", "FAILED_PRECONDITION"]);
const PAIR_COMMAND = /^\/pair(?:\s+(.*))?$/s;

function remember(ids: Set<string>, id: string): void {
  ids.add(id);
  if (ids.size > 500) ids.delete(ids.values().next().value!);
}

function defaultBinding(externalChatId: string): ChannelBinding {
  return { externalChatId, target: { kind: "secretary" }, groupNotifyMode: "user-only" };
}

function endpointChanged(before: LarkConfig, after: LarkConfig): boolean {
  return before.domain !== after.domain || before.customBaseUrl !== after.customBaseUrl || before.appId !== after.appId;
}

export class LarkService {
  private readonly configChanges = new SerialQueue();
  private readonly inbound = new SerialQueue();
  private readonly outbound = new SerialQueue();
  private readonly seenEvents = new Set<string>();
  private readonly seenMessages = new Set<string>();
  private readonly store: LarkStore;
  private config = DEFAULT_CONFIG;
  private appSecret?: string | null;
  private activity = new AbortController();
  private connection?: LarkConnectionHandle;
  private disposed = false;
  private state: ChannelConnectionState = "stopped";
  private lastError?: string;
  private bot?: LarkBotInfo;
  private botLookup?: Promise<unknown>;
  private pairing?: { session: PairingSessionState; failures: number };

  constructor(
    private readonly context: PluginContext,
    private readonly events: PluginEventBus,
    private readonly api: LarkApi,
    private readonly transport: LarkTransport,
  ) {
    this.store = new LarkStore(context);
  }

  async start(): Promise<void> {
    // Keep the settings RPC available if the initial config or Vault read fails.
    await this.withConfig(() => undefined).catch(() => undefined);
  }

  dispose(): Promise<void> {
    this.disposed = true;
    return this.stop();
  }

  async status(): Promise<ChannelStatusResponse> {
    await this.withConfig(() => undefined);
    return {
      state: this.state, accountLabel: this.bot?.botName, lastError: this.lastError,
      bindings: this.statusBindings(), nodeId: NODE_ID,
    };
  }

  configuration(): Promise<ChannelConfigGetResponse> {
    return this.withConfig(() => {
      const { enabled, domain, customBaseUrl, appId, bindings, allowedSenders } = this.config;
      return {
        pluginId: PLUGIN_ID, displayName: "Lark / 飞书", enabled, state: this.state, accountLabel: this.bot?.botName,
        lastError: this.lastError, nodeId: NODE_ID, bindings, authFlow: { mode: "token" }, actions: ["test"],
        fields: [
          { key: "domain", label: "服务域", kind: "select", value: domain, options: [
            { value: "lark", label: "Lark" }, { value: "feishu", label: "飞书" }, { value: "custom", label: "自定义" },
          ] },
          { key: "customBaseUrl", label: "自定义 API 地址", kind: "text", value: customBaseUrl },
          { key: "appId", label: "App ID", kind: "text", required: true, value: appId },
          { key: "appSecret", label: "App Secret", kind: "secret", required: true, configured: Boolean(this.appSecret) },
        ],
        pairing: {
          ...this.activePairing()?.session, allowlist: allowedSenders.map(({ openId, displayName, privateChatId, pairedAt }) =>
            ({ senderId: openId, label: displayName, privateChatId, addedAt: pairedAt })),
        },
      };
    });
  }

  saveConfiguration({ enabled, fields, secrets }: ConfigSaveInput): Promise<void> {
    return this.withConfig(async () => {
      const { domain = this.config.domain, customBaseUrl = this.config.customBaseUrl, appId = this.config.appId } = fields ?? {};
      const next = { ...this.config, enabled: enabled ?? this.config.enabled, domain,
        customBaseUrl: customBaseUrl || undefined, appId: appId || undefined };
      const secret = secrets?.appSecret;
      if (domain === "custom" && !next.customBaseUrl) throw invalidArgument("请先填写自定义 Lark OpenAPI 域名。");
      if (next.enabled && secret !== null && (!next.appId || !(secret ?? this.appSecret))) {
        throw failedPrecondition("启用 Lark 渠道需要 App ID 与 Vault 中的 App Secret。");
      }
      const rotate = endpointChanged(this.config, next) || secret !== undefined;
      if (rotate || (this.config.enabled && !next.enabled)) await this.stop(rotate);
      try {
        if (secret !== undefined) {
          await this.store.writeSecret(secret ?? undefined);
          this.appSecret = secret;
        }
        if (enabled !== undefined || fields) await this.saveConfig(next);
      } finally {
        this.changed();
      }
    });
  }

  async revealSecret(key: "appSecret") {
    const value = await this.store.readSecret();
    if (value === null) throw notFound("尚未设置 Lark App Secret。");
    return { key, value };
  }

  testConnection(): Promise<LarkTestResponse> {
    const signal = this.activity.signal;
    return this.outbound.run(async () => {
      const auth = await this.withConfig(() => this.requireCredentials(signal));
      return { ok: true, ...await this.identifyBot(auth, signal) };
    });
  }

  startPairing(): Promise<PairingSessionState> {
    return this.withConfig(() => {
      const session = {
        code: String(randomInt(1_000_000)).padStart(6, "0"),
        expiresAt: new Date(Date.now() + PAIRING_TTL_MS).toISOString(),
      };
      this.pairing = { session, failures: 0 };
      this.changed();
      return session;
    });
  }

  addSender(openId: string, displayName?: string, privateChatId?: string): Promise<void> {
    return this.withConfig(async () => {
      const existing = this.findSender(openId);
      if (existing && (!privateChatId || (existing.privateChatId === privateChatId && this.findBinding(privateChatId)))) return;
      await this.saveSender(openId, privateChatId, displayName);
      this.changed(Boolean(privateChatId));
    });
  }

  revokeSender(openId: string): Promise<void> {
    return this.withConfig(async () => {
      const sender = this.findSender(openId);
      if (!sender) return;
      await this.saveConfig({
        allowedSenders: this.config.allowedSenders.filter((row) => row.openId !== openId),
        bindings: this.config.bindings.filter((row) => row.externalChatId !== sender.privateChatId),
      });
      this.changed(true);
    });
  }

  setBindings(bindings: ChannelBinding[]): Promise<void> {
    return this.updateBindings(() => bindings);
  }

  upsertBinding({ binding, previousExternalChatId }: BindingUpsertInput): Promise<void> {
    return this.updateBindings((bindings) => {
      const index = bindings.findIndex((row) => row.externalChatId === (previousExternalChatId ?? binding.externalChatId));
      if (previousExternalChatId !== undefined && index < 0) throw notFound("正在编辑的 Lark 绑定已不存在。");
      if (previousExternalChatId && previousExternalChatId !== binding.externalChatId && this.findBinding(binding.externalChatId)) {
        throw alreadyExists("此 Lark 会话已有绑定。");
      }
      if (index < 0) bindings.push(binding);
      else bindings[index] = binding;
      return bindings;
    });
  }

  removeBinding(externalChatId: string): Promise<void> {
    return this.updateBindings((bindings) => bindings.filter((row) => row.externalChatId !== externalChatId));
  }

  deliver(input: ChannelDeliverInput, { skipRouteCheck = false } = {}): Promise<ChannelDeliverResponse> {
    const signal = this.activity.signal;
    const prepare = () => this.withConfig(() => {
      if (!skipRouteCheck) {
        const binding = this.findBinding(input.externalChatId);
        if (!this.config.enabled || !binding) {
          throw failedPrecondition("发送需要已启用的 Lark 渠道及已授权的路由绑定。");
        }
      }
      return this.requireCredentials(signal);
    });
    return this.outbound.run(async () => {
      const auth = await prepare();
      const externalMessageIds = await this.api.sendText({ ...auth, signal }, input, async () => { await prepare(); });
      return { delivered: true, externalMessageIds };
    });
  }

  private withConfig<T>(work: () => T | Promise<T>): Promise<T> {
    return this.configChanges.run(async () => {
      if (this.disposed) throw failedPrecondition("Lark 渠道已卸载。");
      await this.applyConfig(await this.store.readConfig());
      if (this.appSecret === undefined) this.appSecret = await this.store.readSecret();
      try {
        return await work();
      } finally {
        this.connect();
      }
    });
  }

  private async applyConfig(next: LarkConfig): Promise<void> {
    const changed = endpointChanged(this.config, next);
    if (changed || (this.config.enabled && !next.enabled)) await this.stop(changed);
    this.config = next;
  }

  private async saveConfig(patch: Partial<LarkConfig>): Promise<void> {
    this.config = await this.store.writeConfig({ ...this.config, ...patch });
  }

  private updateBindings(update: (bindings: ChannelBinding[]) => ChannelBinding[]): Promise<void> {
    return this.withConfig(async () => {
      await this.saveConfig({ bindings: update([...this.config.bindings]) });
      this.changed(true);
    });
  }

  private credentials(): LarkCredentials | undefined {
    const { domain, customBaseUrl, appId } = this.config;
    const baseUrl = resolveLarkBaseUrl(domain, customBaseUrl);
    if (baseUrl && appId && this.appSecret) return { baseUrl, appId, appSecret: this.appSecret };
  }

  private requireCredentials(signal: AbortSignal): LarkCredentials {
    if (signal.aborted || this.disposed) throw failedPrecondition("Lark 请求已取消。");
    const auth = this.credentials();
    if (!auth) throw failedPrecondition("请配置 Lark 服务域、App ID 与 Vault 中的 App Secret。");
    return auth;
  }

  private connect(): void {
    if (this.disposed || this.connection || this.state === "error" || !this.config.enabled) return;
    const auth = this.credentials();
    if (!auth) return;
    const signal = this.activity.signal;
    const onState = (state: ChannelConnectionState, reason?: string) => {
      if (signal.aborted) return;
      this.setState(state, reason && this.api.redact(reason, auth.appSecret));
      if (state === "connected" && !this.bot) {
        this.botLookup = this.outbound.run(async () => {
          if (!signal.aborted && !this.bot) await this.identifyBot(auth, signal);
        }).catch(() => undefined);
      }
    };
    this.setState("connecting");
    try {
      this.connection = this.transport.connect({
        ...auth, onState,
        onMessage: (message) => {
          if (signal.aborted) return;
          void this.inbound.run(() => this.receive(message, signal)).catch(() => {
            if (!signal.aborted) this.context.logger.warn("Lark 入站消息处理失败。");
          });
        },
      });
    } catch (error) {
      onState("error", error instanceof Error ? error.message : "Lark 长连接启动失败。");
    }
  }

  private async stop(resetAccount = false): Promise<void> {
    this.activity.abort();
    this.activity = new AbortController();
    this.api.clearToken();
    const connection = this.connection;
    this.connection = undefined;
    this.botLookup = undefined;
    if (resetAccount) {
      this.bot = undefined;
      this.pairing = undefined;
      this.seenEvents.clear();
      this.seenMessages.clear();
    }
    this.setState("stopped");
    try {
      await connection?.close();
    } catch {
      this.context.logger.warn("Lark 长连接关闭失败。");
    }
  }

  private async identifyBot(auth: LarkCredentials, signal: AbortSignal): Promise<LarkBotInfo> {
    try {
      const bot = await this.api.getBotInfo(auth.baseUrl, auth.appId, auth.appSecret, signal);
      this.requireCredentials(signal);
      this.bot = bot;
      if (this.state !== "error") this.lastError = undefined;
      this.changed();
      return bot;
    } catch (error) {
      if (!signal.aborted && this.state !== "error" && isVortexError(error)) this.setState(this.state, error.message);
      throw error;
    }
  }

  private setState(state: ChannelConnectionState, lastError?: string): void {
    if (state === this.state && lastError === this.lastError) return;
    this.state = state;
    this.lastError = lastError;
    this.changed();
  }

  private statusBindings(): ChannelStatusResponse["bindings"] {
    return this.config.bindings.map(({ externalChatId, target, groupNotifyMode }) => ({ externalChatId, target, groupNotifyMode }));
  }

  private changed(bindings = false): void {
    this.events.emit(CHANNEL_STATE_CHANGED_EVENT, { state: this.state });
    if (bindings) this.events.emit(CHANNEL_BINDINGS_CHANGED_EVENT, { bindings: this.statusBindings() });
  }

  private findSender(openId: string) { return this.config.allowedSenders.find((row) => row.openId === openId); }
  private findBinding(chatId: string) { return this.config.bindings.find((row) => row.externalChatId === chatId); }

  private activePairing() {
    if (this.pairing && Date.parse(this.pairing.session.expiresAt) <= Date.now()) this.pairing = undefined;
    return this.pairing;
  }

  private async saveSender(openId: string, privateChatId?: string, displayName?: string): Promise<void> {
    const existing = this.findSender(openId);
    const sender = {
      openId, privateChatId: privateChatId ?? existing?.privateChatId, displayName: existing?.displayName ?? displayName,
      pairedAt: existing?.pairedAt ?? new Date().toISOString(),
    };
    const addBinding = privateChatId && !this.findBinding(privateChatId);
    await this.saveConfig({
      allowedSenders: existing ? this.config.allowedSenders.map((row) => row.openId === openId ? sender : row)
        : [...this.config.allowedSenders, sender],
      bindings: addBinding ? [...this.config.bindings, defaultBinding(privateChatId)] : this.config.bindings,
    });
  }

  private async pair(message: LarkInboundMessage, code: string, signal: AbortSignal): Promise<void> {
    const paired = await this.withConfig(async () => {
      const pairing = this.activePairing();
      if (signal.aborted || !pairing || this.findSender(message.senderOpenId)) return false;
      this.remember(message);
      if (pairing.session.code !== code) {
        if (++pairing.failures === 3) {
          this.pairing = undefined;
          this.changed();
        }
        return false;
      }
      await this.saveSender(message.senderOpenId, message.chatId);
      this.pairing = undefined;
      this.changed(true);
      return true;
    });
    if (paired) this.notify(message, "配对成功，可以发送消息了。", signal);
  }

  private remember({ messageId, eventId }: LarkInboundMessage): void {
    remember(this.seenMessages, messageId);
    if (eventId) remember(this.seenEvents, eventId);
  }

  private async receive(message: LarkInboundMessage, signal: AbortSignal): Promise<void> {
    const { senderType, senderOpenId, chatType, chatId, messageId, eventId } = message;
    if (signal.aborted || senderType !== "user" || !LARK_OPEN_ID_RE.test(senderOpenId)
      || !LARK_CHAT_ID_RE.test(chatId) || !LARK_MESSAGE_ID_RE.test(messageId)) return;
    if (this.seenMessages.has(messageId) || (eventId && this.seenEvents.has(eventId))) return;
    const privateChat = chatType === "p2p";
    let text = message.messageType === "text" ? message.text?.trim() : undefined;
    const command = text?.match(PAIR_COMMAND);
    if (command) {
      const code = command[1];
      if (privateChat && code && /^\d{6}$/.test(code)) await this.pair(message, code, signal);
      return;
    }

    if (text && chatType === "group" && message.mentions?.length) {
      await this.botLookup;
      if (signal.aborted) return;
      const botId = this.bot?.botOpenId;
      const keys = new Set(botId ? message.mentions.filter(({ openId }) => openId === botId).map(({ key }) => key) : []);
      text = text.replace(/@_user_\d+/g, (key) => keys.has(key) ? "" : key).trim();
      if (!text || PAIR_COMMAND.test(text)) return;
    }
    const route = await this.withConfig(async () => {
      const sender = this.findSender(senderOpenId);
      if (signal.aborted || !sender) return;
      if (privateChat && sender.privateChatId !== chatId) {
        await this.saveSender(senderOpenId, chatId);
        this.changed(true);
      }
      return { sender, binding: this.findBinding(chatId) };
    });
    if (!route || signal.aborted) return;
    this.remember(message);
    if (!route.binding) return;
    if (!text) return this.notify(message, "当前版本仅支持纯文本消息。", signal);
    if (!this.hasBridge()) return this.notify(message, "主应用渠道桥接尚未就绪，消息暂未送达。", signal);
    try {
      await this.callBridge("channelBridge.inbound", {
        externalChatId: chatId, externalMessageId: messageId, senderId: senderOpenId, senderName: route.sender.displayName,
        text, target: route.binding.target,
      });
    } catch (error) {
      const code = isVortexError(error) ? error.code : "INTERNAL";
      if (code === "ALREADY_EXISTS") return;
      this.notify(message, PERMANENT_BRIDGE_ERRORS.has(code)
        ? "当前绑定的目标不可用，请在 Shiko 中检查路由绑定。" : "主应用暂时不可用，请稍后重试。", signal);
    }
  }

  private notify(message: LarkInboundMessage, text: string, signal: AbortSignal): void {
    void this.outbound.run(async () => {
      const auth = await this.withConfig(() => {
        if (!signal.aborted && this.findSender(message.senderOpenId)) return this.requireCredentials(signal);
      });
      if (auth) await this.api.sendText({ ...auth, signal }, { externalChatId: message.chatId, replyToExternalId: message.messageId, text });
    }).catch(() => { if (!signal.aborted) this.context.logger.warn("Lark 提示消息暂未送达。"); });
  }

  private hasBridge(): boolean {
    return this.context.host.listCapabilityProviders(CHANNEL_BRIDGE_CAPABILITY)
      .some(({ pluginId }) => pluginId === MAIN_APP_PLUGIN_ID);
  }

  private callBridge<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    return this.context.host.callCapability(CHANNEL_BRIDGE_CAPABILITY, method, params, { pluginId: MAIN_APP_PLUGIN_ID });
  }

}
