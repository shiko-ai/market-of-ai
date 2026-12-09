import { ChannelBindingRegistry, PERMANENT_BRIDGE_ERRORS, type ChannelAccount, type ProviderConfiguration } from "@shiko-ai/channel-shared";
import { randomInt } from "node:crypto";
import {
  CHANNEL_STATE_CHANGED_EVENT, failedPrecondition, invalidArgument, isVortexError, notFound,
  type PluginContext,
} from "@vortex-of-ai/ai-law-contracts";
import { SerialQueue } from "@vortex-of-ai/ai-tide-core";
import type { PluginEventBus } from "@vortex-of-ai/ai-tide-core/plugin";
import { CHANNEL_BRIDGE_CAPABILITY, MAIN_APP_PLUGIN_ID, PLUGIN_ID } from "./contract.js";
import { LarkApi, type LarkBotInfo, type LarkCredentials } from "./lark-api.js";
import { LarkStore } from "./store.js";
import type { LarkConnectionHandle, LarkInboundMessage, LarkTransport } from "./transport.js";
import { LARK_CHAT_ID_RE, LARK_MESSAGE_ID_RE, LARK_OPEN_ID_RE, resolveLarkBaseUrl } from "./types.js";
import type {
  ChannelConnectionState, ChannelDeliverInput,
  ChannelDeliverResponse, ConfigSaveInput, LarkConfig, LarkTestResponse,
  PairingSessionState,
} from "./types.js";

const NODE_ID = "local";
const PAIRING_TTL_MS = 10 * 60_000;
const PAIR_COMMAND = /^\/pair(?:\s+(.*))?$/s;

function remember(ids: Set<string>, id: string): void {
  ids.add(id);
  if (ids.size > 500) ids.delete(ids.values().next().value!);
}

function endpointChanged(before: LarkConfig, after: LarkConfig): boolean {
  return before.domain !== after.domain || before.customBaseUrl !== after.customBaseUrl || before.appId !== after.appId;
}

export class LarkService {
  readonly bindings: ChannelBindingRegistry<LarkConfig>;
  private readonly configChanges = new SerialQueue();
  private readonly inbound = new SerialQueue();
  private readonly outbound = new SerialQueue();
  private readonly seenEvents = new Set<string>();
  private readonly seenMessages = new Map<string, string>();
  private readonly store: LarkStore;
  private get config() { return this.account.config; }
  private appSecret?: string | null;
  private activity = new AbortController();
  private connection?: LarkConnectionHandle;
  private disposed = false;
  private state: ChannelConnectionState = "stopped";
  private lastError?: string;
  private bot?: LarkBotInfo;
  private pairing?: { session: PairingSessionState; failures: number };

  constructor(
    private readonly context: PluginContext,
    private readonly events: PluginEventBus,
    private readonly account: ChannelAccount<LarkConfig>,
    private readonly api: LarkApi,
    private readonly transport: LarkTransport,
  ) {
    this.bindings = new ChannelBindingRegistry(account, events, {
      run: work => this.withConfig(work), changed: () => this.changed(true),
      duplicate: "此 Lark 会话已有绑定。", missing: "正在编辑的 Lark 绑定已不存在。",
      requirePrevious: true,
      validate: bindings => {
        if (bindings.some(binding => !this.isPrivateChat(binding.externalChatId))) {
          throw invalidArgument("只能绑定已配对的 Lark 私聊。");
        }
      },
    });
    this.store = new LarkStore(account.vault);
  }

  async start(): Promise<void> {
    // Keep the settings RPC available if the initial config or Vault read fails.
    await this.withConfig(() => undefined).catch(() => undefined);
  }

  egressChanged(): Promise<void> {
    return this.withConfig(() => this.stop());
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
    await this.configChanges.run(async () => undefined);
  }

  status() {
    return { state: this.state, accountLabel: this.bot?.botName, lastError: this.lastError };
  }

