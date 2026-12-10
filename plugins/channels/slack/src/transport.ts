import { invalidArgument, MAX_CHANNEL_ATTACHMENTS_PER_MESSAGE, isVortexError, unauthorized, unavailable } from "@vortex-of-ai/ai-law-contracts";
import {
  ChannelSocket, attachmentFailureNotice, channelEndpoint, collectInboundMedia, decodeAttachmentData, downloadChannelMedia,
  jsonBody, list, object, rateLimited, requestJson, retryLimited, sanitizeFilename, string, withDeadline,
  type SocketChannelIO, type SocketDelivery, type SocketTiming, type WireObject,
} from "@shiko-ai/channel-shared/socket";
import { SLACK_FILE_HOSTS, SLACK_GATEWAY_HOSTS, SLACK_UPLOAD_HOSTS } from "./contract.js";

type Credentials = { appToken?: string; botToken?: string };
type Options = SocketTiming & { apiBaseUrl?: string; gatewayUrl?: string };
const conversation = /^[CDG][A-Z0-9]{2,}$/;
const user = /^[UW][A-Z0-9]{2,}$/;
const timestamp = /^\d{1,16}\.\d{6}$/;
const authErrors = new Set(["invalid_auth", "not_authed", "token_revoked", "account_inactive", "missing_scope", "not_allowed_token_type"]);

function messageKey(channel: string, ts: string, root?: string) {
  return channel + ":" + (root && root !== ts ? root + ":" : "") + ts;
}

