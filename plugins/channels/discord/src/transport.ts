import { randomBytes } from "node:crypto";
import { failedPrecondition, invalidArgument, unavailable, VortexError, isVortexError, MAX_CHANNEL_MESSAGE_MEDIA_BYTES, type ChannelDeliverInput } from "@vortex-of-ai/ai-law-contracts";
import {
  ChannelSocket, channelEndpoint, collectInboundMedia, decodeAttachmentData, downloadChannelMedia,
  encodeMultipartFormData, jsonBody, list, object, requestJson, retryLimited, sanitizeFilename, string,
  type SocketChannelIO, type SocketDelivery, type SocketTiming, type WireObject,
} from "@shiko-ai/channel-shared/socket";
import { DISCORD_MEDIA_HOSTS, DISCORD_GATEWAY_HOSTS, PLUGIN_MANIFEST } from "./contract.js";

export const snowflake = /^[0-9]{1,20}$/;
const mention = (userId: string) => new RegExp("<@!?" + userId + ">", "g");
const fatalCloseCodes = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const intents = (1 << 0) | (1 << 9) | (1 << 12);
const userAgent = { "user-agent": "DiscordBot (https://github.com/shiko-ai/market-of-ai, " + PLUGIN_MANIFEST.version + ")" };

type Credentials = { botToken?: string; allowedGuilds?: string; allowedChannels?: string; allowedUsers?: string };
export interface DiscordDelivery extends ChannelDeliverInput { approvalId?: string }
type Options = SocketTiming & { apiBaseUrl?: string; gatewayUrl?: string };

