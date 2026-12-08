import { setTimeout as delay } from "node:timers/promises";
import { failedPrecondition, isVortexError, unavailable, VortexError } from "@vortex-of-ai/ai-law-contracts";
import type { ChannelFetch } from "./egress.js";

export type WireObject = Record<string, unknown>;

export function object(value: unknown): WireObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as WireObject : {};
}

export function jsonObject(text: string): WireObject {
  try { return object(JSON.parse(text)); } catch { return {}; }
}

export const string = (value: unknown) => typeof value === "string" ? value : "";
export const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

export function channelEndpoint(
  value: string, protocol: "https:" | "wss:", hosts: readonly string[], localOrigin?: string,
): URL {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  const host = url?.hostname ?? "";
  const local = url?.origin === localOrigin
    && url?.protocol === (protocol === "wss:" ? "ws:" : "http:")
    && (host === "127.0.0.1" || host === "[::1]" || host === "localhost");
  const allowed = url?.protocol === protocol && !url.port && hosts.some(entry => {
    const [prefix, suffix] = entry.split("*");
    return suffix === undefined ? entry === host
      : host.startsWith(prefix) && host.endsWith(suffix) && /^[a-z0-9-]+$/.test(host.slice(prefix.length, -suffix.length));
  });
  if (!url || url.username || url.password || url.hash || !(local || allowed)) {
    throw failedPrecondition("渠道返回了不受信任的服务地址。");
  }
  return url;
}

export function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

export async function withDeadline<T>(
  signal: AbortSignal, work: (signal: AbortSignal) => T | Promise<T>, ms = 15_000,
): Promise<T> {
  signal.throwIfAborted();
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(unavailable("渠道请求超时。")), ms);
  try {
    return await work(AbortSignal.any([signal, timer.signal]));
  } finally {
    clearTimeout(timeout);
  }
}

export function retryAfter(header: string | null | undefined, seconds?: unknown): number {
  const number = typeof seconds === "number" ? seconds : header ? Number(header) : NaN;
  if (Number.isFinite(number) && number >= 0) return Math.ceil(number * 1000);
  const date = header && Date.parse(header);
  return typeof date === "number" && Number.isFinite(date) ? Math.max(0, date - Date.now()) : 1000;
}

export async function retryLimited<T>(signal: AbortSignal, request: () => Promise<T>): Promise<T> {
  for (let attempts = 0; ; attempts++) {
    signal.throwIfAborted();
    try {
      return await request();
    } catch (error) {
      const wait = isVortexError(error) ? error.details?.retryAfterMs : undefined;
      if (attempts >= 2 || typeof wait !== "number" || wait > 60_000) throw error;
      await delay(wait, undefined, { signal });
    }
  }
}

export function rateLimited(wait: number) {
  return new VortexError("BUSY", "渠道发送频率受限。", { status: 429, retryAfterMs: wait });
}

export async function requestJson(
  fetch: ChannelFetch, url: URL, signal: AbortSignal,
  init: Omit<NonNullable<Parameters<ChannelFetch>[1]>, "signal" | "redirect">,
  readError?: (status: number, body: WireObject) => VortexError | undefined,
): Promise<WireObject> {
  return withDeadline(signal, async deadline => {
    let response: Response, result: WireObject;
    try {
      const headers = new Headers(init.headers);
      headers.set("connection", "close");
      response = await fetch(url, { ...init, headers, redirect: "error", signal: deadline });
      result = response.status === 204 ? {} : jsonObject(await response.text());
    } catch {
      throw unavailable("无法完成外部渠道 API 请求。");
    }
    if (response.status === 429) throw rateLimited(retryAfter(response.headers.get("retry-after"), result.retry_after));
    if (!response.ok) {
      const { status } = response;
      throw readError?.(status, result) ?? new VortexError(
        status === 401 ? "UNAUTHORIZED" : status === 403 ? "FORBIDDEN" : "UNAVAILABLE",
        "外部渠道 API 拒绝了请求。", { status });
    }
    return result;
  });
}

export function jsonBody(body: WireObject, headers?: Record<string, string>) {
  return { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
}

export function remember<K, V>(cache: Map<K, V>, key: K, value: V) {
  cache.set(key, value);
  if (cache.size > 512) cache.delete(cache.keys().next().value!);
}
