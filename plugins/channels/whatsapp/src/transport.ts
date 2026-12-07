import type { WhatsAppAuthStore } from "./auth-store.js";
import type { QrMatrixData } from "@vortex-of-ai/ai-law-contracts";

export interface WhatsAppMessage {
  chatJid: string;
  senderJid: string;
  messageId: string;
  fromMe: boolean;
  text?: string;
  senderName?: string;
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

export interface WhatsAppSession {
  requestPairingCode(phoneDigits: string): Promise<string>;
  sendText(jid: string, text: string, replyToExternalId?: string, options?: {
    signal: AbortSignal;
    onMessageId(id: string): void;
  }): Promise<string>;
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