export function slackTransport(io: SocketChannelIO, credentials: Credentials, options: Options) {
  const api = channelEndpoint(options.apiBaseUrl ?? "https://slack.com", "https:", ["slack.com"],
    options.apiBaseUrl && new URL(options.apiBaseUrl).origin);
  const fixtureMedia = options.apiBaseUrl && api.origin;
  const fixtureGateway = options.gatewayUrl && new URL(options.gatewayUrl).origin;
  let identity: { bot: string; team: string } | undefined;

  function call(method: string, signal: AbortSignal, data?: WireObject | URLSearchParams, token = credentials.botToken, beforeSend?: () => void) {
    return retryLimited(signal, async () => {
      beforeSend?.();
      const headers = { authorization: "Bearer " + token };
      const result = await requestJson(io.fetch, new URL("/api/" + method, api), signal, data && !(data instanceof URLSearchParams) ? jsonBody(data, headers)
        : { method: "POST", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body: data?.toString() ?? "" });
      if (result.ok === true) return result;
      if (result.error === "ratelimited" || result.error === "rate_limited") throw rateLimited(1000);
      const code = string(result.error);
      if (authErrors.has(code)) throw unauthorized("Slack 拒绝了令牌或应用权限。", { slackError: code });
      throw unavailable("Slack Web API 拒绝了请求。");
    });
  }

  async function fileMedia(data: unknown, signal: AbortSignal) {
    let file = object(data);
    if (!file.url_private_download && /^F[A-Z0-9]+$/.test(string(file.id))) {
      const url = new URL("/api/files.info", api);
      url.searchParams.set("file", string(file.id));
      const result = await retryLimited(signal, () => requestJson(io.fetch, url, signal,
        { method: "GET", headers: { authorization: "Bearer " + credentials.botToken } })).catch(() => ({} as WireObject));
      if (result.ok === true) file = { ...file, ...object(result.file) };
    }
    const mimeType = string(file.mimetype) || undefined;
    const filename = sanitizeFilename(string(file.name) || string(file.title), mimeType);
    const raw = string(file.permalink);
    let link = "";
    try {
      const url = channelEndpoint(raw, "https:", ["slack.com", "*.slack.com"]);
      link = " " + url.origin + url.pathname;
    } catch { /* Retain the filename if no trusted permalink is present. */ }
    const download = string(file.url_private_download) || string(file.url_private);
    return {
      kind: "file" as const, filename, mimeType, bytes: typeof file.size === "number" ? file.size : undefined,
      unavailableNote: `[附件 ${filename} 未下载，请检查 Slack files:read 权限或在原渠道查看]${link}`,
      load: download ? (maxBytes: number) => downloadChannelMedia(io.fetch, download, {
        hosts: SLACK_FILE_HOSTS, localOrigin: fixtureMedia, headers: { authorization: "Bearer " + credentials.botToken }, signal, maxBytes,
      }) : undefined,
    };
  }

  async function inbound(payload: WireObject, signal: AbortSignal) {
    if (payload.type !== "event_callback" || !identity || (payload.team_id && payload.team_id !== identity.team)) return;
    const event = object(payload.event);
    const channel = string(event.channel), senderId = string(event.user), ts = string(event.ts), thread = string(event.thread_ts);
    const privateChat = channel.startsWith("D");
    if (!conversation.test(channel) || !user.test(senderId) || !timestamp.test(ts) || (thread && !timestamp.test(thread))
      || senderId === identity.bot || event.bot_id || (event.subtype && event.subtype !== "file_share")) return;
    if (privateChat ? event.type !== "message" : event.type !== "app_mention") return;
    const text = string(event.text).replace(new RegExp("<@" + identity.bot + ">", "g"), "").trim();
    const files = list(event.files);
    if (!signal.aborted) await io.receive({ chatId: channel, messageId: messageKey(channel, ts, thread), senderId, privateChat, text },
      files.length ? async () => {
        const sources = [];
        for (const file of files.slice(0, MAX_CHANNEL_ATTACHMENTS_PER_MESSAGE)) sources.push(await fileMedia(file, signal));
        const media = await collectInboundMedia(sources, signal);
        if (files.length > sources.length) media.notices.push("[每条消息最多接收 10 个附件，其余附件请在 Slack 查看]");
        return media;
      } : undefined);
  }

  const socket = new ChannelSocket({
    ...options, agent: io.agent, state: io.state,
    async endpoint(signal) {
      if (!identity) {
        const auth = await call("auth.test", signal);
        const bot = string(auth.user_id), team = string(auth.team_id);
        if (!user.test(bot) || !team) throw unauthorized("Slack Bot Token 未返回有效身份。");
        identity = { bot, team };
      }
      const result = await call("apps.connections.open", signal, undefined, credentials.appToken);
      const url = channelEndpoint(string(result.url), "wss:", SLACK_GATEWAY_HOSTS, fixtureGateway);
      if (!url.searchParams.get("ticket")) throw unauthorized("Slack 未返回有效的 Socket Mode 票据。");
      return url;
    },
    protocol(session) {
      let hello = false;
      return {
        open: () => session.keepAlive(options.heartbeatMs ?? 30_000),
        frame(frame) {
          if (frame.type === "hello" && !hello) {
            hello = true;
            session.ready();
          }
          if (frame.type === "disconnect") session.reconnect();
          const id = string(frame.envelope_id);
          if (!hello || !id) return;
          session.send({ envelope_id: id });
          if (frame.type === "events_api") void inbound(object(frame.payload), session.signal).catch(() => {});
        },
      };
    },
  });

  return { socket, async send({ externalChatId, text, replyToExternalId, attachments }: SocketDelivery, signal: AbortSignal, beforeSend: () => void) {
    let channel = externalChatId;
    if (user.test(channel)) {
      const result = await call("conversations.open", signal, { users: channel }, credentials.botToken, beforeSend);
      channel = string(object(result.channel).id);
    }
    if (!conversation.test(channel)) throw unavailable("Slack 未返回有效的会话。");
    let thread: string | undefined;
    if (replyToExternalId) {
      const [chat, root, item, extra] = replyToExternalId.split(":");
      if (chat !== channel || !timestamp.test(root ?? "") || (item !== undefined && !timestamp.test(item)) || extra !== undefined) {
        throw invalidArgument("Slack 引用消息必须来自同一会话。");
      }
      thread = root;
    }
    const postText = async (body: string) => {
      const result = await call("chat.postMessage", signal, {
        channel, text: body, ...(thread ? { thread_ts: thread } : {}),
        unfurl_links: false, unfurl_media: false, mrkdwn: false,
      }, credentials.botToken, beforeSend);
      const ts = string(result.ts);
      if (result.channel !== channel || !timestamp.test(ts)) throw unavailable("Slack 未返回有效的消息回执。");
      return messageKey(channel, ts, thread);
    };
    if (!attachments?.length) return postText(text);
    const warnings: string[] = [], staged: { id: string; title: string; attachment: typeof attachments[number] }[] = [];
    const uploadWarning = (attachment: typeof attachments[number], error: unknown) =>
      attachmentFailureNotice(attachment, isVortexError(error) && error.details?.slackError
        ? "请检查 Slack 应用的 files:write 权限" : "Slack 未完成附件上传或确认");
    for (const attachment of attachments) {
      try {
        const data = decodeAttachmentData(attachment), filename = sanitizeFilename(attachment.filename, attachment.mimeType);
        const result = await call("files.getUploadURLExternal", signal, new URLSearchParams({
          filename, length: String(data.length),
        }), credentials.botToken, beforeSend);
        const id = string(result.file_id), url = channelEndpoint(string(result.upload_url), "https:", SLACK_UPLOAD_HOSTS, fixtureMedia);
        if (!id) throw unavailable("Slack 未返回文件 ID。");
        await withDeadline(signal, async deadline => {
          beforeSend();
          const response = await io.fetch(url, { method: "POST", headers: { "content-type": "application/octet-stream" },
            body: data, signal: deadline, redirect: "error" });
          await response.body?.cancel();
          if (!response.ok) throw unavailable("Slack 文件上传失败。");
        });
        staged.push({ id, title: filename, attachment });
      } catch (error) {
        signal.throwIfAborted();
        warnings.push(uploadWarning(attachment, error));
      }
    }
    if (staged.length) {
      try {
        const result = await call("files.completeUploadExternal", signal, {
          files: staged.map(({ id, title }) => ({ id, title })), channel_id: channel, ...(thread && { thread_ts: thread }),
          initial_comment: [text, ...warnings].filter(Boolean).join("\n") || undefined,
        }, credentials.botToken, beforeSend);
        const confirmed = new Set(list(result.files).map(file => string(object(file).id)));
        const externalMessageIds = staged.filter(file => confirmed.has(file.id)).map(file => file.id);
        if (!externalMessageIds.length) throw unavailable("Slack 未返回文件分享回执。");
        for (const file of staged) {
          if (!confirmed.has(file.id)) warnings.push(`[无法确认 Slack 已分享附件 ${file.title}，请在 Slack 或 Shiko 中查看]`);
        }
        return { messageId: externalMessageIds[0], externalMessageIds, warnings };
      } catch (error) {
        signal.throwIfAborted();
        for (const file of staged) warnings.push(isVortexError(error) && error.details?.slackError
          ? uploadWarning(file.attachment, error) : `[无法确认 Slack 已分享附件 ${file.title}，请在 Slack 或 Shiko 中查看]`);
      }
    }
    const messageId = await postText([text, ...warnings].filter(Boolean).join("\n"));
    return { messageId, warnings };
  } };
}
