import { createDecipheriv, createHash, randomUUID } from "node:crypto";
import { invalidArgument, isVortexError, unavailable } from "@vortex-of-ai/ai-law-contracts";
import {
  ChannelSocket, attachmentFailureNotice, channelEndpoint, collectInboundMedia, decodeAttachmentData, downloadChannelMedia,
  list, object, rateLimited, rasterAttachment, remember, retryLimited, sanitizeFilename, string, withDeadline,
  type ChannelMediaSource,
  type SocketChannelIO, type SocketDelivery, type SocketTiming, type WireObject,
} from "@shiko-ai/channel-shared/socket";
import { WECOM_GATEWAY_HOST, WECOM_MEDIA_HOSTS } from "./contract.js";

export const wecomChatId = /^(dm|group):\S{1,256}$/u;
type Credentials = { botId?: string; secret?: string };
type Options = SocketTiming & { gatewayUrl?: string };
type Request = (cmd: string, body: WireObject | undefined, signal: AbortSignal, reqId?: string) =>
  Promise<{ reqId: string; body: WireObject }>;
const chunkSize = 512 * 1024;

function decryptMedia(data: Buffer, aeskey: string) {
  const key = Buffer.from(aeskey.trim(), "base64");
  if (key.length !== 32) throw invalidArgument("企业微信附件密钥长度无效。");
  const decipher = createDecipheriv("aes-256-cbc", key, key.subarray(0, 16)).setAutoPadding(false);
  const clear = Buffer.concat([decipher.update(data), decipher.final()]);
  const padding = clear.at(-1) ?? 0;
  if (padding < 1 || padding > 32 || padding >= clear.length || clear.subarray(-padding).some(byte => byte !== padding)) {
    throw invalidArgument("企业微信附件填充无效。");
  }
  return clear.subarray(0, -padding);
}

export function wecomTransport(io: SocketChannelIO, { botId, secret }: Credentials, options: Options) {
  const gateway = channelEndpoint(options.gatewayUrl ?? "wss://" + WECOM_GATEWAY_HOST, "wss:", [WECOM_GATEWAY_HOST],
    options.gatewayUrl && new URL(options.gatewayUrl).origin);
  const localOrigin = gateway.protocol === "ws:" ? gateway.origin.replace(/^ws:/, "http:") : undefined;
  const replyIds = new Map<string, { reqId: string; expiresAt: number }>();
  let request: Request | undefined;

  function media(item: WireObject, kind: ChannelMediaSource["kind"], signal: AbortSignal): ChannelMediaSource {
    const url = string(item.url), aeskey = string(item.aeskey);
    return {
      kind, filename: string(item.filename) || string(item.file_name) || undefined,
      transcript: kind === "audio" ? string(item.content).trim() || undefined : undefined,
      load: url ? async maxBytes => {
        const { data, mimeType } = await downloadChannelMedia(io.fetch, url, {
          hosts: WECOM_MEDIA_HOSTS, localOrigin, signal, maxBytes: maxBytes + (aeskey ? 32 : 0),
        });
        return { data: aeskey ? decryptMedia(data, aeskey) : data, mimeType };
      } : undefined,
    };
  }

  async function receive(reqId: string, message: WireObject, signal: AbortSignal) {
    const privateChat = message.chattype === "single", senderId = string(object(message.from).userid);
    const messageId = string(message.msgid), chatId = privateChat ? "dm:" + senderId : "group:" + string(message.chatid);
    if (message.aibotid !== botId || message.compat_info || !reqId || !messageId || !senderId || !wecomChatId.test(chatId)
      || (!privateChat && message.chattype !== "group")) return;
    const type = string(message.msgtype);
    const mixed = type === "mixed" ? list(object(message.mixed).msg_item).map(object) : [];
    const text = type === "text" ? string(object(message.text).content)
      : type === "mixed" ? mixed.map(item => string(object(item.text).content)).filter(Boolean).join("\n")
      : type === "video" ? "[企业微信视频暂不支持转发，请在原渠道查看]" : "";
    const sources = mixed.filter(item => item.msgtype === "image").map(item => media(object(item.image), "image", signal));
    if (type === "image" || type === "file" || type === "voice") {
      sources.push(media(object(message[type]), type === "voice" ? "audio" : type, signal));
    }
    if (!text.trim() && !sources.length) return;
    remember(replyIds, chatId + "\0" + messageId, { reqId, expiresAt: Date.now() + 86_400_000 });
    await io.receive({ chatId, messageId, senderId, privateChat, text: text.trim() },
      sources.length ? () => collectInboundMedia(sources, signal) : undefined);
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
            return { reqId, body: object(frame.body) };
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
          if (frame.cmd === "aibot_msg_callback") void receive(reqId, body, session.signal).catch(() => {});
          if (frame.cmd === "aibot_event_callback" && body.aibotid === botId && object(body.event).eventtype === "disconnected_event") {
            session.fail("企业微信机器人已由另一条长连接接管。");
          }
        },
      };
    },
  });

  return { socket, async send({ externalChatId, text, replyToExternalId, first, attachments }: SocketDelivery, signal: AbortSignal, beforeSend: () => void) {
    const reply = first && replyToExternalId && replyIds.get(externalChatId + "\0" + replyToExternalId);
    const dm = externalChatId.startsWith("dm:");
    const externalMessageIds: string[] = [], warnings: string[] = [];
    const command = (cmd: string, payload: WireObject, reqId?: string) => retryLimited(signal, () => {
      beforeSend();
      if (!request) throw unavailable("企业微信长连接暂不可用。");
      return request(cmd, payload, signal, reqId);
    });
    const post = async (body: WireObject) => {
      const receipt = reply && !externalMessageIds.length && reply.expiresAt > Date.now()
        ? await command("aibot_respond_msg", body, reply.reqId)
        : await command("aibot_send_msg", { ...body, chatid: externalChatId.slice(dm ? 3 : 6), chat_type: dm ? 1 : 2 });
      externalMessageIds.push(receipt.reqId);
    };
    const markdown = (content: string) => post({ msgtype: "markdown", markdown: { content } });
    if (text.trim()) await markdown(text);
    for (const attachment of attachments ?? []) {
      try {
        const data = decodeAttachmentData(attachment);
        const type = rasterAttachment(attachment, data) ? "image" : "file";
        const total = Math.ceil(data.length / chunkSize);
        const init = await command("aibot_upload_media_init", { type, filename: sanitizeFilename(attachment.filename, attachment.mimeType),
          total_size: data.length, total_chunks: total, md5: createHash("md5").update(data).digest("hex") });
        const upload = string(init.body.upload_id);
        if (!upload) throw unavailable("企业微信未返回附件上传 ID。");
        for (let index = 0; index < total; index++) {
          await command("aibot_upload_media_chunk", {
            upload_id: upload, chunk_index: index + 1, base64_data: data.subarray(index * chunkSize, (index + 1) * chunkSize).toString("base64"),
          });
        }
        const finish = await command("aibot_upload_media_finish", { upload_id: upload });
        const mediaId = string(finish.body.media_id);
        if (!mediaId) throw unavailable("企业微信未返回附件素材 ID。");
        await post({ msgtype: type, [type]: { media_id: mediaId } });
      } catch (error) {
        signal.throwIfAborted();
        warnings.push(attachmentFailureNotice(attachment, "企业微信未确认附件送达，请检查机器人权限与大小限制"));
      }
    }
    if (warnings.length) {
      try { await markdown(warnings.join("\n")); }
      catch (error) { if (!externalMessageIds.length) throw error; }
    }
    return { messageId: externalMessageIds[0], externalMessageIds, warnings };
  } };
}
