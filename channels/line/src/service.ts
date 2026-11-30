import { PERMANENT_BRIDGE_ERRORS, type ChannelAccount, type ProviderConfiguration } from "@shiko-ai/channel-shared";
import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  alreadyExists, CHANNEL_STATE_CHANGED_EVENT, failedPrecondition, isVortexError, notFound,
  type PluginContext,
} from "@vortex-of-ai/ai-law-contracts";
import { SerialQueue, type PluginEventBus } from "@vortex-of-ai/ai-tide-core";
import { CHANNEL_BINDINGS_CHANGED_EVENT, CHANNEL_BRIDGE_CAPABILITY, MAIN_APP_PLUGIN_ID, PLUGIN_ID } from "./contract.js";
import { LineApi, redactSecrets, type LineAuthorization, type LineBot, type LineCredentials } from "./line-api.js";
import { LineStore } from "./store.js";
import type {
  BindingUpsertInput, ChannelBinding, ChannelConnectionState, ChannelDeliverInput,
  ChannelDeliverResponse, ConfigSaveInput, LineConfig,
  LineTestResponse, LineWebhookSyncResponse, PairingSessionState,
} from "./types.js";
import { startWebhook, webhookUrl, type LineMessage } from "./webhook-server.js";

const NODE_ID = "local";
const PAIRING_TTL_MS = 10 * 60_000;

function trimRecent(entries: Set<string> | Map<string, unknown>): void {
  if (entries.size > 500) entries.delete(entries.keys().next().value!);
}

function defaultBinding(externalChatId: string): ChannelBinding {
  return { externalChatId, target: { kind: "secretary" } };
}

function listenerChanged(before: LineConfig, after: LineConfig): boolean {
  return (before.enabled && !after.enabled)
    || before.webhook.port !== after.webhook.port || before.webhook.path !== after.webhook.path;
}

export class LineService {
  private readonly configChanges = new SerialQueue();
  private readonly inbound = new SerialQueue();
  private readonly outbound = new SerialQueue();
  private readonly seenEvents = new Set<string>();
  private readonly seenMessages = new Set<string>();
  private readonly quotes = new Map<string, { chatId: string; token: string }>();
  private readonly store: LineStore;
  private get config() { return this.account.config; }
  private credentials?: LineCredentials;
  private activity = new AbortController();
  private server?: ReturnType<typeof startWebhook>;
  private listenBlocked = false;
  private disposed = false;
  private state: ChannelConnectionState = "stopped";
  private lastError?: string;
  private bot?: LineBot;
  private pairing?: { session: PairingSessionState; failures: number };

  constructor(
    private readonly context: PluginContext,
    private readonly events: PluginEventBus,
    private readonly account: ChannelAccount<LineConfig>,
    private readonly api: LineApi,
    private readonly webhookPort?: number,
  ) {
    this.store = new LineStore(account.vault);
  }

  async start(): Promise<void> {
    // Keep the settings RPC available so the user can retry an initial config or Vault read.
    await this.withConfig(() => undefined).catch(() => undefined);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
    await this.configChanges.run(async () => undefined);
  }

  status() {
    return { state: this.state, accountLabel: this.bot?.displayName, lastError: this.lastError };
  }

  configuration(): Promise<ProviderConfiguration> {
    return this.withConfig(() => {
      const { enabled, webhook, bindings, allowedSenders } = this.config;
      const port = this.webhookPort ?? webhook.port;
      const listenUrl = this.server?.url ?? (port ? webhookUrl(port, webhook.path) : undefined);
      return {
        pluginId: PLUGIN_ID, displayName: "LINE", enabled, state: this.state, accountLabel: this.bot?.displayName,
        lastError: this.lastError, nodeId: NODE_ID, bindings, authFlow: { mode: "webhook" }, actions: ["test", "webhookSync"],
        fields: [
          { key: "accessToken", label: "Channel Access Token", kind: "secret", required: true, configured: Boolean(this.credentials?.accessToken) },
          { key: "channelSecret", label: "Channel Secret", kind: "secret", required: true, configured: Boolean(this.credentials?.channelSecret) },
          { key: "webhookPort", label: "Webhook 端口", kind: "number", value: webhook.port || undefined,
            ...(webhook.port === 0 ? { placeholder: "自动分配" } : {}) },
          { key: "webhookPath", label: "Webhook 路径", kind: "text", value: webhook.path },
          { key: "webhookPublicUrl", label: "公网 Webhook 地址", kind: "text", value: webhook.publicUrl },
          { key: "listenUrl", label: "本地监听地址", kind: "text", value: listenUrl, readOnly: true },
        ],
        pairing: {
          ...this.activePairing()?.session, allowlist: allowedSenders.map(({ userId, displayName, pairedAt }) =>
            ({ senderId: userId, label: displayName, addedAt: pairedAt })),
        },
      };
    });
  }

