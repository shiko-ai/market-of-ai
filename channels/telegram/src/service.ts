import { randomInt } from "node:crypto";
import {
  alreadyExists, CHANNEL_BINDINGS_CHANGED_EVENT, CHANNEL_STATE_CHANGED_EVENT, failedPrecondition,
  isVortexError, notFound, unavailable, VortexError, type ChannelConfigGetResponse, type PluginContext,
} from "@vortex-of-ai/ai-law-contracts";
import { SerialQueue, type PluginEventBus } from "@vortex-of-ai/ai-tide-core";
import {
  BOT_TOKEN_SECRET_KEY, CHANNEL_BRIDGE_CAPABILITY, CORE_VAULT_PLUGIN_ID, MAIN_APP_PLUGIN_ID, PLUGIN_ID, VAULT_CAPABILITY,
} from "./contract.js";
import { errorMessage, pollUpdates } from "./polling.js";
import type { TelegramStore } from "./store.js";
import type { TelegramApi, TelegramBot, TelegramSender, TelegramUpdate } from "./telegram-api.js";
import type {
  BindingUpsertInput,
  ChannelBinding,
  ChannelConnectionState,
  ChannelDeliverInput,
  ChannelDeliverResponse,
  ChannelStatusResponse,
  ConfigSaveInput,
  PairingSessionState,
  TelegramAllowedSender,
  TelegramConfig,
  TelegramTestResponse,
} from "./types.js";

const NODE_ID = "local";
const PAIRING_TTL_MS = 5 * 60_000;
const BRIDGE_NOT_READY = "主应用渠道桥接尚未就绪，消息暂未送达。";
const REJECTED_INBOUND_CODES = new Set(["NOT_FOUND", "INVALID_ARGUMENT", "FORBIDDEN", "FAILED_PRECONDITION"]);

function senderName(sender: TelegramSender): string | undefined {
  return [sender.first_name, sender.last_name].filter(Boolean).join(" ") || sender.username;
}

function defaultBinding(externalChatId: string): ChannelBinding {
  return { externalChatId, target: { kind: "secretary" }, groupNotifyMode: "user-only" };
}

export class TelegramService {
  private readonly configChanges = new SerialQueue();
  private readonly outbound = new SerialQueue();
  private deliverController = new AbortController();
  private state: ChannelConnectionState = "stopped";
  private lastError?: string;
  private bot?: TelegramBot;
  private pairing: PairingSessionState | null = null;
  private pairingFailures = 0;
  private controller?: AbortController;
  private polling = Promise.resolve();
  private disposed = false;

  constructor(
    private readonly context: PluginContext,
    private readonly events: PluginEventBus,
    private readonly store: TelegramStore,
    private readonly api: TelegramApi,
    private config: TelegramConfig,
  ) {}

  start(): void {
    if (this.disposed || this.deliverController.signal.aborted || !this.config.enabled || this.controller) return;
    const controller = new AbortController();
    this.controller = controller;
    this.polling = this.polling.then(() => this.poll(controller.signal)).finally(() => {
      if (this.controller === controller) this.controller = undefined;
    });
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.stopNetwork();
    return this.polling;
  }

  status(): ChannelStatusResponse {
    const username = this.bot?.username;
    return {
      state: this.state,
      accountLabel: username ? `@${username}` : this.bot?.first_name,
      lastError: this.lastError,
      bindings: this.config.bindings.map(({ externalChatId, target, groupNotifyMode }) => ({
        externalChatId, target: { ...target }, groupNotifyMode,
      })),
      nodeId: NODE_ID,
    };
  }

  configuration(): Promise<ChannelConfigGetResponse> {
    return this.withConfig(async () => ({
      ...this.status(), pluginId: PLUGIN_ID, displayName: "Telegram", enabled: this.config.enabled,
      fields: [{ key: "botToken", label: "Bot Token", kind: "secret", required: true, configured: await this.hasToken() }],
      authFlow: { mode: "token" }, actions: ["test"], bindings: this.config.bindings,
      pairing: {
        ...this.activePairing(),
        allowlist: this.config.allowedSenders.map(({ userId, displayName, username, pairedAt }) =>
          ({ senderId: userId, label: displayName ?? username, addedAt: pairedAt })),
      },
    }));
  }

