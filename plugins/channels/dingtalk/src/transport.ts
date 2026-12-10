import { extname } from "node:path";
import { randomUUID } from "node:crypto";
import { isVortexError, unauthorized, unavailable } from "@vortex-of-ai/ai-law-contracts";
import {
  ChannelSocket, attachmentFailureNotice, channelEndpoint, collectInboundMedia, decodeAttachmentData, downloadChannelMedia,
  encodeMultipartFormData, jsonBody, jsonObject, list, object, rateLimited, rasterAttachment, remember, requestJson, sanitizeFilename,
  retryLimited, string, type ChannelMediaSource, type SocketChannelIO, type SocketDelivery, type SocketTiming, type WireObject,
} from "@shiko-ai/channel-shared/socket";
import { DINGTALK_MEDIA_HOSTS } from "./contract.js";

export const dingChatId = /^(dm|group):[A-Za-z0-9_$./+=-]{1,256}$/;
const robotTopic = "/v1.0/im/bot/messages/get";
const apiHost = "api.dingtalk.com", hookHost = "oapi.dingtalk.com", gatewayHost = "wss-open-connection.dingtalk.com";
type Credentials = { clientId?: string; clientSecret?: string };
type Options = SocketTiming & { apiBaseUrl?: string; gatewayUrl?: string; webhookBaseUrl?: string };

