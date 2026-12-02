import { PERMANENT_BRIDGE_ERRORS, type ChannelAccount, type ProviderConfiguration } from "@shiko-ai/channel-shared";
import { randomInt } from "node:crypto";
import {
  alreadyExists, CHANNEL_STATE_CHANGED_EVENT, failedPrecondition, isVortexError, notFound, unavailable, VortexError,
  type PluginContext,
} from "@vortex-of-ai/ai-law-contracts";
import { SerialQueue, type PluginEventBus } from "@vortex-of-ai/ai-tide-core";
import { AUTH_RELINK_NOTICE, WhatsAppAuthStore } from "./auth-store.js";
import { WhatsAppConnection } from "./connection.js";
import { CHANNEL_BINDINGS_CHANGED_EVENT, CHANNEL_BRIDGE_CAPABILITY, MAIN_APP_PLUGIN_ID, PLUGIN_ID } from "./contract.js";
import { abortable, splitText, type WhatsAppMessage, type WhatsAppTransport } from "./transport.js";
import {
  jidToPhoneLabel, normalizeWhatsAppJid, WHATSAPP_USER_JID_RE,
  type BindingUpsertInput, type ChannelBinding, type ChannelDeliverInput,
  type ChannelDeliverResponse, type ConfigSaveInput, type PairingSessionState,
  type WhatsAppAllowedSender, type WhatsAppConfig,
} from "./types.js";

const NODE_ID = "local";
const PAIRING_TTL = 5 * 60_000;
const RECENT_ID_LIMIT = 500;

function remember(ids: Set<string>, id: string): void {
  if (ids.has(id)) return;
  ids.add(id);
  if (ids.size > RECENT_ID_LIMIT) ids.delete(ids.values().next().value!);
}

function defaultBinding(externalChatId: string): ChannelBinding {
  return { externalChatId, target: { kind: "secretary" } };
}

export class WhatsAppService {
  private readonly configChanges = new SerialQueue();
  private readonly outbound = new SerialQueue();
  private readonly receivedIds = new Set<string>();
  private readonly sentMessageIds = new Set<string>();
  private readonly auth: WhatsAppAuthStore;
  private readonly connection: WhatsAppConnection;
  private get config() { return this.account.config; }
  private disposed = false;
  private restored = false;
  private pendingStops = 0;
  private pairing: PairingSessionState | null = null;
  private pairingFailures = 0;

  constructor(
    private readonly context: PluginContext,
    private readonly events: PluginEventBus,
    private readonly account: ChannelAccount<WhatsAppConfig>,
    transport: WhatsAppTransport,
  ) {
    this.auth = new WhatsAppAuthStore(account);
    this.connection = new WhatsAppConnection(transport, this.auth, {
      enabled: () => this.config.enabled && this.pendingStops === 0,
      changed: () => this.changed(),
      linked: (jid, signal) => this.confirmLink(jid, signal),
      message: (message, signal) => this.inbound(message, signal),
    });
  }

  start(): void {
    // A broken config must remain readable as an RPC error so the UI can retry.
    void this.withConfig(() => undefined).catch(() => undefined);
  }

