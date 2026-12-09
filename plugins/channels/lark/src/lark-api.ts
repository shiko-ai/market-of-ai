import {
  attachmentFailureNotice, collectInboundMedia, decodeAttachmentData, downloadChannelMedia, encodeMultipartFormData,
  partialChannelDelivery, rasterAttachment, sanitizeFilename, type ChannelFetch, type ChannelMediaSource,
} from "@shiko-ai/channel-shared";
import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { failedPrecondition, invalidArgument, isVortexError, unavailable, VortexError, type VortexErrorCode } from "@vortex-of-ai/ai-law-contracts";
import { z, type ZodType } from "@vortex-of-ai/ai-tide-core";
import type { ChannelDeliverInput, LarkTestResponse } from "./types.js";
import { LARK_MEDIA_HOSTS } from "./contract.js";
import type { LarkInboundMessage } from "./transport.js";

const TOKEN_RENEWAL_MS = 300_000;
const MAX_TEXT_UNITS = 4000;
const TOKEN_EXPIRED_CODES = new Set([99991663, 99991664]);
const FILE_TYPES = new Map([
  [".opus", "opus"], [".mp4", "mp4"], [".pdf", "pdf"], [".doc", "doc"], [".docx", "doc"],
  [".xls", "xls"], [".xlsx", "xls"], [".ppt", "ppt"], [".pptx", "ppt"],
]);
const tokenSchema = z.object({ tenant_access_token: z.string().min(1), expire: z.number().positive() });
const botSchema = z.object({
  bot: z.object({ app_name: z.string(), open_id: z.string().optional(), activate_status: z.number().optional() }),
});
const sentSchema = z.object({ data: z.object({ message_id: z.string().min(1) }) });
const imageKeySchema = z.object({ data: z.object({ image_key: z.string().min(1) }) });
const fileKeySchema = z.object({ data: z.object({ file_key: z.string().min(1) }) });
type Multipart = ReturnType<typeof encodeMultipartFormData>;
const envelopeSchema = z.object({ code: z.number(), msg: z.string().optional() });

export interface LarkCredentials {
  baseUrl: string;
  appId: string;
  appSecret: string;
}

type RequestCredentials = LarkCredentials & { signal: AbortSignal };
export type LarkBotInfo = Omit<LarkTestResponse, "ok">;

export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  const values = secrets.filter((value): value is string => Boolean(value));
  for (const secret of values.sort((a, b) => b.length - a.length)) text = text.replaceAll(secret, "<redacted>");
  return text;
}

function* splitText(text: string): Iterable<string> {
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + MAX_TEXT_UNITS, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    yield text.slice(start, end);
    start = end;
  }
}

function cancelled(signal: AbortSignal): void {
  if (signal.aborted) throw failedPrecondition("Lark 请求已取消。");
}

function retryDelay(header: string | null): number {
  if (!header) return 250;
  const seconds = Number(header);
  const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(milliseconds) ? Math.min(2000, Math.max(0, milliseconds)) : 250;
}

const postSchema = z.object({ title: z.string().optional(),
  content: z.array(z.array(z.object({ tag: z.string(), text: z.string().optional(), image_key: z.string().optional() }))) });
function parseContent(content?: string): unknown {
  try { return content ? JSON.parse(content) : undefined; } catch { return undefined; }
}

export class LarkApi {
  private token?: LarkCredentials & { value: string; expiresAt: number };

  constructor(private readonly baseUrlOverride?: string,
    private readonly requestFetch: ChannelFetch = (url, init) => fetch(url, init)) {}

  clearToken(): void {
    this.token = undefined;
  }

  redact(text: string, appSecret?: string): string {
    return redactSecrets(text, [appSecret, this.token?.value]);
  }

  async getBotInfo(baseUrl: string, appId: string, appSecret: string, signal: AbortSignal): Promise<LarkBotInfo> {
    const { bot } = await this.authorized(botSchema, "/open-apis/bot/v3/info", { baseUrl, appId, appSecret, signal });
    return {
      botName: this.redact(bot.app_name, appSecret),
      botOpenId: bot.open_id && this.redact(bot.open_id, appSecret),
      activateStatus: bot.activate_status,
    };
  }

  async messageMedia(auth: RequestCredentials, message: LarkInboundMessage) {
    const parsed = z.record(z.string(), z.unknown()).safeParse(parseContent(message.content));
    const content = parsed.data ?? {};
    const type = message.messageType;
    let text = message.text;
    const sources: ChannelMediaSource[] = [];
    const item = (type: ChannelMediaSource["kind"], key: unknown, filename?: unknown, duration?: unknown): ChannelMediaSource => ({
      kind: type, filename: typeof filename === "string" ? filename : undefined,
      durationSec: typeof duration === "number" && duration >= 0 ? duration / 1000 : undefined,
      load: typeof key === "string" && /^[a-zA-Z0-9_-]{1,256}$/.test(key)
        ? maxBytes => this.resource(auth, message.messageId, key, type === "image" ? "image" : "file", maxBytes) : undefined,
    });
    if (type === "image" || type === "audio" || type === "file") {
      sources.push(item(type, type === "image" ? content.image_key : content.file_key, content.file_name, content.duration));
    } else if (type === "post") {
      const post = postSchema.safeParse(content).data
        ?? Object.values(content).map(value => postSchema.safeParse(value).data).find(value => value !== undefined);
      if (post) {
        text = [post.title, ...post.content.map(paragraph => paragraph.map(element => {
          if (element.tag === "img") sources.push(item("image", element.image_key));
          return element.text ?? "";
        }).join(""))].filter(Boolean).join("\n");
      }
    }
    return { text, ...await collectInboundMedia(sources, auth.signal) };
  }