export function discordTransport(io: SocketChannelIO, credentials: Credentials, options: Options) {
  const headers = { ...userAgent, authorization: "Bot " + credentials.botToken };
  const api = channelEndpoint(options.apiBaseUrl ?? "https://discord.com", "https:", ["discord.com"],
    options.apiBaseUrl && new URL(options.apiBaseUrl).origin);
  const fixtureGateway = options.gatewayUrl && new URL(options.gatewayUrl).origin;
  const guilds = new Set(credentials.allowedGuilds?.split(/[\s,]+/).filter(Boolean));
  const channels = new Set(credentials.allowedChannels?.split(/[\s,]+/).filter(Boolean));
  const users = new Set(credentials.allowedUsers?.split(/[\s,]+/).filter(Boolean));
  const request = (path: string, signal: AbortSignal, init: Parameters<typeof requestJson>[3] = {}, beforeSend?: () => void) =>
    retryLimited(signal, () => {
      beforeSend?.();
      return requestJson(io.fetch, new URL("/api/v10" + path, api), signal,
        { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), ...headers } });
    });
  const allowedChannel = (guildId: string, channelId: string, parentId?: string) =>
    !guildId || ((!guilds.size || guilds.has(guildId)) && (!channels.size || channels.has(channelId) || Boolean(parentId && channels.has(parentId))));

  let sessionId = "", sequence: number | null = null, resumeUrl = "", botId = "";
  const threadParents = new Map<string, string>();
  const reset = () => { sessionId = resumeUrl = ""; sequence = null; threadParents.clear(); };

  function channelAllowed(guildId: string, chatId: string, senderId: string) {
    return snowflake.test(chatId) && snowflake.test(senderId) && (!users.size || users.has(senderId))
      && allowedChannel(guildId, chatId, threadParents.get(chatId));
  }

  async function receiveMessage(message: WireObject, signal: AbortSignal) {
    const author = object(message.author), guildId = string(message.guild_id), chatId = string(message.channel_id);
    const senderId = string(author.id), messageId = string(message.id);
    if (!channelAllowed(guildId, chatId, senderId) || !snowflake.test(messageId) ||
      author.bot === true || message.webhook_id || senderId === botId) return;
    const content = string(message.content);
    const replied = object(message.referenced_message);
    if (guildId && !list(message.mentions).some(user => object(user).id === botId) && object(replied.author).id !== botId) return;
    const text = content.replace(mention(botId), "").trim();
    const files = list(message.attachments);
    const quoted = string(replied.content).trim();
    const body = [text, ...(quoted && !/^\/(approve|deny|pair)\b/.test(text) ? ["> " + quoted.replaceAll("\n", "\n> ")] : [])]
      .filter(Boolean).join("\n");
    await io.receive({ chatId, messageId, senderId, senderName: string(author.global_name) || string(author.username),
      privateChat: !guildId, text: body }, files.length ? () => collectInboundMedia(files.map(value => {
      const file = object(value);
      return { filename: string(file.filename), mimeType: string(file.content_type) || undefined,
        kind: typeof file.duration_secs === "number" ? "audio" : "file",
        bytes: typeof file.size === "number" ? file.size : undefined,
        durationSec: typeof file.duration_secs === "number" ? file.duration_secs : undefined,
        width: typeof file.width === "number" ? file.width : undefined, height: typeof file.height === "number" ? file.height : undefined,
        load: maxBytes => downloadChannelMedia(io.fetch, string(file.url),
          { hosts: DISCORD_MEDIA_HOSTS, localOrigin: options.apiBaseUrl && api.origin, signal, maxBytes }) };
    }), signal) : undefined);
  }

  async function interaction(message: WireObject, signal: AbortSignal) {
    const data = object(message.data), sender = object(object(message.member).user ?? message.user);
    const command = /^shiko:(approve|deny):([A-Za-z0-9_-]{1,64})$/.exec(string(data.custom_id));
    const messageId = string(message.id), chatId = string(message.channel_id), guildId = string(message.guild_id), senderId = string(sender.id);
    const token = string(message.token);
    if (message.type !== 3 || data.component_type !== 2 || !command || !snowflake.test(messageId) ||
      !/^[\w.-]{1,512}$/.test(token) || object(object(message.message).author).id !== botId || sender.bot === true) return;
    const allowed = channelAllowed(guildId, chatId, senderId) && io.isBound(chatId);
    const path = "/api/v10/interactions/" + messageId + "/" + encodeURIComponent(token) + "/callback";
    await requestJson(io.fetch, new URL(path, api), signal, jsonBody(allowed
      ? { type: 6 } : { type: 4, data: { content: "此会话没有处理该审批的权限。", flags: 64 } }, userAgent));
    if (allowed) await io.receive({
      chatId, messageId, senderId, senderName: string(sender.global_name) || string(sender.username),
      privateChat: !guildId, text: "/" + command[1] + " " + command[2],
    });
  }

  const socket = new ChannelSocket({
    ...options, agent: io.agent, state: io.state,
    async endpoint(signal) {
      const raw = sessionId && resumeUrl ? resumeUrl
        : string((await request("/gateway/bot", signal)).url);
      const url = channelEndpoint(raw, "wss:", DISCORD_GATEWAY_HOSTS, fixtureGateway);
      url.searchParams.set("v", "10");
      url.searchParams.set("encoding", "json");
      return url;
    },
    protocol(session) {
      let awaiting = false, hasHello = false, authenticated = false;
      const beat = () => { awaiting = true; session.send({ op: 1, d: sequence }); };
      return {
        frame(frame) {
          const data = object(frame.d);
          if (typeof frame.s === "number") sequence = frame.s;
          switch (frame.op) {
            case 10: {
              const interval = data.heartbeat_interval;
              if (hasHello || typeof interval !== "number" || interval <= 0) return;
              hasHello = true;
              session.heartbeat(interval, () => { if (awaiting) session.reconnect(); else beat(); }, Math.random() * interval);
              session.send(sessionId && sequence !== null
                ? { op: 6, d: { token: credentials.botToken, session_id: sessionId, seq: sequence } }
                : { op: 2, d: { token: credentials.botToken, intents, properties: { os: process.platform, browser: "Shiko", device: "Shiko" } } });
              break;
            }
            case 1: beat(); break;
            case 11: awaiting = false; break;
            case 7: session.reconnect(); break;
            case 9:
              if (frame.d !== true) reset();
              session.reconnect(1000 + Math.random() * 4000);
              break;
            case 0:
              if (frame.t === "READY" && hasHello) {
                botId = string(object(data.user).id);
                sessionId = string(data.session_id);
                resumeUrl = string(data.resume_gateway_url);
                if (!snowflake.test(botId) || !sessionId) return session.reconnect();
                // Validate the resume URL before retaining a session that depends on it.
                channelEndpoint(resumeUrl, "wss:", DISCORD_GATEWAY_HOSTS, fixtureGateway);
                authenticated = true;
                session.ready();
              } else if (frame.t === "RESUMED" && hasHello && sessionId) {
                authenticated = true;
                session.ready();
              } else if (authenticated) {
                if (frame.t === "MESSAGE_CREATE") void receiveMessage(data, session.signal).catch(() => {});
                if (frame.t === "INTERACTION_CREATE") void interaction(data, session.signal).catch(() => {});
                const threads = frame.t === "GUILD_CREATE" || frame.t === "THREAD_LIST_SYNC" ? list(data.threads)
                  : frame.t === "THREAD_CREATE" || frame.t === "THREAD_UPDATE" ? [data] : [];
                for (const thread of threads) {
                  const { id, parent_id } = object(thread);
                  if (typeof id === "string" && typeof parent_id === "string") threadParents.set(id, parent_id);
                }
                if (frame.t === "THREAD_DELETE") threadParents.delete(string(data.id));
              }
          }
        },
        close(code) {
          if (fatalCloseCodes.has(code)) session.fail("Discord Gateway 拒绝鉴权或 Intents。");
          if (code === 4007 || code === 4009 || code === 1000 || code === 1001) reset();
        },
      };
    },
  });

  return { socket, async send(input: SocketDelivery<DiscordDelivery>, signal: AbortSignal, beforeSend: () => void) {
    const { externalChatId, replyToExternalId, first, text } = input;
    if (guilds.size || channels.size || users.size) {
      const channel = await request("/channels/" + externalChatId, signal, { method: "GET" });
      const guildId = string(channel.guild_id);
      if (channel.id !== externalChatId || (!guildId && channel.type !== 1) ||
        !allowedChannel(guildId, externalChatId, string(channel.parent_id)) ||
        (!guildId && users.size && !list(channel.recipients).some(user => users.has(string(object(user).id))))) {
        throw failedPrecondition("Discord 会话不在账号允许范围内。");
      }
    }
    if (replyToExternalId && !snowflake.test(replyToExternalId)) throw invalidArgument("Discord 引用消息 ID 无效。");
    const attachments = first ? (input.attachments ?? []).map(attachment => ({ data: decodeAttachmentData(attachment),
      filename: sanitizeFilename(attachment.filename, attachment.mimeType), mimeType: attachment.mimeType })) : [];
    const approvalId = first && "approvalId" in input ? input.approvalId : undefined;
    const payload = {
      ...(text ? { content: text } : {}),
      allowed_mentions: { parse: [], replied_user: false }, nonce: randomBytes(12).toString("hex"), enforce_nonce: true,
      ...(first && replyToExternalId ? { message_reference: { message_id: replyToExternalId, fail_if_not_exists: false } } : {}),
      ...(approvalId ? { components: [{ type: 1, components: [
        { type: 2, style: 3, label: "批准", custom_id: "shiko:approve:" + approvalId },
        { type: 2, style: 4, label: "拒绝", custom_id: "shiko:deny:" + approvalId },
      ] }] } : {}),
    };
    const endpoint = "/channels/" + externalChatId + "/messages";
    const post = async (body: Parameters<typeof requestJson>[3]) => {
      const messageId = string((await request(endpoint, signal, body, beforeSend)).id);
      if (!snowflake.test(messageId)) throw unavailable("Discord 未返回有效的消息回执。");
      return messageId;
    };
    if (!attachments.length) return post(jsonBody(payload));
    const multipart = (message: WireObject, files: typeof attachments) => {
      const { contentType, body } = encodeMultipartFormData([
        { name: "payload_json", mimeType: "application/json", data: JSON.stringify({
          ...message, attachments: files.map(({ filename }, id) => ({ id, filename })),
        }) },
        ...files.map((file, id) => ({ ...file, name: `files[${id}]` })),
      ]);
      return { method: "POST", headers: { "content-type": contentType }, body };
    };
    const full = multipart(payload, attachments);
    if (full.body.byteLength <= MAX_CHANNEL_MESSAGE_MEDIA_BYTES) return post(full);
    const messageId = await post(multipart(payload, attachments.slice(0, -1)));
    try {
      const next = await post(multipart({ allowed_mentions: payload.allowed_mentions, nonce: randomBytes(12).toString("hex"), enforce_nonce: true }, attachments.slice(-1)));
      return { messageId, externalMessageIds: [messageId, next] };
    } catch (error) {
      throw new VortexError(isVortexError(error) ? error.code : "UNAVAILABLE", "Discord 附件未完整发送。",
        { ...(isVortexError(error) && error.details), deliveredExternalMessageIds: [messageId] });
    }
  } };
}