export function dingtalkTransport(io: SocketChannelIO, { clientId, clientSecret }: Credentials, options: Options) {
  const api = channelEndpoint(options.apiBaseUrl ?? "https://" + apiHost, "https:", [apiHost],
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

  async function withToken<T>(signal: AbortSignal, send: (token: string) => Promise<T>) {
    try { return await send(await token(signal)); }
    catch (error) {
      if (!isVortexError(error) || error.code !== "UNAUTHORIZED") throw error;
      access = undefined;
      return send(await token(signal));
    }
  }

  function media(content: WireObject, kind: ChannelMediaSource["kind"], signal: AbortSignal): ChannelMediaSource {
    const code = string(content.downloadCode) || string(content.pictureDownloadCode);
    const bytes = Number(content.fileSize);
    return {
      kind, filename: string(content.fileName) || undefined, bytes: Number.isFinite(bytes) && bytes >= 0 ? bytes : undefined,
      transcript: kind === "audio" ? string(content.recognition) || undefined : undefined,
      durationSec: typeof content.duration === "number" && content.duration >= 0 ? content.duration / 1000 : undefined,
      load: code ? async maxBytes => {
        const result = await withToken(signal, token => post("robot/messageFiles/download", { robotCode: clientId, downloadCode: code },
          signal, { "x-acs-dingtalk-access-token": token }));
        return downloadChannelMedia(io.fetch, string(result.downloadUrl), {
          hosts: DINGTALK_MEDIA_HOSTS, localOrigin: options.apiBaseUrl && api.origin, maxBytes, signal,
        });
      } : undefined,
    };
  }

  async function receive(message: WireObject, signal: AbortSignal) {
    const senderId = string(message.senderStaffId), messageId = string(message.msgId);
    const privateChat = message.conversationType === "1";
    if (!senderId || !messageId || (message.senderId && message.senderId === message.chatbotUserId) ||
      (!privateChat && (message.conversationType !== "2" || message.isInAtList === false)) ||
      (message.robotCode && message.robotCode !== clientId)) return;
    const chatId = privateChat ? "dm:" + senderId : "group:" + string(message.conversationId);
    if (!dingChatId.test(chatId)) return;
    const content = object(message.content), type = string(message.msgtype);
    const rich = type === "richText" ? list(content.richText).map(object) : [];
    const sources = rich.filter(part => part.downloadCode || part.pictureDownloadCode).map(part => media(part, "image", signal));
    if (type === "picture" || type === "audio" || type === "file") {
      sources.push(media(content, type === "picture" ? "image" : type, signal));
    }
    const text = type === "text" ? string(object(message.text).content).trim()
      : type === "richText" ? rich.map(part => string(part.text)).join("").trim()
      : type === "video" ? "[钉钉视频暂不支持转发，请在原渠道查看]" : "";
    if (!text && !sources.length) return;
    const expiresAt = message.sessionWebhookExpiredTime;
    if (typeof expiresAt === "number" && expiresAt > Date.now()) {
      try {
        const endpoint = channelEndpoint(string(message.sessionWebhook), "https:", [hookHost], localWebhook);
        if (endpoint.pathname === "/robot/sendBySession" && endpoint.searchParams.get("session")) {
          remember(replies, chatId + "\0" + messageId, { expiresAt, endpoint });
        }
      } catch { /* The OpenAPI path also supports replies without a session webhook. */ }
    }
    await io.receive({ chatId, messageId, privateChat, senderId, senderName: string(message.senderNick), text },
      sources.length ? () => collectInboundMedia(sources, signal) : undefined);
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
            void receive(jsonObject(data), session.signal).catch(() => {});
          }
        },
      };
    },
  });

  async function proactive(externalChatId: string, msgKey: string, params: WireObject, signal: AbortSignal, beforeSend: () => void) {
    const dm = externalChatId.startsWith("dm:");
    const target = externalChatId.slice(dm ? 3 : 6);
    const result = await withToken(signal, token => post(dm ? "robot/oToMessages/batchSend" : "robot/groupMessages/send", {
      robotCode: clientId, msgKey, msgParam: JSON.stringify(params),
      ...(dm ? { userIds: [target] } : { openConversationId: target }),
    }, signal, { "x-acs-dingtalk-access-token": token }, beforeSend));
    const key = string(result.processQueryKey);
    if (!key || list(result.invalidStaffIdList).length || list(result.flowControlledStaffIdList).length) {
      throw unavailable("钉钉未确认该会话的消息送达。");
    }
    return key;
  }

  return { socket, async send({ externalChatId, text, replyToExternalId, attachments }: SocketDelivery, signal: AbortSignal, beforeSend: () => void) {
    const session = replyToExternalId && replies.get(externalChatId + "\0" + replyToExternalId);
    const openText = (content: string) => proactive(externalChatId, "sampleText", { content }, signal, beforeSend);
    const plain = (content: string) => retryLimited(signal, async () => {
      if (!session || session.expiresAt <= Date.now()) return openText(content);
      beforeSend();
      const result = await requestJson(io.fetch, session.endpoint, signal, jsonBody({ msgtype: "text", text: { content } }));
      if (result.errcode === 130101) throw rateLimited(1000);
      if (result.errcode !== 0) throw unavailable("钉钉会话回复未成功。");
      return "session:" + randomUUID();
    });
    if (!attachments?.length) return plain(text);
    const externalMessageIds: string[] = [], warnings: string[] = [];
    if (text.trim()) {
      externalMessageIds.push(await openText(text).catch(error => {
        if (!session || !isVortexError(error) || (error.code !== "FORBIDDEN" && error.code !== "UNAUTHORIZED")) throw error;
        return plain(text);
      }));
    }
    for (const attachment of attachments) {
      try {
        const data = decodeAttachmentData(attachment), filename = sanitizeFilename(attachment.filename, attachment.mimeType);
        const image = rasterAttachment(attachment, data);
        const mediaId = await withToken(signal, async token => {
          const url = new URL("/media/upload", options.apiBaseUrl && api.protocol === "http:" ? api : "https://" + hookHost);
          url.searchParams.set("access_token", token);
          url.searchParams.set("type", image ? "image" : "file");
          const { body, contentType } = encodeMultipartFormData([{ name: "media", filename, data, mimeType: attachment.mimeType }]);
          beforeSend();
          const result = await requestJson(io.fetch, url, signal, { method: "POST", body, headers: { "content-type": contentType } });
          if (result.errcode === 40014 || result.errcode === 42001) throw unauthorized("钉钉访问令牌已失效。");
          if (result.errcode !== 0 || !string(result.media_id)) throw unavailable("钉钉素材上传未成功。");
          return string(result.media_id);
        });
        const params = image ? { photoURL: mediaId } : { mediaId, fileName: filename, fileType: extname(filename).slice(1) || "file" };
        externalMessageIds.push(await proactive(externalChatId, image ? "sampleImageMsg" : "sampleFile", params, signal, beforeSend));
      } catch (error) {
        signal.throwIfAborted();
        warnings.push(attachmentFailureNotice(attachment, "钉钉未确认送达，请检查企业机器人媒体权限和大小限制"));
      }
    }
    if (warnings.length) {
      try { externalMessageIds.push(await plain(warnings.join("\n"))); }
      catch (error) { if (!externalMessageIds.length) throw error; }
    }
    return { messageId: externalMessageIds[0], externalMessageIds, warnings };
  } };
}
