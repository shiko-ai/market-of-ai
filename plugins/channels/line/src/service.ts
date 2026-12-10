import { ChannelBindingRegistry, collectInboundMedia, attachmentFailureNotice, partialChannelDelivery, PERMANENT_BRIDGE_ERRORS, type ChannelAccount, type ProviderConfiguration } from "@shiko-ai/channel-shared";
import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  CHANNEL_STATE_CHANGED_EVENT, failedPrecondition, isVortexError, notFound, unavailable,
  type PluginContext,
} from "@vortex-of-ai/ai-law-contracts";
import { SerialQueue } from "@vortex-of-ai/ai-tide-core";
import type { PluginEventBus } from "@vortex-of-ai/ai-tide-core/plugin";
import { CHANNEL_BRIDGE_CAPABILITY, MAIN_APP_PLUGIN_ID, PLUGIN_ID } from "./contract.js";
import { LineApi, redactSecrets, type LineAuthorization, type LineBot, type LineCredentials, type LineHostedMedia } from "./line-api.js";
import { LineStore } from "./store.js";
import type {
  ChannelConnectionState, ChannelDeliverInput,
  ChannelDeliverResponse, ConfigSaveInput, LineConfig,
  LineTestResponse, LineWebhookSyncResponse, PairingSessionState,
} from "./types.js";
import { DEFAULT_WEBHOOK_PORT } from "./types.js";
import { startWebhook, webhookUrl, type LineMessage } from "./webhook-server.js";

const NODE_ID = "local";
const PAIRING_TTL_MS = 10 * 60_000;

function trimRecent(entries: Set<string> | Map<string, unknown>): void {
  if (entries.size > 500) entries.delete(entries.keys().next().value!);
}

function listenerChanged(before: LineConfig, after: LineConfig): boolean {
  return (before.enabled && !after.enabled)
    || before.webhook.port !== after.webhook.port || before.webhook.path !== after.webhook.path;
}

function probeFailure({ statusCode, reason }: { statusCode?: number; reason?: string }, written = false): string {
  const lead = written ? "Webhook 地址已写入 LINE 后台，但" : "";
  return `${lead}LINE 探测未通过（${statusCode ?? "无状态码"}）：${reason ?? "无法访问该地址"}。请确认隧道在线、且 LINE 后台指向本机的公网 Webhook 地址后重试。`;
}

function publicMediaUrl(raw?: string) {
  if (!raw || raw.length > 2000 || !URL.canParse(raw)) return;
  const url = new URL(raw);
  const host = url.hostname.replace(/\.$/, "");
  // Hosted images use a public HTTPS origin. The LINE service fetches the image.
  if (url.protocol !== "https:" || url.username || url.password || url.hash) return;
  const ipv4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (ipv4) {
    const first = Number(ipv4[1]), second = Number(ipv4[2]);
    if (first === 0 || first === 10 || first === 127 || first >= 224
      || (first === 100 && second >= 64 && second <= 127) || (first === 169 && second === 254)
      || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)
      || (first === 198 && (second === 18 || second === 19))) return;
  } else if (host.startsWith("[")) {
    if (!/^\[[23]/.test(host) || host.startsWith("[2001:db8:")) return;
  } else if (!host.includes(".") || /(?:^|\.)(?:localhost|local|internal|test|invalid)$/.test(host)) return;
  return url.href;
}

