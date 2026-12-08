import { randomUUID } from "node:crypto";
import { isVortexError, unauthorized, unavailable } from "@vortex-of-ai/ai-law-contracts";
import {
  ChannelSocket, channelEndpoint, jsonBody, jsonObject, list, object, rateLimited, remember, requestJson,
  retryLimited, string, type SocketChannelIO, type SocketDelivery, type SocketTiming, type WireObject,
} from "@shiko-ai/channel-shared/socket";
import { PLUGIN_MANIFEST } from "./contract.js";

export const dingChatId = /^(dm|group):[A-Za-z0-9_$./+=-]{1,256}$/;
const robotTopic = "/v1.0/im/bot/messages/get";
const apiHost = "api.dingtalk.com", hookHost = "oapi.dingtalk.com", gatewayHost = "wss-open-connection.dingtalk.com";
const hosts = PLUGIN_MANIFEST.egressHosts;
type Credentials = { clientId?: string; clientSecret?: string };
type Options = SocketTiming & { apiBaseUrl?: string; gatewayUrl?: string; webhookBaseUrl?: string };

export function dingtalkTransport(io: SocketChannelIO, { clientId, clientSecret }: Credentials, options: Options) {
  const api = channelEndpoint(options.apiBaseUrl ?? "https://" + apiHost, "https:", hosts.filter(host => host === apiHost),
    options.apiBaseUrl && new URL(options.apiBaseUrl).origin);
  const localGateway = options.gatewayUrl && new URL(options.gatewayUrl).origin;
  const localWebhook = options.webhookBaseUrl && new URL(options.webhookBaseUrl).origin;
  const replies = new Map<string, { expiresAt: number; endpoint: URL }>();
  let access: { token: string; renewAt: number } | undefined;

  function post(path: string, body: WireObject, signal: AbortSignal, headers?: Record<string, string>, beforeSend?: () => void) {
    return retryLimited(signal, () => {
      beforeSend?.();
      return requestJson(io.fetch, new URL("/v1.0/" + path, api), signal, jsonBody(body, headers),
        (_status, data) => data.code === "InvalidAuthentication" ? unauthorized("钉钉访问令牌已失效。") : undefined);
    });
  }

  async function token(signal: AbortSignal) {
    if (access && Date.now() < access.renewAt) return access.token;
    const result = await post("oauth2/accessToken", { appKey: clientId, appSecret: clientSecret }, signal);
    if (typeof result.accessToken !== "string" || !result.accessToken || typeof result.expireIn !== "number" || result.expireIn <= 0) {
      throw unavailable("钉钉未返回有效的 OpenAPI 访问令牌。");
    }
    access = { token: result.accessToken, renewAt: Date.now() + result.expireIn * 1000 - Math.min(60_000, result.expireIn * 100) };
    return access.token;
  }

  function receive(message: WireObject) {
    const senderId = string(message.senderStaffId), messageId = string(message.msgId);
    const privateChat = message.conversationType === "1";
    if (!senderId || !messageId || (message.senderId && message.senderId === message.chatbotUserId) ||
      (!privateChat && (message.conversationType !== "2" || message.isInAtList === false)) ||
      (message.robotCode && message.robotCode !== clientId)) return;
    const chatId = privateChat ? "dm:" + senderId : "group:" + string(message.conversationId);
    if (!dingChatId.test(chatId)) return;
    const text = message.msgtype === "text" ? string(object(message.text).content).trim() : message.msgtype === "richText"
      ? list(object(message.content).richText).map(part => string(object(part).text)).join("").trim() : "";
    if (!text) return;
    const expiresAt = message.sessionWebhookExpiredTime;
    if (typeof expiresAt === "number" && expiresAt > Date.now()) {
      try {
        const endpoint = channelEndpoint(string(message.sessionWebhook), "https:", [hookHost], localWebhook);
        if (endpoint.pathname === "/robot/sendBySession" && endpoint.searchParams.get("session")) {
          remember(replies, chatId + "\0" + messageId, { expiresAt, endpoint });
        }
      } catch { /* The OpenAPI path also supports replies without a session webhook. */ }
    }
    void io.receive({ chatId, messageId, privateChat, senderId, senderName: string(message.senderNick), text });
  }

  const socket = new ChannelSocket({
    ...options, agent: io.agent, state: io.state,
    async endpoint(signal) {
      const result = await post("gateway/connections/open", {
        clientId, clientSecret, subscriptions: [{ type: "CALLBACK", topic: robotTopic }],
      }, signal, { accept: "application/json" });
      const url = channelEndpoint(string(result.endpoint), "wss:", [gatewayHost], localGateway);
      const ticket = string(result.ticket);
      if (!ticket) throw unauthorized("钉钉 Stream 未返回有效的连接票据。");
      url.searchParams.set("ticket", ticket);
      return url;
    },
    protocol(session) {
      return {
        open() { session.ready(); session.keepAlive(options.heartbeatMs ?? 30_000); },
        frame(frame) {
          if (frame.specVersion !== "1.0") return;
          const headers = object(frame.headers), data = string(frame.data);
          const { topic } = headers, messageId = string(headers.messageId);
          if (!messageId) return;
          const ack = (body: string) => session.send({
            code: 200, headers: { contentType: "application/json", messageId }, message: "OK", data: body,
          });
          if (frame.type === "SYSTEM") {
            if (topic === "ping") ack(data);
            if (topic === "disconnect") session.reconnect();
          } else if (frame.type === "CALLBACK" && topic === robotTopic) {
            ack(JSON.stringify({ response: null }));
            receive(jsonObject(data));
          }
        },
      };
    },
  });

  async function proactive(externalChatId: string, text: string, signal: AbortSignal, beforeSend: () => void) {
    const dm = externalChatId.startsWith("dm:");
    const target = externalChatId.slice(dm ? 3 : 6);
    const send = async () => post(dm ? "robot/oToMessages/batchSend" : "robot/groupMessages/send", {
      robotCode: clientId, msgKey: "sampleText", msgParam: JSON.stringify({ content: text }),
      ...(dm ? { userIds: [target] } : { openConversationId: target }),
    }, signal, { "x-acs-dingtalk-access-token": await token(signal) }, beforeSend);
    const result = await send().catch(async error => {
      if (!isVortexError(error) || error.code !== "UNAUTHORIZED") throw error;
      access = undefined;
      return send();
    });
    const key = string(result.processQueryKey);
    if (!key || list(result.invalidStaffIdList).length || list(result.flowControlledStaffIdList).length) {
      throw unavailable("钉钉未确认该会话的消息送达。");
    }
    return key;
  }

  return { socket, async send({ externalChatId, text, replyToExternalId }: SocketDelivery, signal: AbortSignal, beforeSend: () => void) {
    const session = replyToExternalId && replies.get(externalChatId + "\0" + replyToExternalId);
    if (!session || session.expiresAt <= Date.now()) return proactive(externalChatId, text, signal, beforeSend);
    return retryLimited(signal, async () => {
      beforeSend();
      if (session.expiresAt <= Date.now()) return proactive(externalChatId, text, signal, beforeSend);
      const result = await requestJson(io.fetch, session.endpoint, signal, jsonBody({ msgtype: "text", text: { content: text } }));
      if (result.errcode === 130101) throw rateLimited(1000);
      if (result.errcode !== 0) throw unavailable("钉钉会话回复未成功。");
      return "session:" + randomUUID();
    });
  } };
}
