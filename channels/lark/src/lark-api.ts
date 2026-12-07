import type { ChannelFetch } from "@shiko-ai/channel-shared";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { failedPrecondition, isVortexError, unavailable, VortexError, type VortexErrorCode } from "@vortex-of-ai/ai-law-contracts";
import { z, type ZodType } from "@vortex-of-ai/ai-tide-core";
import type { ChannelDeliverInput, LarkTestResponse } from "./types.js";

const TOKEN_RENEWAL_MS = 300_000;
const MAX_TEXT_UNITS = 4000;
const TOKEN_EXPIRED_CODES = new Set([99991663, 99991664]);
const tokenSchema = z.object({ tenant_access_token: z.string().min(1), expire: z.number().positive() });
const botSchema = z.object({
  bot: z.object({ app_name: z.string(), open_id: z.string().optional(), activate_status: z.number().optional() }),
});
const sentSchema = z.object({ data: z.object({ message_id: z.string().min(1) }) });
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

  async sendText(
    auth: RequestCredentials, input: ChannelDeliverInput, beforeSend?: () => Promise<void>,
  ): Promise<string[]> {
    const ids: string[] = [];
    try {
      for (const text of splitText(input.text)) {
        await beforeSend?.();
        const replyTo = ids.length === 0 ? input.replyToExternalId : undefined;
        const path = replyTo ? `/open-apis/im/v1/messages/${encodeURIComponent(replyTo)}/reply`
          : "/open-apis/im/v1/messages?receive_id_type=chat_id";
        const { data } = await this.authorized(sentSchema, path, auth, {
          msg_type: "text", content: JSON.stringify({ text }), uuid: randomUUID(),
          ...(replyTo ? {} : { receive_id: input.externalChatId }),
        });
        ids.push(this.redact(data.message_id, auth.appSecret));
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
    schema: ZodType<T>, path: string, auth: RequestCredentials, body?: Record<string, unknown>,
  ): Promise<T> {
    const send = (token: string) => this.request(schema, path, auth, body, token).catch((error) => {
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
    schema: ZodType<T>, path: string, auth: RequestCredentials, body?: Record<string, unknown>, token?: string,
  ): Promise<T> {
    const { signal, appSecret } = auth;
    const baseUrl = (this.baseUrlOverride ?? auth.baseUrl).replace(/\/+$/, "");
    const send = () => this.requestFetch(baseUrl + path, {
      method: body ? "POST" : "GET",
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body && JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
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
