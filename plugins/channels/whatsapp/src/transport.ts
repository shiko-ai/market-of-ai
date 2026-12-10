import type { WhatsAppAuthStore } from "./auth-store.js";
import type { ChannelAttachment, QrMatrixData } from "@vortex-of-ai/ai-law-contracts";
import type { ChannelMediaSource } from "@shiko-ai/channel-shared";

export interface WhatsAppMessage {
  chatJid: string;
  senderJid: string;
  messageId: string;
  fromMe: boolean;
  text?: string;
  senderName?: string;
  media?: ChannelMediaSource[];
}

export type DisconnectReason = "lost" | "restart" | "loggedOut" | "invalidAuth" | "restricted";

export interface DisconnectDetail {
  statusCode?: number;
  message?: string;
}

export interface WhatsAppEvents {
  onQr(qr: string, matrix: QrMatrixData): void;
  onConnected(accountJid: string): void;
  onDisconnected(reason: DisconnectReason, detail?: DisconnectDetail): void;
  onMessage(message: WhatsAppMessage): Promise<void>;
}

export type WhatsAppSendOptions = { signal: AbortSignal; onMessageId(id: string): void };

export interface WhatsAppSession {
  requestPairingCode(phoneDigits: string): Promise<string>;
  sendText(jid: string, text: string, replyToExternalId?: string, options?: WhatsAppSendOptions): Promise<string>;
  sendMedia(jid: string, attachment: ChannelAttachment, caption?: string, replyToExternalId?: string, options?: WhatsAppSendOptions): Promise<string>;
  logout(): Promise<void>;
  close(): Promise<void>;
}

export interface WhatsAppTransport {
  connect(auth: WhatsAppAuthStore, events: WhatsAppEvents, signal: AbortSignal): Promise<WhatsAppSession>;
}

const MESSAGE_LIMIT = 4000;

export function* splitText(text: string): Generator<string> {
  while (text.length > MESSAGE_LIMIT) {
    const prefix = text.slice(0, MESSAGE_LIMIT);
    const newline = prefix.lastIndexOf("\n");
    const separator = newline >= 0 ? newline : prefix.search(/\s\S*$/u);
    const hardEnd = /[\uD800-\uDBFF]$/.test(prefix) ? MESSAGE_LIMIT - 1 : MESSAGE_LIMIT;
    const end = separator >= 0 ? separator + 1 : hardEnd;
    const chunk = text.slice(0, end);
    if (chunk.trim()) yield chunk;
    text = text.slice(end);
  }
  if (text.trim()) yield text;
}

export function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
