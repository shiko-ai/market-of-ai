import type { ChannelFetch } from "@shiko-ai/channel-shared";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { failedPrecondition, isVortexError, unavailable, VortexError, type VortexErrorCode } from "@vortex-of-ai/ai-law-contracts";
import { z, type ZodType } from "@vortex-of-ai/ai-tide-core";

const WEBHOOK_ENDPOINT = "/v2/bot/channel/webhook/endpoint";
const MAX_TEXT_UNITS = 5000;
const botSchema = z.object({ userId: z.string(), displayName: z.string(), basicId: z.string().optional() });
const webhookSchema = z.object({ endpoint: z.string().optional(), active: z.boolean().optional() });
const webhookTestSchema = z.object({
  success: z.boolean(), statusCode: z.number().optional(), reason: z.string().optional(), detail: z.string().optional(),
});
const profileSchema = z.object({ displayName: z.string() });
const sentSchema = z.object({ sentMessages: z.array(z.object({ id: z.string() })).min(1) });

export type LineBot = z.infer<typeof botSchema>;
export type LineCredentials = { accessToken?: string; channelSecret?: string };
export type LineAuthorization = LineCredentials & { accessToken: string; signal: AbortSignal };

export function redactSecrets(text: string, secrets: LineCredentials): string {
  const values = [secrets.accessToken, secrets.channelSecret].filter((value): value is string => Boolean(value));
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

function retryDelay(header: string | null): number {
  if (!header) return 250;
  const seconds = Number(header);
  const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(milliseconds) ? Math.min(2000, Math.max(0, milliseconds)) : 250;
}

interface RequestOptions {
  method?: "POST" | "PUT";
  body?: Record<string, unknown>;
  retryKey?: string;
}

export class LineApi {
  constructor(private readonly baseUrl = "https://api.line.me",
    private readonly requestFetch: ChannelFetch = (url, init) => fetch(url, init)) {}

  async getBotInfo(auth: LineAuthorization): Promise<LineBot> {
    const { userId, basicId, displayName } = await this.read(botSchema, "/v2/bot/info", auth);
    return {
      userId: redactSecrets(userId, auth),
      basicId: basicId && redactSecrets(basicId, auth),
      displayName: redactSecrets(displayName, auth),
    };
  }

  async getWebhookEndpoint(auth: LineAuthorization) {
    try {
      const { endpoint, active } = await this.read(webhookSchema, WEBHOOK_ENDPOINT, auth);
      return { endpoint: endpoint && redactSecrets(endpoint, auth), active };
    } catch (error) {
      if (isVortexError(error) && error.code === "NOT_FOUND") return {};
      throw error;
    }
  }

  async setWebhookEndpoint(auth: LineAuthorization, endpoint: string): Promise<void> {
    await this.request(WEBHOOK_ENDPOINT, auth, { method: "PUT", body: { endpoint } });
  }

  async testWebhookEndpoint(auth: LineAuthorization, endpoint: string) {
    const { success, statusCode, reason, detail } = await this.read(webhookTestSchema, "/v2/bot/channel/webhook/test", auth, {
      method: "POST", body: { endpoint },
    });
    return { success, statusCode, reason: reason && redactSecrets(reason, auth), detail: detail && redactSecrets(detail, auth) };
  }

  async getUserProfile(auth: LineAuthorization, userId: string): Promise<string> {
    const { displayName } = await this.read(profileSchema, `/v2/bot/profile/${userId}`, auth);
    return redactSecrets(displayName, auth).trim().slice(0, 160);
  }

  async replyText(auth: LineAuthorization, replyToken: string, text: string): Promise<void> {
    await this.request("/v2/bot/message/reply", auth, {
      method: "POST", body: { replyToken, messages: [{ type: "text", text }] },
    });
  }

  async pushText(
    auth: LineAuthorization, to: string, text: string, quoteToken?: string, beforeSend?: () => Promise<void>,
  ): Promise<string[]> {
    const ids: string[] = [];
    try {
      for (const part of splitText(text)) {
        await beforeSend?.();
        const send = (quote?: string) => this.read(sentSchema, "/v2/bot/message/push", auth, {
          method: "POST", retryKey: randomUUID(),
          body: { to, messages: [{ type: "text", text: part, ...(quote ? { quoteToken: quote } : {}) }] },
        });
        const sent = await send(quoteToken).catch(async (error) => {
          if (!quoteToken || !isVortexError(error) || error.details?.status !== 400) throw error;
          await beforeSend?.();
          return send();
        });
        ids.push(...sent.sentMessages.map(({ id }) => redactSecrets(id, auth)));
        quoteToken = undefined;
      }
    } catch (error) {
      if (!ids.length) throw error;
      const cause = isVortexError(error) ? error : unavailable("LINE 消息未完整送达。");
      throw new VortexError(cause.code, cause.message, { ...cause.details, deliveredExternalMessageIds: ids });
    }
    return ids;
  }

  private async read<T>(schema: ZodType<T>, path: string, auth: LineAuthorization, options?: RequestOptions): Promise<T> {
    const result = schema.safeParse(await this.request(path, auth, options));
    if (!result.success) throw unavailable("LINE API 返回了无法识别的响应。");
    return result.data;
  }

  private async request(path: string, auth: LineAuthorization, options: RequestOptions = {}): Promise<unknown> {
    const { signal, accessToken } = auth;
    const { method = "GET", body, retryKey } = options;
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(retryKey ? { "X-Line-Retry-Key": retryKey } : {}),
    };
    const send = () => this.requestFetch(new URL(path, this.baseUrl), {
      method, headers, body: body && JSON.stringify(body), redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });

    let response: Response;
    let payload: unknown;
    try {
      response = await send();
      if (retryKey && response.status === 429) {
        await response.body?.cancel();
        await delay(retryDelay(response.headers.get("retry-after")), undefined, { signal });
        response = await send();
      }
      payload = await response.json().catch(() => undefined);
    } catch {
      if (signal.aborted) throw failedPrecondition("LINE 请求已取消。");
      throw unavailable("暂时连不上 LINE。请检查当前网络或代理设置后重试。");
    }

    if (response.ok || (retryKey && response.status === 409 && response.headers.has("x-line-accepted-request-id"))) {
      return payload;
    }
    const status = response.status;
    const code: VortexErrorCode = status === 401 ? "UNAUTHORIZED" : status === 403 ? "FORBIDDEN"
      : status === 400 ? "INVALID_ARGUMENT" : status === 404 ? "NOT_FOUND" : "UNAVAILABLE";
    const friendly = status === 401 || status === 403
      ? "LINE 拒绝了连接，可能是密钥无效或应用权限不足。请在「外部渠道 → LINE → 加密凭据」核对配置，并检查 LINE 开发者后台权限后再点「测试连接」。"
      : status === 429
        ? "LINE 暂时限制了发送频率，请稍后再试。"
        : status === 404
          ? "LINE 未找到对应的接口或聊天对象，请核对配置后重试。"
          : "LINE 服务暂时异常，请稍后重试。";
    throw new VortexError(code, friendly, { status, ...(status === 401 || status === 403 ? { deliveryUncertain: false } : {}) });
  }
}
