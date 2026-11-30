import type { ChannelFetch } from "@shiko-ai/channel-shared";
import { setTimeout as delay } from "node:timers/promises";
import { invalidArgument, isVortexError, VortexError } from "@vortex-of-ai/ai-law-contracts";

const MESSAGE_LIMIT = 4000;

export interface TelegramBot {
  id: number;
  first_name: string;
  username?: string;
}

export interface TelegramSender extends TelegramBot {
  last_name?: string;
}

export interface TelegramMessage {
  message_id: number;
  chat: { id: number; type: string };
  from?: TelegramSender;
  text?: string;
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
  constructor(private readonly apiBaseUrl = "https://api.telegram.org",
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
        const details = externalMessageIds.length ? { deliveredExternalMessageIds: externalMessageIds } : undefined;
        throw new VortexError(code, redactToken(reason, token), details);
      }
    }
    return externalMessageIds;
  }

  private async request<T>(
    token: string,
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = 15_000,
  ): Promise<T> {
    const deadline = AbortSignal.timeout(timeoutMs);
    let response: Response | undefined;
    let payload: TelegramResponse<T>;
    try {
      const tokenPath = encodeURIComponent(token).replaceAll("%3A", ":");
      response = await this.requestFetch(`${this.apiBaseUrl.replace(/\/$/, "")}/bot${tokenPath}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      payload = await response.json() as TelegramResponse<T>;
    } catch (error) {
      const code = response?.status === 401 ? "UNAUTHORIZED" : deadline.aborted ? "TIMEOUT" : "UNAVAILABLE";
      const message = error instanceof Error ? error.message : String(error);
      throw new VortexError(code, redactToken(`Telegram ${method}: ${message}`, token));
    }

    if (response.ok && payload?.ok === true && payload.result !== undefined) return payload.result;
    const unauthorized = response.status === 401 || (payload?.ok === false && payload.error_code === 401);
    const description = payload?.ok === false ? payload.description : response.statusText;
    const retryAfter = response.status === 429 && payload?.ok === false ? payload.parameters?.retry_after : undefined;
    const details = typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0
      ? { retryAfterMs: Math.min(60, retryAfter) * 1000 }
      : undefined;
    throw new VortexError(
      unauthorized ? "UNAUTHORIZED" : "UNAVAILABLE",
      redactToken(`Telegram ${method}: ${description || `HTTP ${response.status}`}`, token),
      details,
    );
  }
}
