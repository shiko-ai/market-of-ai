import { defaultHttpInstance, EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";
import { redactSecrets } from "./lark-api.js";
import type { LarkTransport } from "./transport.js";

const SILENT_LOGGER = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };
// The SDK's response interceptor returns the payload expected by WSClient.
const sdkHttp = defaultHttpInstance as unknown as NonNullable<ConstructorParameters<typeof WSClient>[0]["httpInstance"]>;

function textFromContent(content: string): string | undefined {
  try {
    const parsed = JSON.parse(content) as { text?: unknown } | null;
    return typeof parsed?.text === "string" ? parsed.text : undefined;
  } catch {
    return undefined;
  }
}

export const larkWsTransport: LarkTransport = {
  connect({ baseUrl, appId, appSecret, signal, agent, onState, onMessage }) {
    const onError = (error: unknown) => onState("error",
      error instanceof Error ? redactSecrets(error.message, [appSecret]) : "Lark 长连接启动失败。");
    const connected = () => onState("connected");
    const httpInstance: typeof sdkHttp | undefined = agent && {
      ...sdkHttp,
      request: options => {
        const request = { ...options, httpsAgent: agent, proxy: false, maxRedirects: 0, signal };
        return sdkHttp.request(request);
      },
    };
    const wsClient = new WSClient({
      appId, appSecret, domain: baseUrl, logger: SILENT_LOGGER, agent, httpInstance,
      autoReconnect: true, handshakeTimeoutMs: 15_000, wsConfig: { pingTimeout: 15 },
      onReady: connected,
      onReconnected: connected,
      onReconnecting: () => onState("reconnecting"),
      onError,
    });
    const eventDispatcher = new EventDispatcher({ logger: SILENT_LOGGER }).register({
      "im.message.receive_v1": ({ event_id, sender, message }) => {
        const senderOpenId = sender?.sender_id?.open_id;
        if (!senderOpenId || !message) return;
        // The dispatcher acknowledges as soon as this callback returns.
        onMessage({
          eventId: event_id,
          messageId: message.message_id,
          chatId: message.chat_id,
          chatType: message.chat_type,
          senderOpenId,
          senderType: sender.sender_type,
          messageType: message.message_type,
          text: message.message_type === "text" ? textFromContent(message.content) : undefined,
          mentions: message.mentions?.map(({ key, id }) => ({ key, openId: id?.open_id })),
        });
      },
    });
    let closed = false;
    void wsClient.start({ eventDispatcher }).then(() => {
      // The SDK can resolve without starting when it rejects an App ID.
      if (!closed && wsClient.getConnectionStatus().state === "idle") onState("error", "Lark 长连接未启动，请检查 App ID。");
    }).catch((error) => { if (!closed) onError(error); });
    return { close() { closed = true; wsClient.close({ force: true }); agent?.destroy(); } };
  },
};