  egressChanged(): Promise<void> {
    return this.withConfig(async () => {
      await this.connection.stop();
      this.connection.resume();
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.connection.dispose();
    await this.configChanges.run(async () => undefined);
    await this.auth.drain();
  }

  status() {
    return { state: this.connection.state, accountLabel: this.accountLabel(), lastError: this.lastError() };
  }

  configuration(): Promise<ProviderConfiguration> {
    return this.withConfig(() => {
      const { accountJid, linkChallenge, state } = this.connection;
      return {
        pluginId: PLUGIN_ID, displayName: "WhatsApp", enabled: this.config.enabled,
        accountLabel: this.accountLabel(), state, lastError: this.lastError(), nodeId: NODE_ID,
        fields: [{ key: "selfChatEnabled", label: "允许与自己聊天", kind: "boolean", value: this.config.selfChatEnabled }],
        authFlow: linkChallenge?.kind === "code"
          ? { mode: "code", pairingCode: linkChallenge.pairingCode, status: "等待输入配对码" }
          : { mode: "qr", qr: linkChallenge?.qrMatrix, status: linkChallenge ? "等待扫码" : undefined },
        actions: accountJid ? ["logout"] : ["startQr", "startCode"], bindings: this.config.bindings,
        pairing: {
          ...this.activePairing(), allowlist: this.config.allowedSenders.map(({ jid, displayName, pairedAt }) =>
            ({ senderId: jid, label: displayName, addedAt: pairedAt })),
        },
      };
    });
  }

  saveConfiguration({ enabled, fields }: ConfigSaveInput): Promise<void> {
    const stopping = enabled === false;
    if (stopping) {
      this.pendingStops += 1;
      void this.connection.stop();
    }
    return this.withConfig(async () => {
      const jid = this.connection.accountJid;
      const selfBinding = fields?.selfChatEnabled === true && !this.config.selfChatEnabled && jid && !this.findBinding(jid)
        ? defaultBinding(jid) : undefined;
      await this.saveConfig({ ...fields, enabled: enabled ?? this.config.enabled,
        ...(selfBinding ? { bindings: [...this.config.bindings, selfBinding] } : {}) });
      this.changed(Boolean(selfBinding));
    }).finally(() => {
      if (stopping) this.pendingStops -= 1;
      this.connection.resume();
    });
  }

  startQr(): Promise<void> {
    return this.startLink({ kind: "qr" });
  }

  startCode(phoneNumber: string): Promise<void> {
    return this.startLink({ kind: "code", phoneNumber });
  }

  private async startLink(request: Parameters<WhatsAppConnection["link"]>[0]): Promise<void> {
    const { linking } = await this.withConfig(async () => {
      if (this.pendingStops) throw failedPrecondition("渠道已停用，已取消获取关联信息。");
      if (this.connection.accountJid) throw failedPrecondition("请先登出当前设备，再重新关联。");
      void this.connection.stop();
      const signal = this.connection.signal;
      await this.auth.clear();
      signal.throwIfAborted();
      return { linking: this.connection.link(request) };
    });
    await linking;
  }

  private confirmLink(jid: string, signal: AbortSignal): Promise<void> {
    return this.configChanges.run(async () => {
      if (this.disposed || signal.aborted) return;
      const addBinding = this.config.selfChatEnabled && !this.findBinding(jid);
      if (this.config.enabled && !addBinding) return;
      await this.saveConfig({
        enabled: true,
        ...(addBinding ? { bindings: [...this.config.bindings, defaultBinding(jid)] } : {}),
      });
      if (this.disposed) return;
      this.changed(addBinding);
      this.connection.resume();
    });
  }

  logout(): Promise<void> {
    this.restored = true;
    const closing = this.connection.stop(true);
    return this.configChanges.run(async () => {
      this.pairing = null;
      this.receivedIds.clear();
      this.sentMessageIds.clear();
      await Promise.all([closing, this.auth.clear()]);
      this.changed();
    });
  }

  startPairing(): Promise<PairingSessionState> {
    return this.withConfig(() => {
      this.pairingFailures = 0;
      this.pairing = {
        code: String(randomInt(1_000_000)).padStart(6, "0"),
        expiresAt: new Date(Date.now() + PAIRING_TTL).toISOString(),
      };
      this.changed();
      return this.pairing;
    });
  }

  addSender(jid: string, displayName?: string): Promise<void> {
    return this.withConfig(async () => {
      if (this.isAllowed(jid) && this.findBinding(jid)) return;
      this.changed(await this.saveSender(jid, displayName));
    });
  }

  revokeSender(jid: string): Promise<void> {
    return this.withConfig(async () => {
      if (!this.isAllowed(jid)) return;
      const bindings = this.isSelf(jid) ? this.config.bindings
        : this.config.bindings.filter((binding) => binding.externalChatId !== jid);
      const changed = bindings.length !== this.config.bindings.length;
      await this.saveConfig({ allowedSenders: this.config.allowedSenders.filter((sender) => sender.jid !== jid), bindings });
      this.changed(changed);
    });
  }

  setBindings(bindings: ChannelBinding[]): Promise<void> {
    return this.withConfig(async () => {
      await this.saveConfig({ bindings });
      this.changed(true);
    });
  }

  upsertBinding({ binding, previousExternalChatId }: BindingUpsertInput): Promise<void> {
    return this.withConfig(async () => {
      const id = previousExternalChatId ?? binding.externalChatId;
      const bindings = [...this.config.bindings];
      const index = bindings.findIndex((row) => row.externalChatId === id);
      if (id !== binding.externalChatId) {
        if (this.findBinding(binding.externalChatId)) throw alreadyExists("该 WhatsApp 私聊已有绑定。");
        if (index < 0) throw notFound("正在编辑的 WhatsApp 绑定已不存在。");
      }
      if (index < 0) bindings.push(binding);
      else bindings[index] = binding;
      await this.saveConfig({ bindings });
      this.changed(true);
    });
  }

  removeBinding(externalChatId: string): Promise<void> {
    return this.withConfig(async () => {
      await this.saveConfig({ bindings: this.config.bindings.filter((row) => row.externalChatId !== externalChatId) });
      this.changed(true);
    });
  }

  deliver(
    input: ChannelDeliverInput, { skipRouteCheck = false, notice = false } = {},
  ): Promise<ChannelDeliverResponse> {
    const signal = this.connection.signal;
    const jid = input.externalChatId;
    const beforeSend = (active: AbortSignal) => {
      active.throwIfAborted();
      if (skipRouteCheck) return;
      if (!this.config.enabled || this.pendingStops || (!this.isAllowed(jid) && !this.isSelf(jid))
        || (!notice && !this.findBinding(jid))) {
        throw failedPrecondition("发送需要已启用的 WhatsApp 渠道及已授权的私聊路由。");
      }
    };
    return this.outbound.run(async () => {
      const externalMessageIds: string[] = [];
      try {
        await this.withConfig(() => beforeSend(signal));
        await this.connection.useSession(skipRouteCheck, signal, async (session, active) => {
          for (const part of splitText(input.text)) {
            await this.withConfig(() => beforeSend(active));
            active.throwIfAborted();
            const id = await abortable(session.sendText(jid, part, input.replyToExternalId, {
              signal: active,
              onMessageId: (messageId) => remember(this.sentMessageIds, messageId),
            }), active);
            remember(this.sentMessageIds, id);
            externalMessageIds.push(id);
          }
        });
        return { delivered: true, externalMessageIds };
      } catch (error) {
        const cause = isVortexError(error) ? error : unavailable("WhatsApp 消息暂未送达。");
        if (externalMessageIds.length) {
          throw new VortexError(cause.code, cause.message, { deliveredExternalMessageIds: externalMessageIds });
        }
        throw cause;
      }
    });
  }

  private withConfig<T>(work: () => Promise<T> | T): Promise<T> {
    return this.configChanges.run(async () => {
      if (this.disposed) throw failedPrecondition("WhatsApp 渠道账号已停止。");
      if (!this.restored) {
        const signal = this.connection.signal;
        const jid = await this.auth.readLinkedAccount();
        if (!signal.aborted) {
          this.connection.accountJid = jid ? normalizeWhatsAppJid(jid) ?? undefined : undefined;
          this.restored = true;
          this.connection.resume();
        }
      }
      return work();
    });
  }

  private async saveConfig(patch: Partial<WhatsAppConfig>): Promise<void> {
    await this.account.saveConfig({ ...this.config, ...patch });
  }

  private changed(bindings = false): void {
    this.events.emit(CHANNEL_STATE_CHANGED_EVENT, { accountId: this.account.accountId, state: this.connection.state });
    if (bindings) this.events.emit(CHANNEL_BINDINGS_CHANGED_EVENT, { accountId: this.account.accountId, bindings: this.config.bindings });
  }

  private accountLabel(): string | undefined {
    const jid = this.connection.accountJid;
    return jid ? jidToPhoneLabel(jid) : undefined;
  }

  private lastError(): string | undefined {
    return this.connection.lastError ?? (this.auth.relinkRequired ? AUTH_RELINK_NOTICE : undefined);
  }

  private activePairing(): PairingSessionState | null {
    if (this.pairing && Date.parse(this.pairing.expiresAt) <= Date.now()) this.pairing = null;
    return this.pairing;
  }

  private isSelf(jid: string): boolean {
    return this.config.selfChatEnabled && jid === this.connection.accountJid;
  }

  private isAllowed(jid: string): boolean {
    return this.config.allowedSenders.some((row) => row.jid === jid);
  }

  private findBinding(jid: string): ChannelBinding | undefined {
    return this.config.bindings.find((row) => row.externalChatId === jid);
  }

  private async saveSender(jid: string, displayName?: string): Promise<boolean> {
    const sender: WhatsAppAllowedSender = { jid, displayName, pairedAt: new Date().toISOString() };
    const addBinding = !this.findBinding(jid);
    await this.saveConfig({
      allowedSenders: this.isAllowed(jid) ? this.config.allowedSenders : [...this.config.allowedSenders, sender],
      bindings: addBinding ? [...this.config.bindings, defaultBinding(jid)] : this.config.bindings,
    });
    return addBinding;
  }

  private async inbound(message: WhatsAppMessage, signal: AbortSignal): Promise<void> {
    const { chatJid, senderJid, messageId, fromMe, text, senderName } = message;
    if (signal.aborted || !messageId || !WHATSAPP_USER_JID_RE.test(chatJid) || senderJid !== chatJid) return;
    const key = chatJid + "\0" + messageId;
    const action = await this.withConfig(async () => {
      if (signal.aborted || !this.config.enabled || this.connection.state !== "connected" || this.receivedIds.has(key)) return;
      if (fromMe && (!this.isSelf(chatJid) || this.sentMessageIds.has(messageId))) return;
      const body = text?.trim();
      if (body && /^\/pair(?:\s|$)/.test(body)) {
        const code = body.slice("/pair".length).trim();
        if (fromMe || this.isAllowed(senderJid) || !code) return;
        const pairing = this.activePairing();
        if (!pairing) return;
        if (pairing.code !== code) {
          remember(this.receivedIds, key);
          this.pairingFailures += 1;
          if (this.pairingFailures === 3) {
            this.pairing = null;
            this.changed();
          }
          return;
        }
        const added = await this.saveSender(senderJid, senderName?.slice(0, 160));
        this.pairing = null;
        remember(this.receivedIds, key);
        this.changed(added);
        return { reply: "配对成功，可以发送消息了。" };
      }
      if (!fromMe && !this.isAllowed(senderJid)) return;
      remember(this.receivedIds, key);
      const target = this.findBinding(chatJid)?.target;
      if (!target) return;
      return body ? { target } : { reply: "当前版本仅支持纯文本消息。" };
    });
    if (!action || signal.aborted) return;
    if (action.reply) return this.notify(chatJid, action.reply, signal);
    if (!this.hasBridge()) return this.notify(chatJid, "主应用渠道桥接尚未就绪，消息暂未送达。", signal);
    try {
      await this.callBridge("channelBridge.inbound", {
          accountId: this.account.accountId, externalChatId: chatJid, externalMessageId: messageId, senderId: senderJid, senderName, text, target: action.target,
      });
    } catch (error) {
      const code = isVortexError(error) ? error.code : "INTERNAL";
      if (code === "ALREADY_EXISTS") return;
      this.context.logger.warn("WhatsApp 渠道桥接拒绝消息", { code });
      await this.notify(chatJid, PERMANENT_BRIDGE_ERRORS.has(code)
        ? "当前绑定的目标不可用，请在 Shiko 中检查路由绑定。"
        : "主应用暂时不可用，请稍后重试。", signal);
    }
  }

  private async notify(jid: string, text: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    try {
      await this.deliver({ externalChatId: jid, text }, { notice: true });
    } catch {
      if (!signal.aborted) this.context.logger.warn("WhatsApp 提示消息暂未送达。");
    }
  }

  private hasBridge(): boolean {
    return this.context.host.listCapabilityProviders(CHANNEL_BRIDGE_CAPABILITY)
      .some(({ pluginId }) => pluginId === MAIN_APP_PLUGIN_ID);
  }

  private callBridge<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    return this.context.host.callCapability(CHANNEL_BRIDGE_CAPABILITY, method, params, { pluginId: MAIN_APP_PLUGIN_ID });
  }

}
