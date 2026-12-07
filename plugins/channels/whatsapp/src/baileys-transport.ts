import type { Agent } from "node:https";
import makeWASocket, {
  DisconnectReason, generateMessageIDV2, initAuthCreds, isLidUser, isPnUser, jidNormalizedUser,
  normalizeMessageContent, proto, WAMessageStatus,
  type AuthenticationState, type BinaryNode, type SignalDataTypeMap, type WAMessage, type WAVersion,
} from "@whiskeysockets/baileys";
import qrcode = require("qrcode-generator");
import { failedPrecondition, unavailable } from "@vortex-of-ai/ai-law-contracts";
import type { WhatsAppAuthStore } from "./auth-store.js";
import { abortable, type WhatsAppEvents, type WhatsAppTransport } from "./transport.js";
import type { QrMatrixData } from "@vortex-of-ai/ai-law-contracts";
import { normalizeWhatsAppJid } from "./types.js";

const silentLogger = {
  level: "silent",
  child: () => silentLogger,
  trace() {}, debug() {}, info() {}, warn() {}, error() {},
};

const ACK_TIMEOUT_MS = 10_000;
const VERSION_FETCH_TIMEOUT_MS = 5_000;
const VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const WA_WEB_SW_URL = "https://web.whatsapp.com/sw.js";
const WA_WEB_SW_HEADERS = {
  "sec-fetch-site": "none",
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};
const CLIENT_REVISION_RE = /\\?"client_revision\\?":\s*(\d+)/;
const CONTROL_FIELDS = new Set([
  "protocolMessage", "senderKeyDistributionMessage", "fastRatchetKeySenderKeyDistributionMessage", "messageContextInfo",
  "reactionMessage", "encReactionMessage", "keepInChatMessage", "pollUpdateMessage", "pinInChatMessage", "call",
]);

export type WaVersionFetch = (url: string, init?: {
  method?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}) => Promise<Response>;

export interface BaileysTransportOptions {
  fetch?: WaVersionFetch;
  versionTimeoutMs?: number;
  versionCacheTtlMs?: number;
  createSocket?: typeof makeWASocket;
}

export function qrMatrix(value: string): QrMatrixData {
  const qr = qrcode(0, "M");
  qr.addData(value);
  qr.make();
  const size = qr.getModuleCount();
  let modules = "";
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      modules += qr.isDark(row, col) ? "1" : "0";
    }
  }
  return { size, modules };
}

function phoneJid(jid: string | null | undefined): string | null {
  return normalizeWhatsAppJid(jidNormalizedUser(jid ?? undefined));
}

export class BaileysTransport implements WhatsAppTransport {
  private readonly fetchVersion: WaVersionFetch;
  private readonly versionTimeoutMs: number;
  private readonly versionCacheTtlMs: number;
  private readonly createSocket: typeof makeWASocket;
  private cachedVersion?: { version: WAVersion; expiresAt: number };

  constructor(
    private readonly proxyAgent: (signal: AbortSignal) => Agent | undefined,
    options: BaileysTransportOptions = {},
  ) {
    this.fetchVersion = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
    this.versionTimeoutMs = options.versionTimeoutMs ?? VERSION_FETCH_TIMEOUT_MS;
    this.versionCacheTtlMs = options.versionCacheTtlMs ?? VERSION_CACHE_TTL_MS;
    this.createSocket = options.createSocket ?? makeWASocket;
  }

  private async resolveVersion(signal: AbortSignal): Promise<WAVersion | undefined> {
    signal.throwIfAborted();
    if (this.cachedVersion && Date.now() < this.cachedVersion.expiresAt) return this.cachedVersion.version;
    const merged = AbortSignal.any([signal, AbortSignal.timeout(this.versionTimeoutMs)]);
    try {
      const response = await abortable(this.fetchVersion(WA_WEB_SW_URL, {
        method: "GET", headers: WA_WEB_SW_HEADERS, signal: merged,
      }), merged);
      if (!response.ok) return undefined;
      const body = await abortable(response.text(), merged);
      const rev = Number(body.match(CLIENT_REVISION_RE)?.[1]);
      if (!Number.isSafeInteger(rev) || rev <= 0) return undefined;
      const version: WAVersion = [2, 3000, rev];
      this.cachedVersion = { version, expiresAt: Date.now() + this.versionCacheTtlMs };
      return version;
    } catch {
      if (signal.aborted) throw signal.reason;
      return undefined;
    }
  }