export class LineService {
  readonly bindings: ChannelBindingRegistry<LineConfig>;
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
  private listenError?: string;
  /** Proof that something public is actually reaching this listener: a verified LINE request or a passing probe. */
  private verified = false;
  private remote: { endpoint?: string; active?: boolean } = {};
  private remoteChecked = false;
  /** Invalidates in-flight remote refreshes so a stale read cannot overwrite a fresher sync. */
  private remoteRound = 0;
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
    this.bindings = new ChannelBindingRegistry(account, events, {
      run: work => this.withConfig(work), changed: () => this.changed(true),
      duplicate: "此 LINE 会话已有绑定。", missing: "正在编辑的 LINE 绑定已不存在。",
      requirePrevious: true,
    });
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
        lastError: this.lastError, nodeId: NODE_ID, bindings, authFlow: { mode: "webhook", ...this.guidance() },
        actions: ["test", "webhookSync"],
        fields: [
          { key: "accessToken", label: "Channel Access Token", kind: "secret", required: true, configured: Boolean(this.credentials?.accessToken) },
          { key: "channelSecret", label: "Channel Secret", kind: "secret", required: true, configured: Boolean(this.credentials?.channelSecret) },
          { key: "webhookPort", label: "Webhook 端口", kind: "number", value: webhook.port || undefined,
            ...(webhook.port === 0 ? { placeholder: "自动分配" } : {}) },
          { key: "webhookPath", label: "Webhook 路径", kind: "text", value: webhook.path },
          { key: "webhookPublicUrl", label: "公网 Webhook 地址", kind: "text", value: webhook.publicUrl,
            placeholder: `https://<隧道域名>${webhook.path}`,
            description: "必须是公网可访问的 https:// 地址。本机监听只能被本机访问，需要先用隧道（cloudflared / ngrok 等）把本地端口暴露出去，再点「同步 Webhook」写入 LINE 后台。" },
          { key: "listenUrl", label: "本地监听地址", kind: "text", value: listenUrl, readOnly: true,
            description: "仅监听 127.0.0.1，LINE 服务器无法直接访问，必须经公网入口转发。" },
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
      // A new public address invalidates whatever was verified for the previous one.
      if (next.webhook.publicUrl !== this.config.webhook.publicUrl) this.verified = false;
      try {
        if (rotate) {
          this.credentials = undefined;
          this.bot = undefined;
          this.pairing = undefined;
          this.quotes.clear();
          this.seenEvents.clear();
          this.seenMessages.clear();
          this.remote = {};
          this.remoteChecked = false;
          this.credentials = await this.store.writeCredentials(secrets);
        }
        if (enabled !== undefined || fields) await this.account.saveConfig(next);
      } finally {
        this.syncState();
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
    this.remoteRound++;
    this.remote = { endpoint: webhook.endpoint, active: webhook.active };
    this.remoteChecked = true;
    if (this.state !== "error") this.lastError = undefined;
    const endpoint = this.config.webhook.publicUrl;
    if (endpoint && webhook.endpoint === endpoint && webhook.active !== false) {
      const probe = await this.api.testWebhookEndpoint(auth, endpoint).catch(() => undefined);
      if (probe?.success) this.verified = true;
      else if (probe && this.state !== "error") this.lastError = probeFailure(probe);
    }
    this.syncState();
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
      const remote = await this.api.getWebhookEndpoint(auth).catch(() => undefined);
      await this.withConfig(async () => {
        this.authorize(signal);
        this.remoteRound++;
        this.remote = { endpoint: remote?.endpoint ?? endpoint, active: remote?.active };
        this.remoteChecked = true;
        if (endpoint !== this.config.webhook.publicUrl) {
          this.verified = false;
          await this.saveConfig({ webhook: { ...this.config.webhook, publicUrl: endpoint } });
        }
        this.syncState();
        this.changed();
      });
      const probe = await this.api.testWebhookEndpoint(auth, endpoint);
      const failure = probe.success ? undefined : probeFailure(probe, true);
      await this.withConfig(() => {
        if (signal.aborted) return;
        // An explicit sync is authoritative: LINE's own probe decides whether we are reachable.
        this.verified = probe.success;
        this.lastError = failure;
        this.syncState();
        this.changed();
      });
      // The endpoint is written, but the sync did not achieve what the button promises: LINE still cannot reach us.
      if (failure) throw unavailable(failure);
      return { ok: true, endpoint, verified: probe.success, statusCode: probe.statusCode, reason: probe.reason, detail: probe.detail };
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
      if (this.findSender(userId) && this.bindings.find(userId)) return;
      await this.saveSender(userId, displayName);
      this.changed(true);
    });
  }

  revokeSender(userId: string): Promise<void> {
    return this.withConfig(async () => {
      if (!this.findSender(userId)) return;
      const bindings = this.bindings.without(userId);
      const bindingsChanged = bindings.length !== this.config.bindings.length;
      await this.saveConfig({ allowedSenders: this.config.allowedSenders.filter((sender) => sender.userId !== userId), bindings });
      this.changed(bindingsChanged);
    });
  }

  deliver(input: ChannelDeliverInput, { skipRouteCheck = false } = {}): Promise<ChannelDeliverResponse> {
    const signal = this.activity.signal;
    const { externalChatId, text, replyToExternalId, attachments } = input;
    const prepare = () => this.withConfig(() => {
      if (!skipRouteCheck && (!this.config.enabled || !this.bindings.find(externalChatId) || !this.findSender(externalChatId))) {
        throw failedPrecondition("发送需要已启用的 LINE 渠道及已授权的路由绑定。");
      }
      return this.authorize(signal);
    });
    return this.outbound.run(async () => {
      const auth = await prepare();
      const quote = replyToExternalId ? this.quotes.get(replyToExternalId) : undefined;
      const media: LineHostedMedia[] = [], warnings: string[] = [];
      for (const attachment of attachments ?? []) {
        const url = attachment.kind === "file" ? undefined : publicMediaUrl(attachment.url);
        const duration = Math.round((attachment.durationSec ?? 0) * 1000);
        if (url && attachment.kind === "image" && /^image\/(png|jpeg)$/.test(attachment.mimeType) && (attachment.bytes ?? 0) <= 1024 ** 2) {
          media.push({ type: "image", originalContentUrl: url, previewImageUrl: url });
        } else if (url && attachment.kind === "audio" && /^audio\/(mpeg|mp4|x-m4a)$/.test(attachment.mimeType)
          && Number.isSafeInteger(duration) && duration > 0) {
          media.push({ type: "audio", originalContentUrl: url, duration });
        } else {
          const reason = !url ? "LINE 无本地上传接口，图片或音频需要公网 HTTPS 地址"
            : attachment.kind === "image" ? "LINE 图片须为 PNG 或 JPEG，原图兼作预览时不能超过 1 MiB"
            : "LINE 音频须为 MP3 或 M4A 并附有效时长";
          warnings.push(attachmentFailureNotice(attachment, "附件未直发，" + reason));
        }
      }
      const beforeSend = async () => { await prepare(); };
      const body = [text, ...warnings].filter(Boolean).join("\n");
      const externalMessageIds = body ? await this.api.pushText(auth, externalChatId, body,
        quote?.chatId === externalChatId ? quote.token : undefined, beforeSend) : [];
      try { externalMessageIds.push(...await this.api.pushMedia(auth, externalChatId, media, beforeSend)); }
      catch (error) { throw partialChannelDelivery(error, externalMessageIds, "LINE 媒体未完整送达。"); }
      return { delivered: true, externalMessageIds, ...(warnings.length && { warnings }) };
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

  private listen(retries = 0): void {
    if (this.disposed || this.server || this.listenBlocked || !this.config.enabled
      || !this.credentials?.accessToken || !this.credentials.channelSecret) return;
    const { port, path } = this.config.webhook;
    const signal = this.activity.signal;
    this.listenError = undefined;
    this.setState("connecting");
    const server = startWebhook({
      port: this.webhookPort ?? port, path, secret: this.credentials.channelSecret,
      onVerified: () => {
        if (signal.aborted || this.verified) return;
        this.verified = true;
        this.lastError = undefined;
        this.syncState();
      },
      onState: (state, reason, code) => {
        if (signal.aborted) return;
        if (state === "error") {
          // The failed server never accepted connections, so it must not look like a live listener.
          this.server = undefined;
          this.listenError = redactSecrets(reason ?? "LINE Webhook 监听失败。", this.credentials ?? {});
          if (code === "EADDRINUSE") {
            this.listenBlocked = true;
            if (retries < 10) {
              void delay(1_000, undefined, { signal, ref: false }).then(() => {
                if (signal.aborted) return;
                this.listenBlocked = false;
                this.listen(retries + 1);
              }, () => {});
            }
          }
          this.setState("error", this.listenError);
          return;
        }
        if (this.webhookPort === undefined && port === 0) {
          const assignedPort = server.port;
          void this.configChanges.run(async () => {
            if (signal.aborted) return;
            try {
              await this.saveConfig({ webhook: { ...this.config.webhook, port: assignedPort } });
              if (signal.aborted) return;
              this.syncState();
            } catch (error) {
              if (signal.aborted) return;
              await this.stop();
              this.setState("error", redactSecrets(String(error), this.credentials ?? {}));
            }
          }).then(() => {
            if (!signal.aborted) void this.refreshRemote(signal);
          }, () => {});
          return;
        }
        this.syncState();
        void this.refreshRemote(signal);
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
    this.listenError = undefined;
    this.verified = false;
    this.setState("stopped");
  }

  /** Only the state is derived here; lastError stays owned by whoever produced it (listen failure, probe result). */
  private syncState(): void {
    if (this.listenError) return;
    const next: ChannelConnectionState = !this.config.enabled || !this.server
      ? "stopped" : this.verified ? "connected" : "connecting";
    if (next === this.state) return;
    this.state = next;
    this.changed();
  }

  /** Reads LINE's own view of the webhook and, when it already points here, asks LINE to probe us once. */
  private async refreshRemote(signal: AbortSignal): Promise<void> {
    const prepared = await this.withConfig(() => {
      const publicUrl = this.config.webhook.publicUrl;
      if (!publicUrl) return;
      return { auth: this.authorize(signal), publicUrl, round: this.remoteRound };
    }).catch(() => undefined);
    if (!prepared || signal.aborted) return;
    const remote = await this.api.getWebhookEndpoint(prepared.auth).catch(() => undefined);
    if (!remote || signal.aborted) return;
    const probe = remote.endpoint === prepared.publicUrl && remote.active !== false
      ? await this.api.testWebhookEndpoint(prepared.auth, prepared.publicUrl).catch(() => undefined)
      : undefined;
    if (signal.aborted) return;
    await this.withConfig(() => {
      if (prepared.round !== this.remoteRound) return;
      this.remote = { endpoint: remote.endpoint, active: remote.active };
      this.remoteChecked = true;
      if (probe?.success) this.verified = true;
      this.syncState();
      this.changed();
    }).catch(() => {});
  }

  /** Explains, in the connection tab, what is still missing before LINE can deliver messages. */
  private guidance(): { status?: string; hint?: string } {
    if (!this.credentials?.accessToken || !this.credentials.channelSecret) {
      return { status: "等待凭据", hint: "先在「加密凭据」填写 Channel Access Token 与 Channel Secret。" };
    }
    if (!this.config.enabled) {
      return { status: "渠道未启用", hint: "点右上角「启用」后，本机才会开始监听 LINE Webhook。" };
    }
    if (this.listenError) {
      return { status: "本地监听异常" };
    }
    if (this.verified) return {};
    const configured = this.server?.port ?? this.webhookPort ?? this.config.webhook.port;
    const port = configured || DEFAULT_WEBHOOK_PORT;
    const local = webhookUrl(port, this.config.webhook.path);
    const { publicUrl, path } = this.config.webhook;
    if (!publicUrl) {
      return {
        status: "等待公网入口",
        hint: `LINE 只会把消息推到公网 HTTPS 地址，而本机只监听 ${local}。先在本机运行隧道（例如 cloudflared tunnel --url http://127.0.0.1:${port}，或 ngrok http ${port}），把隧道给出的 https:// 域名加上 ${path} 填到「公网 Webhook 地址」，再点「同步 Webhook」。`,
      };
    }
    if (this.remote.endpoint && this.remote.endpoint !== publicUrl) {
      return { status: "LINE 后台仍指向其他地址", hint: `LINE 目前把消息推到 ${this.remote.endpoint}。点「同步 Webhook」把它改成 ${publicUrl}。` };
    }
    if (this.remote.active === false) {
      return { status: "LINE 后台未启用 Webhook", hint: "在 LINE 开发者后台的 Messaging API 设置里启用 Webhook，再回来点「同步 Webhook」。" };
    }
    if (!this.remoteChecked) {
      return { status: "正在确认 LINE 后台配置", hint: `点「同步 Webhook」可直接把 ${publicUrl} 写入 LINE 后台，并让 LINE 立即探测一次。` };
    }
    if (!this.remote.endpoint) {
      return { status: "LINE 后台尚未配置 Webhook", hint: `点「同步 Webhook」把 ${publicUrl} 写入 LINE 后台，并让 LINE 立即探测一次。` };
    }
    return {
      status: "等待 LINE 的请求",
      hint: `LINE 后台已指向 ${publicUrl}，但本机还没收到 LINE 的签名请求。确认隧道在线并指向 ${local}，再点「同步 Webhook」重试探测。`,
    };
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

  private authorize(signal: AbortSignal): LineAuthorization {
    if (signal.aborted || this.disposed) throw failedPrecondition("LINE 请求已取消。");
    const { accessToken, channelSecret } = this.credentials ?? {};
    if (!accessToken) throw failedPrecondition("请先在 Vault 中配置 LINE Channel Access Token。");
    return { accessToken, channelSecret, signal };
  }

  private findSender(userId: string) { return this.config.allowedSenders.find((sender) => sender.userId === userId); }

  private activePairing() {
    if (this.pairing && Date.parse(this.pairing.session.expiresAt) <= Date.now()) this.pairing = undefined;
    return this.pairing;
  }

  private async saveSender(userId: string, displayName?: string): Promise<void> {
    const sender = { userId, displayName, pairedAt: new Date().toISOString() };
    await this.saveConfig({
      allowedSenders: this.findSender(userId) ? this.config.allowedSenders : [...this.config.allowedSenders, sender],
      bindings: this.bindings.withDefault(userId),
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
      if (code && /^\d{6}$/.test(code)) await this.pair(event, code, signal);
      return;
    }

    const { userId: chatId } = source;
    const route = await this.withConfig(() => {
      const sender = this.findSender(chatId);
      if (signal.aborted || !sender) return;
      return { sender, binding: this.bindings.find(chatId), secretaryId: this.account.metadata.secretaryId };
    });
    if (!route || signal.aborted) return;
    this.remember(event);
    if (!route.binding) return;
    if (message.quoteToken) {
      this.quotes.set(message.id, { chatId, token: message.quoteToken });
      trimRecent(this.quotes);
    }
    if (!this.hasBridge()) return this.notify(event, chatId, "主应用渠道桥接尚未就绪，消息暂未送达。", signal);
    const kind = message.type;
    const media = kind === "image" || kind === "audio" || kind === "file";
    if (!text && !media) return this.notify(event, chatId, "此 LINE 消息类型暂不支持转发，请在原渠道查看。", signal);
    try {
      const { attachments, notices } = await collectInboundMedia(media ? [{
        kind, filename: message.fileName, bytes: message.fileSize,
        durationSec: message.duration === undefined ? undefined : message.duration / 1000,
        load: message.contentProvider?.type !== "external"
          ? maxBytes => this.api.downloadMessageContent(this.authorize(signal), message.id, maxBytes) : undefined,
      }] : [], signal);
      if (signal.aborted || !this.findSender(chatId) || !this.bindings.matchesTarget(chatId, route.binding.target, route.secretaryId)) return;
      await this.callBridge("channelBridge.inbound", {
        accountId: this.account.accountId, externalChatId: chatId, externalMessageId: message.id, senderId: chatId, senderName: route.sender.displayName,
        text: [text, ...notices].filter(Boolean).join('\n'), ...(attachments.length && { attachments }), target: route.binding.target,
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