  saveConfiguration({ enabled, fields, secrets = {} }: ConfigSaveInput): Promise<void> {
    return this.withConfig(async () => {
      const {
        webhookPort: port = this.config.webhook.port, webhookPath: path = this.config.webhook.path,
        webhookPublicUrl: publicUrl = this.config.webhook.publicUrl,
      } = fields ?? {};
      const next = { ...this.config, enabled: enabled ?? this.config.enabled, webhook: { port, path, publicUrl: publicUrl || undefined } };
      const rotate = secrets.accessToken !== undefined || secrets.channelSecret !== undefined;
      if (rotate || listenerChanged(this.config, next)) await this.stop();
      try {
        if (rotate) {
          this.credentials = undefined;
          this.bot = undefined;
          this.pairing = undefined;
          this.quotes.clear();
          this.seenEvents.clear();
          this.seenMessages.clear();
          this.credentials = await this.store.writeCredentials(secrets);
        }
        if (enabled !== undefined || fields) await this.account.saveConfig(next);
      } finally {
        this.changed();
      }
    });
  }

  async revealSecret(key: keyof LineCredentials) {
    const value = await this.store.readCredential(key);
    if (value === undefined) throw notFound("尚未设置此 LINE 凭据。");
    return { key, value };
  }

  async testConnection(): Promise<LineTestResponse> {
    const signal = this.activity.signal;
    const auth = await this.withConfig(() => this.authorize(signal));
    const [bot, webhook] = await Promise.all([this.api.getBotInfo(auth), this.api.getWebhookEndpoint(auth)]).catch((error) => {
      if (!signal.aborted && this.state !== "error" && isVortexError(error)) this.setState(this.state, error.message);
      throw error;
    });
    this.authorize(signal);
    this.bot = bot;
    if (this.state !== "error") this.lastError = undefined;
    this.changed();
    return {
      ok: true, botUserId: bot.userId, botBasicId: bot.basicId, botDisplayName: bot.displayName,
      webhookEndpoint: webhook.endpoint, webhookActive: webhook.active,
    };
  }