  deliver(input: ChannelDeliverInput, { skipRouteCheck = false } = {}): Promise<ChannelDeliverResponse> {
    const signal = this.deliverController.signal;
    const chatId = input.externalChatId;
    const beforeSend = () => {
      if (signal.aborted) throw failedPrecondition("Telegram delivery was cancelled.");
      if (!skipRouteCheck && (!this.config.enabled || !this.findBinding(chatId)
        || (!chatId.startsWith("-") && !this.isAllowed(chatId)))) {
        throw failedPrecondition("Telegram delivery requires an enabled channel and an authorized binding.");
      }
    };
    return this.outbound.run(async () => {
      beforeSend();
      const token = await this.readToken();
      const externalMessageIds = await this.api.sendMessage(token, {
        chatId, text: input.text, replyToMessageId: input.replyToExternalId, signal, beforeSend,
      });
      return { delivered: true, externalMessageIds };
    });
  }

  saveConfiguration({ enabled, secrets }: ConfigSaveInput): Promise<void> {
    const token = secrets?.botToken;
    const resume = token !== undefined || enabled === false ? this.suspendNetwork() : () => this.start();
    return this.withConfig(async () => {
      try {
        if (token !== undefined) {
          if (token === null) await this.vault("secrets.delete", { key: BOT_TOKEN_SECRET_KEY });
          else await this.vault("secrets.set", { key: BOT_TOKEN_SECRET_KEY, value: token });
          this.bot = undefined;
          this.pairing = null;
        }
        if (enabled !== undefined) await this.saveConfig({ enabled });
      } catch (error) {
        throw new VortexError(isVortexError(error) ? error.code : "INTERNAL", errorMessage(error, token ?? undefined));
      } finally {
        this.changed();
      }
    }).finally(resume);
  }

  async revealSecret(key: 'botToken') {
    try { return { key, value: await this.readToken() }; }
    catch (error) {
      if (isVortexError(error) && error.code === "FAILED_PRECONDITION") throw notFound("尚未设置 Telegram Bot Token。");
      throw error;
    }
  }

  async testConnection(): Promise<TelegramTestResponse> {
    const signal = this.deliverController.signal;
    const token = await this.readToken();
    try {
      const bot = await this.api.getMe(token, signal);
      if (signal.aborted) throw failedPrecondition("Telegram connection test was cancelled.");
      this.bot = bot;
      this.lastError = undefined;
      this.changed();
      return { ok: true, botId: String(bot.id), botUsername: bot.username, botDisplayName: bot.first_name };
    } catch (error) {
      if (!signal.aborted) this.setState(this.state, errorMessage(error, token));
      throw error;
    }
  }

  startPairing(): Promise<PairingSessionState> {
    return this.configChanges.run(async () => {
      this.pairingFailures = 0;
      this.pairing = {
        code: String(randomInt(1_000_000)).padStart(6, "0"),
        expiresAt: new Date(Date.now() + PAIRING_TTL_MS).toISOString(),
      };
      this.changed();
      return this.pairing;
    });
  }

  addSender(userId: string, displayName?: string): Promise<void> {
    return this.withConfig(async () => {
      if (this.isAllowed(userId) && this.findBinding(userId)) return;
      const sender = { userId, displayName, pairedAt: new Date().toISOString() };
      this.changed(await this.saveSender(sender, userId));
    });
  }

  revokeSender(userId: string): Promise<void> {
    return this.withConfig(async () => {
      const allowedSenders = this.config.allowedSenders.filter((sender) => sender.userId !== userId);
      if (allowedSenders.length === this.config.allowedSenders.length) return;
      // A paired private chat uses the user ID. Revoke its push route as well.
      const bindings = this.config.bindings.filter((binding) => binding.externalChatId !== userId);
      const bindingsChanged = bindings.length !== this.config.bindings.length;
      await this.saveConfig({ allowedSenders, bindings });
      this.changed(bindingsChanged);
    });
  }

