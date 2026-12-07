import type { ChannelFetch } from "@shiko-ai/channel-shared";
import { randomBytes } from "node:crypto";
import { failedPrecondition, isVortexError, unavailable } from "@vortex-of-ai/ai-law-contracts";
import qrcodeGenerator = require("qrcode-generator");
import type { QrMatrixData } from "@vortex-of-ai/ai-law-contracts";
import { WECHAT_SESSION_EXPIRED_NOTICE } from "./contract.js";
import type { WeChatQrStatus } from "./types.js";

export interface WeChatQrCode {
  qrcode: string;
  qrContent: string;
  qrMatrix: QrMatrixData;
}

export interface WeChatQrResult {
  status: WeChatQrStatus;
  botToken?: string;
  botId?: string;
  ownerUserId?: string;
  baseUrl?: string;
  redirectHost?: string;
}

export interface WeChatMessage {
  externalMessageId: string;
  fromUserId: string;
  isGroup?: boolean;
  contextToken?: string;
  text?: string;
  quotedText?: string;
  hasNonText?: boolean;
}

export interface WeChatUpdates {
  sessionExpired?: boolean;
  longPollTimeout?: boolean;
  getUpdatesBuf?: string;
  messages?: WeChatMessage[];
}

export interface WeChatOutbound {
  toUserId: string;
  text: string;
  contextToken: string;
  clientId: string;
}

export interface WeChatTransport {
  getBotQrCode(baseUrl: string, signal: AbortSignal): Promise<WeChatQrCode>;
  getQrCodeStatus(baseUrl: string, qrcode: string, signal: AbortSignal): Promise<WeChatQrResult>;
  getUpdates(baseUrl: string, botToken: string, getUpdatesBuf: string, signal: AbortSignal): Promise<WeChatUpdates>;
  sendMessage(baseUrl: string, botToken: string, message: WeChatOutbound, signal: AbortSignal): Promise<string>;
}

const BASE_INFO = { channel_version: "0.1.0" };
const LONG_POLL_TIMEOUT = 40_000;

type JsonObject = Record<string, unknown>;
type RequestOptions = { botToken?: string; body?: JsonObject; timeout?: number };

function object(value: unknown): JsonObject | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as JsonObject;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function messageId(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (Number.isSafeInteger(value)) return String(value);
}

function messages(value: unknown): WeChatMessage[] {
  if (!Array.isArray(value)) return [];
  const result: WeChatMessage[] = [];
  for (const entry of value) {
    const row = object(entry);
    if (!row || row.message_type !== 1) continue;
    const fromUserId = string(row.from_user_id);
    if (!fromUserId) continue;
    let externalMessageId = messageId(row.message_id) ?? messageId(row.msg_id) ?? messageId(row.seq);
    const items = Array.isArray(row.item_list) ? row.item_list : undefined;
    const texts: string[] = [];
    let quotedText: string | undefined;
    let hasNonText = false;
    for (const entry of items ?? []) {
      const item = object(entry);
      externalMessageId ??= messageId(item?.msg_id);
      if (item?.type !== 1) {
        hasNonText = true;
        continue;
      }
      const text = string(object(item.text_item)?.text);
      if (text) texts.push(text);
      const quoted = object(object(item.ref_msg)?.message_item);
      if (quoted?.type === 1) quotedText ??= string(object(quoted.text_item)?.text)?.trim() || undefined;
    }
    if (!externalMessageId) continue;
    result.push({
      externalMessageId, fromUserId, text: items && texts.join("\n"), hasNonText, ...(quotedText && { quotedText }),
      contextToken: string(row.context_token), isGroup: Boolean(row.group_id) || row.is_group === true,
    });
  }
  return result;
}

function checkResult(data: JsonObject, secrets: (string | undefined)[] = []): void {
  if ((data.ret !== undefined && data.ret !== 0) || (data.errcode !== undefined && data.errcode !== 0)) {
    const ret = typeof data.ret === "number" ? data.ret : undefined;
    const errcode = typeof data.errcode === "number" ? data.errcode : undefined;
    const errorText = string(data.errmsg) ?? "";
    const tokenRejected = /(?:context[ _-]?token|上下文令牌)/i.test(errorText) && /(?:expired|invalid|失效|过期|无效)/i.test(errorText);
    const reason = redactSecrets(errorText, secrets).replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, 180);
    const codes = [ret === undefined ? "" : "ret=" + ret, errcode === undefined ? "" : "errcode=" + errcode].filter(Boolean).join("，");
    const details = { ret, errcode, deliveryUncertain: false };
    if (ret === -14 || errcode === -14)
      throw failedPrecondition(WECHAT_SESSION_EXPIRED_NOTICE, { ...details, code: "WECHAT_SESSION_EXPIRED" });
    if (tokenRejected) {
      const message = "微信回推上下文已失效" + (codes ? "（" + codes + "）" : "") + "，请从同一私聊再发一条消息。";
      throw failedPrecondition(message, { ...details, code: "WECHAT_CONTEXT_TOKEN_REJECTED" });
    }
    throw unavailable("微信 iLink 拒绝了请求" + (codes ? "（" + codes + "）" : "") + (reason ? " · " + reason : "。"), details);
  }
}

export function qrMatrix(value: string): QrMatrixData {
  const qr = qrcodeGenerator(0, "M");
  qr.addData(value);
  qr.make();
  const size = qr.getModuleCount();
  let modules = "";
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) modules += qr.isDark(row, col) ? "1" : "0";
  }
  return { size, modules };
}

