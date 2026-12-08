import { randomUUID } from "node:crypto";
import { isVortexError, unavailable } from "@vortex-of-ai/ai-law-contracts";
import {
  ChannelSocket, channelEndpoint, list, object, rateLimited, remember, retryLimited, string, withDeadline,
  type SocketChannelIO, type SocketDelivery, type SocketTiming, type WireObject,
} from "@shiko-ai/channel-shared/socket";
import { PLUGIN_MANIFEST } from "./contract.js";

export const wecomChatId = /^(dm|group):\S{1,256}$/u;
type Credentials = { botId?: string; secret?: string };
type Options = SocketTiming & { gatewayUrl?: string };
type Request = (cmd: string, body: WireObject | undefined, signal: AbortSignal, reqId?: string) => Promise<string>;

export function wecomTransport(io: SocketChannelIO, { botId, secret }: Credentials, options: Options) {
  const gateway = channelEndpoint(options.gatewayUrl ?? "wss://openws.work.weixin.qq.com", "wss:", PLUGIN_MANIFEST.egressHosts,
    options.gatewayUrl && new URL(options.gatewayUrl).origin);
  const replyIds = new Map<string, { reqId: string; expiresAt: number }>();
  let request: Request | undefined;

  function receive(reqId: string, message: WireObject) {
    const privateChat = message.chattype === "single", senderId = string(object(message.from).userid);
    const messageId = string(message.msgid), chatId = privateChat ? "dm:" + senderId : "group:" + string(message.chatid);
    if (message.aibotid !== botId || message.compat_info || !reqId || !messageId || !senderId || !wecomChatId.test(chatId)
      || (!privateChat && message.chattype !== "group")) return;
    const text = message.msgtype === "text" ? string(object(message.text).content)
      : message.msgtype === "voice" ? string(object(message.voice).content)
      : message.msgtype === "mixed" ? list(object(message.mixed).msg_item)
        .map(item => string(object(object(item).text).content)).filter(Boolean).join("\n") : "";
    if (!text.trim()) return;
    remember(replyIds, chatId + "\0" + messageId, { reqId, expiresAt: Date.now() + 86_400_000 });
    void io.receive({ chatId, messageId, senderId, privateChat, text: text.trim() });
  }

  const socket = new ChannelSocket({
    ...options, endpoint: () => gateway, agent: io.agent, state: io.state,
    protocol(session) {
      let authenticated = false, heartbeatPending = false;
      const pending = new Map<string, (frame: WireObject) => void>();
      const send: Request = (cmd, body, signal, reqId = randomUUID()) =>
        withDeadline(AbortSignal.any([signal, session.signal]), async deadline => {
          try {
            const frame = await new Promise<WireObject>((resolve, reject) => {
              const aborted = () => reject(deadline.reason);
              pending.set(reqId, value => { deadline.removeEventListener("abort", aborted); resolve(value); });
              deadline.addEventListener("abort", aborted, { once: true });
              try {
                session.send({ cmd, headers: { req_id: reqId }, ...(body === undefined ? {} : { body }) });
              } catch (error) {
                deadline.removeEventListener("abort", aborted);
                reject(error);
              }
            });
            if (frame.errcode === 45009) throw rateLimited(1000);
            if (frame.errcode !== 0) throw unavailable("企业微信拒绝了机器人请求。", { rejected: true });
            return reqId;
          } finally {
            pending.delete(reqId);
          }
        }, options.handshakeMs);
      session.signal.addEventListener("abort", () => { if (request === send) request = undefined; }, { once: true });
      return {
        open() {
          void send("aibot_subscribe", { bot_id: botId, secret }, session.signal).then(() => {
            if (session.signal.aborted) return;
            authenticated = true;
            request = send;
            session.ready();
            session.heartbeat(options.heartbeatMs ?? 30_000, () => {
              if (heartbeatPending) return session.reconnect();
              heartbeatPending = true;
              void send("ping", undefined, session.signal).then(() => { heartbeatPending = false; }, () => {
                if (!session.signal.aborted) session.reconnect();
              });
            });
          }, error => {
            if (session.signal.aborted) return;
            const details = isVortexError(error) ? error.details : undefined;
            if (details?.rejected) session.fail("企业微信智能机器人鉴权失败。");
            else session.reconnect(typeof details?.retryAfterMs === "number" ? details.retryAfterMs : undefined);
          });
        },
        frame(frame) {
          const reqId = string(object(frame.headers).req_id), body = object(frame.body);
          if (!frame.cmd && typeof frame.errcode === "number") pending.get(reqId)?.(frame);
          if (!authenticated) return;
          if (frame.cmd === "aibot_msg_callback") receive(reqId, body);
          if (frame.cmd === "aibot_event_callback" && body.aibotid === botId && object(body.event).eventtype === "disconnected_event") {
            session.fail("企业微信机器人已由另一条长连接接管。");
          }
        },
      };
    },
  });

  return { socket, async send({ externalChatId, text, replyToExternalId, first }: SocketDelivery, signal: AbortSignal, beforeSend: () => void) {
    const reply = first && replyToExternalId && replyIds.get(externalChatId + "\0" + replyToExternalId);
    const dm = externalChatId.startsWith("dm:");
    return retryLimited(signal, async () => {
      beforeSend();
      if (!request) throw unavailable("企业微信长连接暂不可用。");
      const body = { msgtype: "markdown", markdown: { content: text } };
      if (reply && reply.expiresAt > Date.now()) return request("aibot_respond_msg", body, signal, reply.reqId);
      return request("aibot_send_msg", { ...body, chatid: externalChatId.slice(dm ? 3 : 6), chat_type: dm ? 1 : 2 }, signal);
    });
  } };
}