  private resource(auth: RequestCredentials, messageId: string, key: string, type: "image" | "file", maxBytes: number) {
    const base = (this.baseUrlOverride ?? auth.baseUrl).replace(/\/+$/, "");
    const origin = new URL(base).origin;
    const url = `${base}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}?type=${type}`;
    return this.withTenantToken(auth, async token => {
      try {
        const result = await downloadChannelMedia(this.requestFetch, url, { hosts: LARK_MEDIA_HOSTS, localOrigin: origin,
          configuredOrigin: origin, headers: { authorization: "Bearer " + token }, signal: auth.signal, maxBytes });
        if (result.mimeType?.startsWith("application/json") && result.data.length < 4096) {
          const code = envelopeSchema.safeParse(parseContent(result.data.toString("utf8"))).data?.code;
          if (code !== undefined && TOKEN_EXPIRED_CODES.has(code)) throw new VortexError("UNAUTHORIZED", "Lark 访问令牌已过期。");
          if (code === 99991672) throw new VortexError("FORBIDDEN", "Lark 应用缺少读取消息附件的权限。");
        }
        return result;
      } catch (error) {
        if (isVortexError(error) && error.details?.status === 401) throw new VortexError("UNAUTHORIZED", "Lark 访问令牌已过期。");
        throw error;
      }
    });
  }

  async sendDelivery(auth: RequestCredentials, input: ChannelDeliverInput, beforeSend: () => Promise<void>) {
    const ids = await this.sendText(auth, input, beforeSend), warnings: string[] = [];
    for (const attachment of input.attachments ?? []) {
      try {
        const data = decodeAttachmentData(attachment), filename = sanitizeFilename(attachment.filename, attachment.mimeType);
        const image = rasterAttachment(attachment, data);
        await beforeSend();
        const multipart = (field: string, type: string) => encodeMultipartFormData([
          { name: field + "_type", data: type }, ...(image ? [] : [{ name: "file_name", data: filename }]),
          { name: field, filename, data, mimeType: attachment.mimeType },
        ]);
        const fileType = FILE_TYPES.get(extname(filename).toLowerCase()) ?? "stream";
        const content = image
          ? (await this.authorized(imageKeySchema, "/open-apis/im/v1/images", auth, undefined, multipart("image", "message"))).data
          : (await this.authorized(fileKeySchema, "/open-apis/im/v1/files", auth, undefined, multipart("file", fileType))).data;
        await beforeSend();
        ids.push(await this.sendPart(auth, input.externalChatId, image ? "image" : "file", content, !ids.length ? input.replyToExternalId : undefined));
      } catch (error) {
        cancelled(auth.signal);
        warnings.push(attachmentFailureNotice(attachment, isVortexError(error) && error.code === "FORBIDDEN"
          ? "飞书应用缺少图片或文件权限（im:resource）" : "飞书未确认附件送达"));
      }
    }
    if (warnings.length) {
      try { ids.push(...await this.sendText(auth, { ...input, text: warnings.join("\n"), replyToExternalId: ids.length ? undefined : input.replyToExternalId }, beforeSend)); }
      catch (error) { throw partialChannelDelivery(error, ids, "飞书附件或提示未完整送达。"); }
    }
    return { delivered: true as const, externalMessageIds: ids, ...(warnings.length && { warnings }) };
  }

  private async sendPart(auth: RequestCredentials, chat: string, type: string, content: object, replyTo?: string) {
    const path = replyTo ? `/open-apis/im/v1/messages/${encodeURIComponent(replyTo)}/reply`
      : "/open-apis/im/v1/messages?receive_id_type=chat_id";
    const { data } = await this.authorized(sentSchema, path, auth, {
      msg_type: type, content: JSON.stringify(content), uuid: randomUUID(), ...(replyTo ? {} : { receive_id: chat }),
    });
    return this.redact(data.message_id, auth.appSecret);
  }

  async sendText(
    auth: RequestCredentials, input: ChannelDeliverInput, beforeSend?: () => Promise<void>,
  ): Promise<string[]> {
    const ids: string[] = [];
    try {
      for (const text of splitText(input.text)) {
        await beforeSend?.();
        ids.push(await this.sendPart(auth, input.externalChatId, "text", { text }, !ids.length ? input.replyToExternalId : undefined));
      }
    } catch (error) {
      if (!ids.length) throw error;
      const cause = isVortexError(error) ? error : unavailable("Lark 消息未完整送达。");
      throw new VortexError(cause.code, cause.message, { ...cause.details, deliveredExternalMessageIds: ids });
    }
    return ids;
  }

