import { invalidArgument, unauthorized, unavailable } from "@vortex-of-ai/ai-law-contracts";
import {
  ChannelSocket, channelEndpoint, jsonBody, list, object, rateLimited, requestJson, retryLimited, string,
  type SocketChannelIO, type SocketDelivery, type SocketTiming, type WireObject,
} from "@shiko-ai/channel-shared/socket";
import { PLUGIN_MANIFEST } from "./contract.js";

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
  const fixtureGateway = options.gatewayUrl && new URL(options.gatewayUrl).origin;
  let identity: { bot: string; team: string } | undefined;

  function call(method: string, signal: AbortSignal, data?: WireObject, token = credentials.botToken, beforeSend?: () => void) {
    return retryLimited(signal, async () => {
      beforeSend?.();
      const headers = { authorization: "Bearer " + token };
      const result = await requestJson(io.fetch, new URL("/api/" + method, api), signal, data ? jsonBody(data, headers)
        : { method: "POST", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body: "" });
      if (result.ok === true) return result;
      if (result.error === "ratelimited" || result.error === "rate_limited") throw rateLimited(1000);
      if (authErrors.has(string(result.error))) throw unauthorized("Slack 拒绝了令牌或应用权限。");
      throw unavailable("Slack Web API 拒绝了请求。");
    });
  }

  async function fileLink(data: unknown, signal: AbortSignal) {
    let file = object(data);
    if (!file.permalink && /^F[A-Z0-9]+$/.test(string(file.id))) {
      const url = new URL("/api/files.info", api);
      url.searchParams.set("file", string(file.id));
      const result = await retryLimited(signal, () => requestJson(io.fetch, url, signal,
        { method: "GET", headers: { authorization: "Bearer " + credentials.botToken } }));
      if (result.ok === true) file = object(result.file);
    }
    const name = string(file.title) || string(file.name) || "附件";
    const raw = string(file.permalink);
    if (URL.canParse(raw)) {
      const url = new URL(raw);
      if (url.protocol === "https:" && !url.username && !url.password && !url.port
        && (url.hostname === "slack.com" || url.hostname.endsWith(".slack.com"))) return name + " " + url.href;
    }
    return name;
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
    const files = io.isBound(channel) ? await Promise.all(list(event.files).slice(0, 10)
      .map(file => fileLink(file, signal).catch(() => "附件"))) : [];
    if (!signal.aborted) await io.receive({
      chatId: channel, messageId: messageKey(channel, ts, thread), senderId, privateChat,
      text: [text, ...files].filter(Boolean).join("\n"),
    });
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
      const url = channelEndpoint(string(result.url), "wss:", PLUGIN_MANIFEST.egressHosts.filter(host => host !== "slack.com"), fixtureGateway);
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

  return { socket, async send({ externalChatId, text, replyToExternalId }: SocketDelivery, signal: AbortSignal, beforeSend: () => void) {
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
    const result = await call("chat.postMessage", signal, {
      channel, text, ...(thread ? { thread_ts: thread } : {}),
      unfurl_links: false, unfurl_media: false, mrkdwn: false,
    }, credentials.botToken, beforeSend);
    const ts = string(result.ts);
    if (result.channel !== channel || !timestamp.test(ts)) throw unavailable("Slack 未返回有效的消息回执。");
    return messageKey(channel, ts, thread);
  } };
}