export function splitText(text: string, limit = 2000): string[] {
  const parts: string[] = [];
  let part = "";
  for (const char of text) {
    if (part && part.length + char.length > limit) {
      parts.push(part);
      part = "";
    }
    part += char;
  }
  if (part) parts.push(part);
  return parts;
}

export function redactSecrets(msg: string, secrets: Iterable<string | undefined>): string {
  let redacted = msg.replace(/\b(Bearer\s+)[^\s"',;]+/gi, "$1[REDACTED]")
    .replace(/\b((?:bot_token|context_token)["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, "$1[REDACTED]");
  const values = [...new Set(secrets)].filter((value): value is string => Boolean(value));
  for (const value of values.sort((a, b) => b.length - a.length)) redacted = redacted.replaceAll(value, "[REDACTED]");
  return redacted;
}

export class HttpWeChatTransport implements WeChatTransport {
  constructor(private readonly requestFetch: ChannelFetch = (url, init) => fetch(url, init)) {}

  async getBotQrCode(baseUrl: string, signal: AbortSignal): Promise<WeChatQrCode> {
    const data = await this.request(baseUrl, "get_bot_qrcode?bot_type=3", signal);
    checkResult(data);
    const qrcode = string(data.qrcode);
    const qrContent = string(data.qrcode_img_content);
    if (!qrcode || !qrContent) throw unavailable("微信 iLink 未返回登录二维码。");
    return { qrcode, qrContent, qrMatrix: qrMatrix(qrContent) };
  }

  async getQrCodeStatus(baseUrl: string, qrcode: string, signal: AbortSignal): Promise<WeChatQrResult> {
    const data = await this.request(baseUrl, `get_qrcode_status?${new URLSearchParams({ qrcode })}`, signal,
      { timeout: LONG_POLL_TIMEOUT });
    checkResult(data);
    const { status } = data;
    if (status !== "wait" && status !== "scaned" && status !== "scaned_but_redirect"
      && status !== "need_verifycode" && status !== "confirmed" && status !== "expired") {
      throw unavailable("微信 iLink 返回了未知扫码状态。");
    }
    return {
      status, botToken: string(data.bot_token), botId: string(data.ilink_bot_id),
      ownerUserId: string(data.ilink_user_id),
      baseUrl: data.baseurl === undefined ? undefined : string(data.baseurl) ?? "",
      redirectHost: string(data.redirect_host),
    };
  }

  async getUpdates(baseUrl: string, botToken: string, getUpdatesBuf: string, signal: AbortSignal): Promise<WeChatUpdates> {
    const data = await this.request(baseUrl, "getupdates", signal, {
      botToken, body: { get_updates_buf: getUpdatesBuf, base_info: BASE_INFO }, timeout: LONG_POLL_TIMEOUT,
    });
    if (!data) return { longPollTimeout: true };
    if (data.ret === -14 || data.errcode === -14) return { sessionExpired: true };
    checkResult(data, [botToken]);
    return { getUpdatesBuf: string(data.get_updates_buf) || undefined, messages: messages(data.msgs) };
  }

  async sendMessage(baseUrl: string, botToken: string, message: WeChatOutbound, signal: AbortSignal): Promise<string> {
    const data = await this.request(baseUrl, "sendmessage", signal, { botToken, body: {
      msg: {
        from_user_id: "", to_user_id: message.toUserId, client_id: message.clientId,
        message_type: 2, message_state: 2, context_token: message.contextToken,
        item_list: [{ type: 1, text_item: { text: message.text } }],
      },
      base_info: BASE_INFO,
    } });
    checkResult(data, [botToken, message.contextToken]);
    return messageId(data.message_id) ?? messageId(data.msg_id) ?? message.clientId;
  }

  private request(baseUrl: string, path: "getupdates", signal: AbortSignal, options: RequestOptions): Promise<JsonObject | undefined>;
  private request(baseUrl: string, path: string, signal: AbortSignal, options?: RequestOptions): Promise<JsonObject>;
  private async request(baseUrl: string, path: string, signal: AbortSignal,
    { botToken, body, timeout = 15_000 }: RequestOptions = {},
  ): Promise<JsonObject | undefined> {
    const headers: Record<string, string> = {
      AuthorizationType: "ilink_bot_token",
      "X-WECHAT-UIN": Buffer.from(String(randomBytes(4).readUInt32BE())).toString("base64"),
    };
    if (botToken) headers.Authorization = `Bearer ${botToken}`;
    if (body) headers["Content-Type"] = "application/json";
    const deadline = AbortSignal.timeout(timeout);
    const delivery = path === "sendmessage";
    try {
      const response = await this.requestFetch(`${baseUrl}/ilink/bot/${path}`, {
        method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.any([signal, deadline]), redirect: "error",
      });
      if (!response.ok) throw unavailable(`微信 iLink 请求失败（HTTP ${response.status}）。`, {
        httpStatus: response.status, ...(delivery && { deliveryUncertain: response.status >= 500 }),
      });
      const data = object(JSON.parse(await response.text(), (key, value, context?: { source: string }) => {
        if ((key === "message_id" || key === "msg_id" || key === "seq") && typeof value === "number"
          && !Number.isSafeInteger(value) && context && /^\d+$/.test(context.source)) return context.source;
        return value;
      }));
      if (data) return data;
    } catch (error) {
      signal.throwIfAborted();
      if (isVortexError(error)) throw error;
      if (path === "getupdates" && deadline.aborted) return;
    }
    throw unavailable("微信 iLink 请求暂时不可用。", delivery ? { deliveryUncertain: true } : undefined);
  }
}