  private async tenantToken(auth: RequestCredentials): Promise<string> {
    const { baseUrl, appId, appSecret, signal } = auth;
    cancelled(signal);
    const token = this.token;
    if (token && token.baseUrl === baseUrl && token.appId === appId && token.appSecret === appSecret
      && token.expiresAt > Date.now() + TOKEN_RENEWAL_MS) return token.value;
    const { tenant_access_token: value, expire } = await this.request(
      tokenSchema, "/open-apis/auth/v3/tenant_access_token/internal", auth, { app_id: appId, app_secret: appSecret },
    ).catch(error => {
      if (isVortexError(error) && (error.code === "UNAVAILABLE" || error.code === "TIMEOUT"))
        throw new VortexError(error.code, error.message, { ...error.details, deliveryUncertain: false });
      throw error;
    });
    cancelled(signal);
    this.token = { baseUrl, appId, appSecret, value, expiresAt: Date.now() + expire * 1000 };
    return value;
  }

  private async authorized<T>(
    schema: ZodType<T>, path: string, auth: RequestCredentials, body?: Record<string, unknown>, multipart?: Multipart,
  ): Promise<T> {
    return this.withTenantToken(auth, token => this.request(schema, path, auth, body, token, multipart));
  }

  private async withTenantToken<T>(auth: RequestCredentials, work: (token: string) => Promise<T>) {
    const send = (token: string) => work(token).catch(error => {
      if (isVortexError(error) && error.code === "UNAUTHORIZED" && this.token?.value === token) this.clearToken();
      throw error;
    });
    const token = await this.tenantToken(auth);
    try {
      return await send(token);
    } catch (error) {
      if (!isVortexError(error) || error.code !== "UNAUTHORIZED") throw error;
      return send(await this.tenantToken(auth));
    }
  }

  private async request<T>(
    schema: ZodType<T>, path: string, auth: RequestCredentials, body?: Record<string, unknown>, token?: string, multipart?: Multipart,
  ): Promise<T> {
    const { signal, appSecret } = auth;
    const baseUrl = (this.baseUrlOverride ?? auth.baseUrl).replace(/\/+$/, "");
    const send = () => this.requestFetch(baseUrl + path, {
      method: body || multipart ? "POST" : "GET",
      headers: { ...((body || multipart) && { "Content-Type": multipart?.contentType ?? "application/json" }), ...(token && { Authorization: `Bearer ${token}` }) },
      body: multipart?.body ?? (body && JSON.stringify(body)),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(multipart ? 30_000 : 10_000)]),
    });
    let response: Response;
    let payload: unknown;
    try {
      response = await send();
      if (response.status === 429) {
        await response.body?.cancel();
        await delay(retryDelay(response.headers.get("retry-after")), undefined, { signal });
        response = await send();
      }
      payload = await response.json().catch(() => undefined);
    } catch {
      cancelled(signal);
      throw unavailable("暂时连不上飞书/Lark。请检查网络或代理设置后重试。");
    }
    cancelled(signal);

    const envelope = envelopeSchema.safeParse(payload);
    const apiCode = envelope.data?.code;
    if (!response.ok || (apiCode !== undefined && apiCode !== 0)) {
      const status = response.status;
      const isAuthPath = path.includes("tenant_access_token");
      const isAuthFailure = status === 401 || TOKEN_EXPIRED_CODES.has(apiCode ?? 0)
        || (isAuthPath && (status === 400 || apiCode === 10003 || apiCode === 10014 || apiCode === 20001));
      const isPermissionFailure = status === 403 || apiCode === 99991672;
      const code: VortexErrorCode = isAuthFailure ? "UNAUTHORIZED"
        : isPermissionFailure ? "FORBIDDEN" : status === 400 ? "INVALID_ARGUMENT"
          : status === 404 ? "NOT_FOUND" : "UNAVAILABLE";
      const friendly = isAuthFailure
        ? "飞书/Lark 连接失败，App ID 或 App Secret 未通过验证。请在「外部渠道 → Lark → 加密凭据」核对后，再点「测试连接」。"
        : isPermissionFailure
          ? "飞书/Lark 拒绝了此操作，应用缺少对应权限。请到飞书开放平台开启所需权限后再试。"
          : status === 429
            ? "飞书/Lark 暂时限制了发送频率，请稍后再试。"
            : "飞书/Lark 服务暂时异常，请稍后重试或检查配置。";
      throw new VortexError(code, friendly, {
        status,
        apiCode,
        ...(isAuthFailure || isPermissionFailure ? { deliveryUncertain: false } : {}),
      });
    }
    const result = schema.safeParse(payload);
    if (!envelope.success || !result.success) throw unavailable("Lark OpenAPI 返回了无法识别的响应。");
    return result.data;
  }
}