  configuration(): Promise<ProviderConfiguration> {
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
      if (privateChatId !== undefined && privateChatId !== existing?.privateChatId)
        throw invalidArgument("请先从 Lark 私聊发送消息完成配对。");
      if (existing && (!privateChatId || (existing.privateChatId === privateChatId && this.bindings.find(privateChatId)))) return;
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
        bindings: this.bindings.without(sender.privateChatId),
      });
      this.changed(true);
    });
  }

  deliver(input: ChannelDeliverInput, { skipRouteCheck = false } = {}): Promise<ChannelDeliverResponse> {
    const signal = this.activity.signal;
    const prepare = () => this.withConfig(() => {
      if (!this.isPrivateChat(input.externalChatId)
        || (!skipRouteCheck && (!this.config.enabled || !this.bindings.find(input.externalChatId)))) {
        throw failedPrecondition("发送需要已配对的 Lark 私聊。");
      }
      return this.requireCredentials(signal);
    });
    return this.outbound.run(async () => {
      const auth = await prepare();
      const replyTo = input.replyToExternalId;
      const replyToExternalId = replyTo && this.seenMessages.get(replyTo) === input.externalChatId ? replyTo : undefined;
      return this.api.sendDelivery({ ...auth, signal }, { ...input, replyToExternalId }, async () => { await prepare(); });
    });
  }

  private withConfig<T>(work: () => T | Promise<T>): Promise<T> {
    return this.configChanges.run(async () => {
      if (this.disposed) throw failedPrecondition("Lark 渠道已卸载。");
      if (this.appSecret === undefined) this.appSecret = await this.store.readSecret();
      try {
        return await work();
      } finally {
        this.connect();
      }
    });
  }

  private async saveConfig(patch: Partial<LarkConfig>): Promise<void> {
    await this.account.saveConfig({ ...this.config, ...patch });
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
        void this.outbound.run(async () => {
          if (!signal.aborted && !this.bot) await this.identifyBot(auth, signal);
        }).catch(() => undefined);
      }
    };
    this.setState("connecting");
    try {
      this.connection = this.transport.connect({
        ...auth, signal, agent: this.account.proxyAgent(signal), onState,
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

  private changed(bindings = false): void {
    this.events.emit(CHANNEL_STATE_CHANGED_EVENT, { accountId: this.account.accountId, state: this.state });
    if (bindings) this.bindings.emitChanged();
  }

  private findSender(openId: string) { return this.config.allowedSenders.find((row) => row.openId === openId); }
  private isPrivateChat(chatId: string) { return this.config.allowedSenders.some(sender => sender.privateChatId === chatId); }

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
    await this.saveConfig({
      allowedSenders: existing ? this.config.allowedSenders.map((row) => row.openId === openId ? sender : row)
        : [...this.config.allowedSenders, sender],
      bindings: this.bindings.withDefault(privateChatId),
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

  private remember({ messageId, eventId, chatId }: LarkInboundMessage): void {
    this.seenMessages.set(messageId, chatId);
    if (this.seenMessages.size > 500) this.seenMessages.delete(this.seenMessages.keys().next().value!);
    if (eventId) remember(this.seenEvents, eventId);
  }

  private async receive(message: LarkInboundMessage, signal: AbortSignal): Promise<void> {
    const { senderType, senderOpenId, chatType, chatId, messageId, eventId } = message;
    if (signal.aborted || chatType !== "p2p" || senderType !== "user" || !LARK_OPEN_ID_RE.test(senderOpenId)
      || !LARK_CHAT_ID_RE.test(chatId) || !LARK_MESSAGE_ID_RE.test(messageId)) return;
    if (this.seenMessages.has(messageId) || (eventId && this.seenEvents.has(eventId))) return;
    const text = message.messageType === "text" ? message.text?.trim() : undefined;
    const command = text?.match(PAIR_COMMAND);
    if (command) {
      const code = command[1];
      if (code && /^\d{6}$/.test(code)) await this.pair(message, code, signal);
      return;
    }

    const route = await this.withConfig(async () => {
      const sender = this.findSender(senderOpenId);
      if (signal.aborted || !sender) return;
      if (sender.privateChatId !== chatId) {
        await this.saveSender(senderOpenId, chatId);
        this.changed(true);
      }
      return { sender, binding: this.bindings.find(chatId), secretaryId: this.account.metadata.secretaryId };
    });
    if (!route || signal.aborted) return;
    this.remember(message);
    if (!route.binding) return;
    if (!this.hasBridge()) return this.notify(message, "主应用渠道桥接尚未就绪，消息暂未送达。", signal);
    try {
      const media = message.messageType !== "text"
        ? await this.api.messageMedia({ ...this.requireCredentials(signal), signal }, message) : undefined;
      const caption = text ?? media?.text?.trim();
      if (!caption && !media?.attachments.length && !media?.notices.length) {
        return this.notify(message, "此飞书/Lark 消息类型暂不支持转发，请在原渠道查看。", signal);
      }
      if (signal.aborted || !this.findSender(senderOpenId) || !this.bindings.matchesTarget(chatId, route.binding.target, route.secretaryId)) return;
      await this.callBridge("channelBridge.inbound", {
          accountId: this.account.accountId, externalChatId: chatId, externalMessageId: messageId, senderId: senderOpenId, senderName: route.sender.displayName,
        text: [caption, ...(media?.notices ?? [])].filter(Boolean).join('\n'),
        ...(media?.attachments.length && { attachments: media.attachments }), target: route.binding.target,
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