  syncWebhook(inputEndpoint?: string): Promise<LineWebhookSyncResponse> {
    const signal = this.activity.signal;
    return this.outbound.run(async () => {
      const { endpoint, auth } = await this.withConfig(() => {
        const endpoint = inputEndpoint ?? this.config.webhook.publicUrl;
        if (!endpoint) throw failedPrecondition("请先填写公网 HTTPS Webhook 地址。");
        return { endpoint, auth: this.authorize(signal) };
      });
      await this.api.setWebhookEndpoint(auth, endpoint);
      await this.withConfig(async () => {
        this.authorize(signal);
        if (endpoint === this.config.webhook.publicUrl) return;
        await this.saveConfig({ webhook: { ...this.config.webhook, publicUrl: endpoint } });
        this.changed();
      });
      const { success, statusCode, reason, detail } = await this.api.testWebhookEndpoint(auth, endpoint);
      return { ok: true, endpoint, verified: success, statusCode, reason, detail };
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

  addSender(userId: string, displayName?: string): Promise<void> {
    return this.withConfig(async () => {
      if (this.findSender(userId) && this.findBinding(userId)) return;
      await this.saveSender(userId, displayName);
      this.changed(true);
    });
  }

  revokeSender(userId: string): Promise<void> {
    return this.withConfig(async () => {
      if (!this.findSender(userId)) return;
      const bindings = this.config.bindings.filter((binding) => binding.externalChatId !== userId);
      const bindingsChanged = bindings.length !== this.config.bindings.length;
      await this.saveConfig({ allowedSenders: this.config.allowedSenders.filter((sender) => sender.userId !== userId), bindings });
      this.changed(bindingsChanged);
    });
  }

  setBindings(bindings: ChannelBinding[]): Promise<void> {
    return this.updateBindings(() => bindings);
  }

  upsertBinding({ binding, previousExternalChatId }: BindingUpsertInput): Promise<void> {
    return this.updateBindings((bindings) => {
      const index = bindings.findIndex((row) => row.externalChatId === (previousExternalChatId ?? binding.externalChatId));
      if (previousExternalChatId !== undefined && index < 0) throw notFound("正在编辑的 LINE 绑定已不存在。");
      if (previousExternalChatId && previousExternalChatId !== binding.externalChatId && this.findBinding(binding.externalChatId)) {
        throw alreadyExists("此 LINE 会话已有绑定。");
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
    const { externalChatId, text, replyToExternalId } = input;
    const prepare = () => this.withConfig(() => {
      if (!skipRouteCheck && (!this.config.enabled || !this.findBinding(externalChatId)
        || (externalChatId.startsWith("U") && !this.findSender(externalChatId)))) {
        throw failedPrecondition("发送需要已启用的 LINE 渠道及已授权的路由绑定。");
      }
      return this.authorize(signal);
    });
    return this.outbound.run(async () => {
      const auth = await prepare();
      const quote = replyToExternalId ? this.quotes.get(replyToExternalId) : undefined;
      const externalMessageIds = await this.api.pushText(auth, externalChatId, text,
        quote?.chatId === externalChatId ? quote.token : undefined, async () => { await prepare(); });
      return { delivered: true, externalMessageIds };
    });
  }

  private withConfig<T>(work: () => T | Promise<T>): Promise<T> {
    return this.configChanges.run(async () => {
      if (this.disposed) throw failedPrecondition("LINE 渠道已卸载。");
      this.credentials ??= await this.store.readCredentials();
      try {
        return await work();
      } finally {
        this.listen();
      }
    });
  }

  private async saveConfig(patch: Partial<LineConfig>): Promise<void> {
    await this.account.saveConfig({ ...this.config, ...patch });
  }

  private updateBindings(update: (bindings: ChannelBinding[]) => ChannelBinding[]): Promise<void> {
    return this.withConfig(async () => {
      await this.saveConfig({ bindings: update([...this.config.bindings]) });
      this.changed(true);
    });
  }

  private listen(retries = 0): void {
    if (this.disposed || this.server || this.listenBlocked || !this.config.enabled
      || !this.credentials?.accessToken || !this.credentials.channelSecret) return;
    const { port, path } = this.config.webhook;
    const signal = this.activity.signal;
    this.setState("connecting");
    const server = startWebhook({
      port: this.webhookPort ?? port, path, secret: this.credentials.channelSecret,
      onState: (state, reason, code) => {
        if (signal.aborted) return;
        if (code === "EADDRINUSE") {
          this.server = undefined;
          this.listenBlocked = true;
          if (retries < 10) {
            void delay(1_000, undefined, { signal, ref: false }).then(() => {
              if (signal.aborted) return;
              this.listenBlocked = false;
              this.listen(retries + 1);
            }, () => {});
          }
        }
        if (state === "connected" && this.webhookPort === undefined && port === 0) {
          const assignedPort = server.port;
          void this.configChanges.run(async () => {
            if (signal.aborted) return;
            try {
              await this.saveConfig({ webhook: { ...this.config.webhook, port: assignedPort } });
              if (!signal.aborted) this.setState("connected");
            } catch (error) {
              if (signal.aborted) return;
              await this.stop();
              this.setState("error", redactSecrets(String(error), this.credentials ?? {}));
            }
          });
          return;
        }
        this.setState(state, reason && redactSecrets(reason, this.credentials ?? {}));
      },
      onMessage: (event) => {
        if (signal.aborted) return;
        void this.inbound.run(() => this.receive(event, signal)).catch(() => {
          if (!signal.aborted) this.context.logger.warn("LINE 入站消息处理失败。");
        });
      },
    });
    this.server = server;
  }

  private async stop(): Promise<void> {
    this.activity.abort();
    this.activity = new AbortController();
    await this.server?.close();
    this.server = undefined;
    this.listenBlocked = false;
    this.setState("stopped");
  }

  private setState(state: ChannelConnectionState, lastError?: string): void {
    if (state === this.state && lastError === this.lastError) return;
    this.state = state;
    this.lastError = lastError;
    this.changed();
  }

  private changed(bindings = false): void {
    this.events.emit(CHANNEL_STATE_CHANGED_EVENT, { accountId: this.account.accountId, state: this.state });
    if (bindings) this.events.emit(CHANNEL_BINDINGS_CHANGED_EVENT, { accountId: this.account.accountId, bindings: this.config.bindings });
  }

  private authorize(signal: AbortSignal): LineAuthorization {
    if (signal.aborted || this.disposed) throw failedPrecondition("LINE 请求已取消。");
    const { accessToken, channelSecret } = this.credentials ?? {};
    if (!accessToken) throw failedPrecondition("请先在 Vault 中配置 LINE Channel Access Token。");
    return { accessToken, channelSecret, signal };
  }

  private findSender(userId: string) { return this.config.allowedSenders.find((sender) => sender.userId === userId); }
  private findBinding(chatId: string) { return this.config.bindings.find((binding) => binding.externalChatId === chatId); }

  private activePairing() {
    if (this.pairing && Date.parse(this.pairing.session.expiresAt) <= Date.now()) this.pairing = undefined;
    return this.pairing;
  }

  private async saveSender(userId: string, displayName?: string): Promise<void> {
    const sender = { userId, displayName, pairedAt: new Date().toISOString() };
    await this.saveConfig({
      allowedSenders: this.findSender(userId) ? this.config.allowedSenders : [...this.config.allowedSenders, sender],
      bindings: this.findBinding(userId) ? this.config.bindings : [...this.config.bindings, defaultBinding(userId)],
    });
  }

  private async pair(event: LineMessage, code: string, signal: AbortSignal): Promise<void> {
    const { userId } = event.source;
    const attempt = await this.withConfig(() => {
      const pairing = this.activePairing();
      if (signal.aborted || !pairing || this.findSender(userId)) return;
      this.remember(event);
      if (pairing.session.code === code) return { pairing, auth: this.authorize(signal) };
      if (++pairing.failures === 3) {
        this.pairing = undefined;
        this.changed();
      }
    });
    if (!attempt) return;
    const name = await this.api.getUserProfile(attempt.auth, userId).catch(() => undefined);
    const paired = await this.withConfig(async () => {
      if (signal.aborted || this.activePairing() !== attempt.pairing) return false;
      await this.saveSender(userId, name || undefined);
      this.pairing = undefined;
      this.changed(true);
      return true;
    });
    if (paired) this.notify(event, userId, "配对成功，可以发送消息了。", signal);
  }

  private async receive(event: LineMessage, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    const { source, message, webhookEventId } = event;
    if (this.seenMessages.has(message.id) || (webhookEventId && this.seenEvents.has(webhookEventId))) return;
    const text = message.type === "text" ? message.text?.trim() : undefined;
    const command = text?.match(/^\/pair(?:\s+(.*))?$/s);
    if (command) {
      const code = command[1];
      if (source.type === "user" && code && /^\d{6}$/.test(code)) await this.pair(event, code, signal);
      return;
    }

    const { userId } = source;
    const chatId = source.type === "group" ? source.groupId : source.type === "room" ? source.roomId : userId;
    const route = await this.withConfig(() => {
      const sender = this.findSender(userId);
      if (signal.aborted || !sender) return;
      return { sender, binding: this.findBinding(chatId) };
    });
    if (!route || signal.aborted) return;
    this.remember(event);
    if (!route.binding) return;
    if (!text) return this.notify(event, chatId, "当前版本仅支持纯文本消息。", signal);
    if (message.quoteToken) {
      this.quotes.set(message.id, { chatId, token: message.quoteToken });
      trimRecent(this.quotes);
    }
    if (!this.hasBridge()) return this.notify(event, chatId, "主应用渠道桥接尚未就绪，消息暂未送达。", signal);
    try {
      await this.callBridge("channelBridge.inbound", {
          accountId: this.account.accountId, externalChatId: chatId, externalMessageId: message.id, senderId: userId, senderName: route.sender.displayName,
        text, target: route.binding.target,
      });
    } catch (error) {
      const code = isVortexError(error) ? error.code : "INTERNAL";
      if (code === "ALREADY_EXISTS") return;
      this.notify(event, chatId, PERMANENT_BRIDGE_ERRORS.has(code)
        ? "当前绑定的目标不可用，请在 Shiko 中检查路由绑定。" : "主应用暂时不可用，请稍后重试。", signal);
    }
  }

  private remember({ message, webhookEventId }: LineMessage): void {
    this.seenMessages.add(message.id);
    trimRecent(this.seenMessages);
    if (webhookEventId) {
      this.seenEvents.add(webhookEventId);
      trimRecent(this.seenEvents);
    }
  }

  private notify(event: LineMessage, chatId: string, text: string, signal: AbortSignal): void {
    void this.outbound.run(async () => {
      const auth = await this.withConfig(() => {
        if (!signal.aborted && this.findSender(event.source.userId)) return this.authorize(signal);
      });
      if (!auth) return;
      if (event.replyToken) {
        try {
          await this.api.replyText(auth, event.replyToken, text);
          return;
        } catch {
          if (signal.aborted) return;
        }
      }
      await this.api.pushText(auth, chatId, text);
    }).catch(() => { if (!signal.aborted) this.context.logger.warn("LINE 提示消息暂未送达。"); });
  }

  private hasBridge(): boolean {
    return this.context.host.listCapabilityProviders(CHANNEL_BRIDGE_CAPABILITY)
      .some(({ pluginId }) => pluginId === MAIN_APP_PLUGIN_ID);
  }

  private callBridge<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    return this.context.host.callCapability(CHANNEL_BRIDGE_CAPABILITY, method, params, { pluginId: MAIN_APP_PLUGIN_ID });
  }

}
