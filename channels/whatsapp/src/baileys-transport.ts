import type { Agent } from "node:https";
import makeWASocket, {
  DisconnectReason, generateMessageIDV2, initAuthCreds, isLidUser, isPnUser, jidNormalizedUser,
  normalizeMessageContent, proto, WAMessageStatus,
  type AuthenticationState, type BinaryNode, type SignalDataTypeMap, type WAMessage,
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
const CONTROL_FIELDS = new Set([
  "protocolMessage", "senderKeyDistributionMessage", "fastRatchetKeySenderKeyDistributionMessage", "messageContextInfo",
  "reactionMessage", "encReactionMessage", "keepInChatMessage", "pollUpdateMessage", "pinInChatMessage", "call",
]);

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
  constructor(private readonly proxyAgent: (signal: AbortSignal) => Agent | undefined) {}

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
    const agent = this.proxyAgent(signal);
    const socket = makeWASocket({
      auth,
      agent,
      fetchAgent: agent,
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
    const pendingAcks = new Map<string, { resolve(): void; reject(error: Error): void }>();
    const settleAck = (id: string | null | undefined, rejected: boolean) => {
      if (!id) return;
      const pending = pendingAcks.get(id);
      if (!pending) return;
      pendingAcks.delete(id);
      if (rejected) pending.reject(unavailable("WhatsApp 服务端拒绝发送消息。"));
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
        const jid = phoneJid(socket.user?.id);
        if (!jid) {
          events.onDisconnected("invalidAuth");
          return;
        }
        state.creds.registered = true;
        saved = state.saveCreds().then(() => {
          if (signal.aborted) return;
          events.onConnected(jid);
          connected();
        }).catch(authError);
      }
      if (connection === "close") {
        const code = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        void saved.then(() => {
          if (signal.aborted) return;
          if (code === DisconnectReason.forbidden || code === DisconnectReason.multideviceMismatch) {
            events.onDisconnected("restricted");
          } else {
            events.onDisconnected(code === DisconnectReason.loggedOut ? "loggedOut"
              : code === DisconnectReason.restartRequired ? "restart" : "lost");
          }
        });
      }
    });

    const resolveJid = async (jid: string, alternate?: string | null) =>
      phoneJid(jid) ?? phoneJid(alternate) ??
      (isLidUser(jid) ? phoneJid(await socket.signalRepository.lidMapping.getPNForLID(jid)) : null);
    const forward = async ({ key, message, pushName }: WAMessage) => {
      const remote = key.remoteJid;
      if (signal.aborted || !remote || (!isPnUser(remote) && !isLidUser(remote)) || !key.id) return;
      const content = normalizeMessageContent(message);
      if (!content || !Object.entries(content).some(([field, value]) => value != null && !CONTROL_FIELDS.has(field))) return;
      const chatJid = await resolveJid(remote, key.remoteJidAlt);
      const senderJid = key.fromMe ? phoneJid(socket.user?.id)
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