  async connect(store: WhatsAppAuthStore, events: WhatsAppEvents, signal: AbortSignal) {
    const authError = () => {
      if (!signal.aborted) events.onDisconnected(store.relinkRequired ? "invalidAuth" : "lost");
    };
    const state = await store.loadState(initAuthCreds, signal, authError);
    signal.throwIfAborted();
    const auth: AuthenticationState = {
      creds: state.creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const keys = await state.getKeys<SignalDataTypeMap[T]>(type, ids);
          if (type === "app-state-sync-key") {
            const appKeys = keys as Record<string, proto.Message.IAppStateSyncKeyData>;
            for (const [id, key] of Object.entries(appKeys)) {
              appKeys[id] = proto.Message.AppStateSyncKeyData.fromObject(key);
            }
          }
          return keys;
        },
        set: state.setKeys,
      },
    };
    const version = await this.resolveVersion(signal);
    signal.throwIfAborted();
    const agent = this.proxyAgent(signal);
    const socket = this.createSocket({
      auth,
      agent,
      fetchAgent: agent,
      ...(version ? { version } : {}),
      logger: silentLogger,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      emitOwnEvents: false,
      getMessage: async () => undefined,
    });
    let haveQr!: () => void;
    const firstQr = new Promise<void>((resolve) => { haveQr = resolve; });
    let connected!: () => void;
    const ready = new Promise<void>((resolve) => { connected = resolve; });
    let incoming = abortable(ready, signal).catch(() => undefined);
    let saved = Promise.resolve();
    let ownPhoneJid: string | null = null;
    const resolveJid = async (jid: string, alternate?: string | null) =>
      phoneJid(jid) ?? phoneJid(alternate) ??
      (isLidUser(jid) ? phoneJid(await socket.signalRepository.lidMapping.getPNForLID(jid)) : null);
    const pendingAcks = new Map<string, { resolve(): void; reject(error: Error): void }>();
    const settleAck = (id: string | null | undefined, rejected: boolean) => {
      if (!id) return;
      const pending = pendingAcks.get(id);
      if (!pending) return;
      pendingAcks.delete(id);
      if (rejected) pending.reject(unavailable("WhatsApp 服务端拒绝发送消息。", { deliveryUncertain: false }));
      else pending.resolve();
    };
    const closeAcks = () => {
      for (const { reject } of pendingAcks.values()) reject(unavailable("WhatsApp 连接已关闭。"));
      pendingAcks.clear();
    };
    socket.ws.on("CB:ack,class:message", ({ attrs }: BinaryNode) => settleAck(attrs?.id, attrs?.error !== undefined));
    socket.ev.on("messages.update", (updates) => {
      for (const { key, update } of updates) {
        if (update.status === WAMessageStatus.ERROR) settleAck(key.id, true);
      }
    });

    socket.ev.on("creds.update", (patch) => {
      if (signal.aborted) return;
      Object.assign(state.creds, patch);
      saved = state.saveCreds().catch(authError);
    });
    socket.ev.on("connection.update", ({ qr, connection, lastDisconnect }) => {
      if (connection === "close") closeAcks();
      if (signal.aborted) return;
      if (qr) {
        haveQr();
        events.onQr(qr, qrMatrix(qr));
      }
      if (connection === "open") {
        const linkedJid = socket.user?.id;
        saved = (async () => {
          ownPhoneJid = linkedJid ? await resolveJid(linkedJid) : null;
          if (signal.aborted) return;
          if (!ownPhoneJid) {
            events.onDisconnected("invalidAuth");
            return;
          }
          state.creds.registered = true;
          await state.saveCreds();
          if (signal.aborted) return;
          events.onConnected(ownPhoneJid);
          connected();
        })().catch(authError);
      }
      if (connection === "close") {
        const err = lastDisconnect?.error as { output?: { statusCode?: number; payload?: { message?: string } }; message?: string } | undefined;
        const code = err?.output?.statusCode;
        if (code === 405) this.cachedVersion = undefined;
        const message = err?.message || err?.output?.payload?.message;
        const detail = code !== undefined || message ? { ...(code !== undefined && { statusCode: code }), ...(message && { message }) } : undefined;
        void saved.then(() => {
          if (signal.aborted) return;
          if (code === DisconnectReason.forbidden || code === DisconnectReason.multideviceMismatch) {
            events.onDisconnected("restricted", detail);
          } else {
            events.onDisconnected(code === DisconnectReason.loggedOut ? "loggedOut"
              : code === DisconnectReason.restartRequired ? "restart" : "lost", detail);
          }
        });
      }
    });

    const forward = async ({ key, message, pushName }: WAMessage) => {
      const remote = key.remoteJid;
      if (signal.aborted || !remote || (!isPnUser(remote) && !isLidUser(remote)) || !key.id) return;
      const content = normalizeMessageContent(message);
      if (!content || !Object.entries(content).some(([field, value]) => value != null && !CONTROL_FIELDS.has(field))) return;
      const chatJid = await resolveJid(remote, key.remoteJidAlt);
      const senderJid = key.fromMe ? ownPhoneJid
        : key.participant ? await resolveJid(key.participant, key.participantAlt) : chatJid;
      if (signal.aborted || !chatJid || !senderJid) return;
      await events.onMessage({
        chatJid, senderJid, messageId: key.id, fromMe: key.fromMe === true,
        text: content.conversation ?? content.extendedTextMessage?.text ?? undefined,
        senderName: pushName ?? undefined,
      });
    };
    socket.ev.on("messages.upsert", ({ messages, type }) => {
      if ((type !== "notify" && type !== "append") || signal.aborted) return;
      for (const message of messages) incoming = incoming.then(() => forward(message)).catch(() => undefined);
    });

    return {
      async requestPairingCode(phoneDigits: string) {
        await abortable(firstQr, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
        signal.throwIfAborted();
        if (state.creds.registered) throw failedPrecondition("设备已经关联。");
        return socket.requestPairingCode(phoneDigits);
      },
      async sendText(
        jid: string, text: string, replyToExternalId?: string,
        options?: { signal: AbortSignal; onMessageId(id: string): void },
      ) {
        const active = options ? AbortSignal.any([signal, options.signal]) : signal;
        active.throwIfAborted();
        const messageId = generateMessageIDV2(socket.user?.id);
        options?.onMessageId(messageId);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const ack = new Promise<void>((resolve, reject) => {
          pendingAcks.set(messageId, { resolve, reject });
        });
        try {
          const sent = socket.sendMessage(jid, {
            text,
            linkPreview: null,
            ...(replyToExternalId ? { contextInfo: { stanzaId: replyToExternalId, participant: jid } } : {}),
          }, { messageId }).then((result) => {
            if (!result?.key.id) throw unavailable("WhatsApp 未返回发送回执。");
            if (pendingAcks.has(messageId)) timer = setTimeout(() => settleAck(messageId, false), ACK_TIMEOUT_MS);
            return result.key.id;
          });
          const [id] = await abortable(Promise.all([sent, ack]), active);
          return id;
        } finally {
          clearTimeout(timer);
          settleAck(messageId, false);
        }
      },
      async logout() {
        if (state.creds.registered || state.creds.account) await socket.logout();
      },
      close: () => {
        closeAcks();
        agent?.destroy();
        return socket.end(undefined);
      },
    };
  }
}
