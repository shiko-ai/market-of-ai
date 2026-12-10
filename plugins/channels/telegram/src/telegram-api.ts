import {
  collectInboundMedia, decodeAttachmentData, downloadChannelMedia, encodeMultipartFormData, rasterAttachment, sanitizeFilename,
  type ChannelFetch, type ChannelMediaSource,
} from "@shiko-ai/channel-shared";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_CHANNEL_ATTACHMENT_MAX_BYTES, invalidArgument, isVortexError, unavailable, VortexError, type ChannelDeliverInput } from "@vortex-of-ai/ai-law-contracts";
import { TELEGRAM_API_HOST } from "./contract.js";

const MESSAGE_LIMIT = 4000;

export interface TelegramBot {
  id: number;
  first_name: string;
  username?: string;
}

export interface TelegramSender extends TelegramBot {
  last_name?: string;
}

type TelegramFile = { file_id: string; file_size?: number; file_name?: string; mime_type?: string; duration?: number; width?: number; height?: number };

export interface TelegramMessage {
  message_id: number;
  chat: { id: number; type: string };
  from?: TelegramSender;
  text?: string;
  caption?: string;
  photo?: TelegramFile[];
  audio?: TelegramFile;
  voice?: TelegramFile;
  document?: TelegramFile;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

type TelegramResponse<T> =
  | { ok: true; result: T }
  | { ok: false; error_code?: number; description?: string; parameters?: { retry_after?: number } };

export function redactToken(text: string, token?: string): string {
  const clean = text.replace(/\/bot[^/\s]+\//gi, "/bot<redacted>/");
  return token ? clean.replaceAll(token, "<redacted>") : clean;
}

function* splitMessage(text: string): Generator<string> {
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

export class TelegramApi {
  constructor(private readonly apiBaseUrl = "https://" + TELEGRAM_API_HOST,
    private readonly requestFetch: ChannelFetch = (url, init) => fetch(url, init)) {}

  getMe(token: string, signal?: AbortSignal): Promise<TelegramBot> {
    return this.request(token, "getMe", {}, signal);
  }

  getUpdates(token: string, options: { offset?: number; timeoutSec: number; signal: AbortSignal }): Promise<TelegramUpdate[]> {
    const { offset, timeoutSec, signal } = options;
    return this.request(token, "getUpdates", {
      offset,
      timeout: timeoutSec,
      allowed_updates: ["message"],
    }, signal, (timeoutSec + 10) * 1000);
  }

  async sendMessage(token: string, options: {
    chatId: string;
    text: string;
    replyToMessageId?: string;
    signal?: AbortSignal;
    beforeSend?: () => void;
  }): Promise<string[]> {
    const { chatId, text, replyToMessageId, signal, beforeSend } = options;
    const replyId = replyToMessageId === undefined ? undefined : Number(replyToMessageId);
    if (replyId !== undefined && !Number.isSafeInteger(replyId)) {
      throw invalidArgument("Telegram reply message ID is out of range.");
    }
    const externalMessageIds: string[] = [];
    for (const chunk of splitMessage(text)) {
      const body = {
        chat_id: chatId,
        text: chunk,
        ...(replyId === undefined ? {} : { reply_parameters: { message_id: replyId } }),
      };
      const send = () => {
        beforeSend?.();
        return this.request<{ message_id: number }>(token, "sendMessage", body, signal);
      };
      try {
        const sent = await send().catch(async (error: unknown) => {
          const retryAfterMs = isVortexError(error) ? error.details?.retryAfterMs : undefined;
          if (typeof retryAfterMs !== "number") throw error;
          await delay(retryAfterMs, undefined, { signal });
          return send();
        });
        externalMessageIds.push(String(sent.message_id));
      } catch (error) {
        if (isVortexError(error) && !externalMessageIds.length) throw error;
        const code = isVortexError(error) ? error.code : "UNAVAILABLE";
        const reason = error instanceof Error || isVortexError(error) ? error.message : String(error);
        const existingDetails = isVortexError(error) ? error.details : undefined;
        const details = externalMessageIds.length
          ? { ...existingDetails, deliveredExternalMessageIds: externalMessageIds }
          : existingDetails;
        throw new VortexError(code, redactToken(reason, token), details);
      }
    }
    return externalMessageIds;
  }

  async messageMedia(token: string, message: TelegramMessage, signal: AbortSignal) {
    const photos = Array.isArray(message.photo) ? message.photo : [];
    const photo = photos.reduce<TelegramFile | undefined>((best, file) => {
      if (!file?.file_id || (file.file_size ?? 0) > DEFAULT_CHANNEL_ATTACHMENT_MAX_BYTES) return best;
      return !best || (file.width ?? 0) * (file.height ?? 0) >= (best.width ?? 0) * (best.height ?? 0) ? file : best;
    }, undefined);
    const sources: ChannelMediaSource[] = [];
    for (const [kind, file] of [["image", photo ?? photos.at(-1)], ["audio", message.voice ?? message.audio], ["file", message.document]] as const) {
      if (!file) continue;
      sources.push({ kind, filename: file.file_name, mimeType: file.mime_type, bytes: file.file_size, width: file.width, height: file.height,
        durationSec: file.duration, load: maxBytes => this.downloadFile(token, file.file_id, maxBytes, signal) });
    }
    return collectInboundMedia(sources, signal);
  }

  private async downloadFile(token: string, id: string, maxBytes: number, signal: AbortSignal) {
    const { file_path: path, file_size: size } = await this.request<{ file_path?: string; file_size?: number }>(token, "getFile", { file_id: id }, signal);
    if (!path || !path.split("/").every(part => /^[\w.-]{1,256}$/.test(part) && part !== "." && part !== "..")) {
      throw invalidArgument("Telegram 返回了无效的文件路径。");
    }
    if ((size ?? 0) > maxBytes) throw invalidArgument("Telegram 附件超过大小限额。");
    const base = new URL(this.apiBaseUrl), tokenPath = encodeURIComponent(token).replaceAll("%3A", ":");
    try {
      return await downloadChannelMedia(this.requestFetch, new URL(`/file/bot${tokenPath}/${path}`, base), {
        hosts: [TELEGRAM_API_HOST], localOrigin: base.origin, signal, maxBytes,
      });
    } catch (error) {
      throw unavailable(redactToken(error instanceof Error ? error.message : "Telegram 附件下载失败。", token));
    }
  }

  async sendDelivery(token: string, input: ChannelDeliverInput, signal: AbortSignal, beforeSend: () => void) {
    const { externalChatId: chatId, text, replyToExternalId: replyToMessageId, attachments } = input;
    const externalMessageIds: string[] = [];
    const replyId = replyToMessageId === undefined ? undefined : Number(replyToMessageId);
    if (replyId !== undefined && !Number.isSafeInteger(replyId)) throw invalidArgument("Telegram reply message ID is out of range.");
    const sendText = () => this.sendMessage(token, { chatId, text, replyToMessageId, signal, beforeSend });
    if (!attachments?.length) return sendText();
    try {
      const caption = text.length <= 1024 ? text : "";
      if (!caption && text) externalMessageIds.push(...await sendText());
      for (const [index, attachment] of attachments.entries()) {
        const data = decodeAttachmentData(attachment), filename = sanitizeFilename(attachment.filename, attachment.mimeType);
        const media = rasterAttachment(attachment, data) ? "photo" : "document";
        const send = async (field: "photo" | "document") => {
          const multipart = encodeMultipartFormData([
            { name: "chat_id", data: chatId }, { name: field, filename, data, mimeType: attachment.mimeType },
            ...(index === 0 && caption ? [{ name: "caption", data: caption }] : []),
            ...(replyId === undefined ? [] : [{ name: "reply_parameters", data: JSON.stringify({ message_id: replyId }) }]),
          ]);
          const call = () => {
            beforeSend();
            return this.request<{ message_id: number }>(token, field === "photo" ? "sendPhoto" : "sendDocument", {}, signal, 30_000, multipart);
          };
          return call().catch(async error => {
            const wait = isVortexError(error) ? error.details?.retryAfterMs : undefined;
            if (typeof wait !== "number") throw error;
            await delay(wait, undefined, { signal });
            return call();
          });
        };
        const sent = await send(media).catch(error => {
          if (media !== "photo" || !isVortexError(error) || error.details?.httpStatus !== 400) throw error;
          return send("document");
        });
        if (!Number.isSafeInteger(sent.message_id)) throw unavailable("Telegram 未返回有效的附件发送回执。");
        externalMessageIds.push(String(sent.message_id));
      }
      return externalMessageIds;
    } catch (error) {
      if (!externalMessageIds.length) throw error;
      const cause = isVortexError(error) ? error : unavailable("Telegram 附件未完整送达。");
      throw new VortexError(cause.code, redactToken(cause.message, token), { ...cause.details, deliveredExternalMessageIds: externalMessageIds });
    }
  }

  private async request<T>(
    token: string,
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = 15_000,
    multipart?: ReturnType<typeof encodeMultipartFormData>,
  ): Promise<T> {
    const deadline = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      const tokenPath = encodeURIComponent(token).replaceAll("%3A", ":");
      response = await this.requestFetch(`${this.apiBaseUrl.replace(/\/$/, "")}/bot${tokenPath}/${method}`, {
        method: "POST",
        headers: { "content-type": multipart?.contentType ?? "application/json" },
        body: multipart?.body ?? JSON.stringify(body),
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
    } catch {
      const code = deadline.aborted ? "TIMEOUT" : "UNAVAILABLE";
      throw new VortexError(
        code,
        "Shiko 暂时连不上 Telegram。请检查当前网络或「归属与连接」中的出口代理，再点「测试连接」。",
      );
    }

    let payload: TelegramResponse<T> | undefined;
    try {
      payload = await response.json() as TelegramResponse<T>;
    } catch {
      payload = undefined;
    }

    if (response.ok && payload?.ok === true && payload.result !== undefined) return payload.result;
    const status = response.status;
    const errCode = payload?.ok === false ? payload.error_code : undefined;
    const retryAfter = status === 429 && payload?.ok === false ? payload.parameters?.retry_after : undefined;
    const retryAfterMs = typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0
      ? Math.min(60, retryAfter) * 1000
      : undefined;
    const baseDetails = {
      httpStatus: status,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };

    if (status === 401 || errCode === 401) {
      throw new VortexError(
        "UNAUTHORIZED",
        "Telegram 拒绝了当前 Bot Token。请在「外部渠道 → Telegram → 加密凭据」核对或更新 Token，再点「测试连接」。",
        { ...baseDetails, deliveryUncertain: false },
      );
    }
    if (status === 403 || errCode === 403) {
      throw new VortexError(
        "FORBIDDEN",
        "Telegram 消息未能发出，对方可能已停用或拉黑该机器人，或机器人无权向该聊天发消息。",
        { ...baseDetails, deliveryUncertain: false },
      );
    }
    if (status === 409 || errCode === 409) {
      throw new VortexError(
        "CONFLICT",
        "Telegram 连接冲突，这个机器人正在另一处被同时使用。请停用其他设备或程序中的同一个 Bot Token，再回来点「测试连接」。",
        { ...baseDetails, code: "TELEGRAM_CONFLICT", deliveryUncertain: false },
      );
    }
    if (status === 429 || errCode === 429) {
      const waitText = retryAfter ? `${Math.ceil(retryAfter)} 秒` : "片刻";
      throw new VortexError(
        "UNAVAILABLE",
        `Telegram 暂时限制发送频率，请约 ${waitText} 后再试。`,
        baseDetails,
      );
    }
    if (response.ok && !payload) {
      throw new VortexError(
        "UNAVAILABLE",
        "Telegram 返回了无法识别的内容，请检查网络出口或代理设置后再试。",
        baseDetails,
      );
    }
    throw new VortexError("UNAVAILABLE", "Telegram 服务暂时异常，请稍后重试。", baseDetails);
  }
}