  setBindings(bindings: ChannelBinding[]): Promise<void> {
    return this.withConfig(async () => {
      await this.saveConfig({ bindings });
      this.changed(true);
    });
  }

  upsertBinding({ previousExternalChatId, binding }: BindingUpsertInput): Promise<void> {
    return this.withConfig(async () => {
      const chatId = previousExternalChatId ?? binding.externalChatId;
      const bindings = [...this.config.bindings];
      const index = bindings.findIndex((entry) => entry.externalChatId === chatId);
      if (chatId !== binding.externalChatId) {
        if (this.findBinding(binding.externalChatId)) throw alreadyExists("This Telegram chat already has a binding.");
        if (index < 0) throw notFound("The Telegram binding being edited no longer exists.");
      }
      if (index < 0) bindings.push(binding);
      else bindings[index] = binding;
      await this.saveConfig({ bindings });
      this.changed(true);
    });
  }

  removeBinding(chatId: string): Promise<void> {
    return this.withConfig(async () => {
      await this.saveConfig({ bindings: this.config.bindings.filter((entry) => entry.externalChatId !== chatId) });
      this.changed(true);
    });
  }

  private withConfig<T>(work: () => Promise<T> | T): Promise<T> {
    return this.configChanges.run(async () => work());
  }

  private async saveConfig(patch: Partial<TelegramConfig>): Promise<void> {
    this.config = await this.store.writeConfig({ ...this.config, ...patch });
  }

  private changed(bindingsChanged = false): void {
    this.events.emit(CHANNEL_STATE_CHANGED_EVENT, { state: this.state });
    if (bindingsChanged) this.events.emit(CHANNEL_BINDINGS_CHANGED_EVENT, { bindings: this.status().bindings });
  }

  private setState(state: ChannelConnectionState, lastError?: string): void {
    if (this.state === state && this.lastError === lastError) return;
    this.state = state;
    this.lastError = lastError;
    this.changed();
  }

  private stopNetwork(): void {
    this.controller?.abort();
    this.controller = undefined;
    this.deliverController.abort();
    this.state = "stopped";
    this.lastError = undefined;
  }

  private suspendNetwork(): () => void {
    this.stopNetwork();
    const paused = new AbortController();
    paused.abort();
    this.deliverController = paused;
    return () => {
      if (this.disposed || this.deliverController !== paused) return;
      this.deliverController = new AbortController();
      this.start();
    };
  }

  private vault<TResult>(method: string, params: Record<string, unknown>): Promise<TResult> {
    return this.context.host.callCapability(VAULT_CAPABILITY, method, params, { pluginId: CORE_VAULT_PLUGIN_ID });
  }

  private async hasToken(): Promise<boolean> {
    const entries = await this.vault<Array<{ configured: boolean }>>(
      "secrets.status", { keys: [BOT_TOKEN_SECRET_KEY] },
    );
    return entries[0]?.configured ?? false;
  }

  private readToken(): Promise<string> {
    return this.vault("secrets.readOwn", { key: BOT_TOKEN_SECRET_KEY });
  }

  private hasBridge(): boolean {
    return this.context.host.listCapabilityProviders(CHANNEL_BRIDGE_CAPABILITY)
      .some(({ pluginId }) => pluginId === MAIN_APP_PLUGIN_ID);
  }

  private callBridge<TResult>(method: string, params?: Record<string, unknown>): Promise<TResult> {
    return this.context.host.callCapability(CHANNEL_BRIDGE_CAPABILITY, method, params, { pluginId: MAIN_APP_PLUGIN_ID });
  }

  private poll(signal: AbortSignal): Promise<void> {
    return pollUpdates({
      api: this.api, store: this.store, signal,
      loadToken: async () => {
        if (!await this.hasToken() || signal.aborted) return;
        if (this.state === "stopped") this.setState("connecting");
        return this.readToken();
      },
      setBot: (bot) => { this.bot = bot; },
      setState: (state, reason) => this.setState(state, reason),
      handleUpdate: (token, update) => this.handleUpdate(token, update, signal),
      onSkipped: async (token, update) => {
        this.context.logger.warn("Telegram 更新 " + update.update_id + " 连续失败，已跳过。");
        if (update.message) {
          await this.notify(token, String(update.message.chat.id), "主应用暂时不可用，该消息已跳过，请稍后重发。", signal);
        }
      },
    });
  }

  private activePairing(): PairingSessionState | null {
    if (this.pairing && Date.parse(this.pairing.expiresAt) <= Date.now()) this.pairing = null;
    return this.pairing;
  }

  private isAllowed(userId: string): boolean {
    return this.config.allowedSenders.some((sender) => sender.userId === userId);
  }

  private findBinding(chatId: string): ChannelBinding | undefined {
    return this.config.bindings.find((binding) => binding.externalChatId === chatId);
  }

  private async saveSender(sender: TelegramAllowedSender, chatId: string): Promise<boolean> {
    const bindingAdded = !this.findBinding(chatId);
    const allowedSenders = this.isAllowed(sender.userId)
      ? this.config.allowedSenders
      : [...this.config.allowedSenders, sender];
    const bindings = bindingAdded ? [...this.config.bindings, defaultBinding(chatId)] : this.config.bindings;
    await this.saveConfig({ allowedSenders, bindings });
    return bindingAdded;
  }

  private acceptPairing(code: string, sender: TelegramSender, chatId: string, signal: AbortSignal): Promise<boolean> {
    return this.withConfig(async () => {
      signal.throwIfAborted();
      const pairing = this.activePairing();
      if (!pairing) return false;
      if (pairing.code !== code) {
        this.pairingFailures += 1;
        if (this.pairingFailures === 3) {
          this.pairing = null;
          this.changed();
        }
        return false;
      }
      const bindingAdded = await this.saveSender({
        userId: String(sender.id),
        username: sender.username,
        displayName: senderName(sender),
        pairedAt: new Date().toISOString(),
      }, chatId);
      this.pairing = null;
      this.changed(bindingAdded);
      return true;
    });
  }

  private async handleUpdate(token: string, update: TelegramUpdate, signal: AbortSignal): Promise<void> {
    const message = update.message;
    const sender = message?.from;
    if (!message || !sender || !Number.isSafeInteger(sender.id) || sender.id <= 0) return;
    const chatId = String(message.chat.id);
    const text = message.text?.trim();
    if (text && /^\/pair(?:\s|$)/.test(text)) {
      const code = text.slice("/pair".length).trim();
      if (message.chat.type === "private" && code && await this.acceptPairing(code, sender, chatId, signal)) {
        await this.notify(token, chatId, "配对成功，可以发送消息了。", signal);
      }
      return;
    }

    const senderId = String(sender.id);
    const target = this.findBinding(chatId)?.target;
    if (signal.aborted || !this.isAllowed(senderId) || !target) return;
    if (!message.text) {
      await this.notify(token, chatId, "当前版本仅支持纯文本消息。", signal);
      return;
    }
    if (!this.hasBridge()) {
      await this.notify(token, chatId, BRIDGE_NOT_READY, signal);
      return;
    }
    try {
      await this.callBridge("channelBridge.inbound", {
        externalChatId: chatId,
        externalMessageId: String(message.message_id),
        senderId,
        senderName: senderName(sender),
        text: message.text,
        target,
      });
    } catch (error) {
      if (isVortexError(error) && error.code === "ALREADY_EXISTS") return;
      const reason = errorMessage(error, token);
      if (!isVortexError(error) || !REJECTED_INBOUND_CODES.has(error.code)) throw unavailable(reason);
      this.context.logger.warn(reason);
      await this.notify(token, chatId, "当前绑定的目标不可用，请在 Shiko 中检查路由绑定。", signal);
    }
  }

  private async notify(token: string, chatId: string, text: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    try {
      await this.api.sendMessage(token, { chatId, text, signal });
    } catch (error) {
      if (!signal.aborted) this.context.logger.warn(errorMessage(error, token));
    }
  }
}
