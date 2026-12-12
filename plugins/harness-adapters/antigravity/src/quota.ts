import { normalizeModelFamilyBucket, type HarnessQuotaUpdate } from "@vortex-of-ai/ai-law-contracts";

export const QUOTA_ERROR_TEXT_LIMIT = 2_048;
export const desktopQuotaExhausted = "Antigravity Desktop 当前模型的请求频率或额度已达上限。";

const quotaErrorText = /\b(?:resource[_ -]exhausted|too many requests|rate[ _-]limit(?:ed|ing|[ _-](?:exceeded|reached))?|http(?: status(?: code)?)?[ :]+429|quota (?:has been |is )?(?:exhausted|exceeded|depleted|reached)|(?:exceeded|exhausted|out of) (?:your )?(?:model |api )?quota)\b|限流|请求(?:过于频繁|次数过多|频率超限)|(?:配额|额度)(?:已|已经)?(?:耗尽|用尽|超限|不足)|超出(?:配额|额度)/i;
const contextErrorText = /\b(?:maximum context length|context[ _-](?:length|window)(?:[ _-]exceeded|[ _-]too (?:long|large))|(?:input|prompt) (?:is )?too long)\b|上下文.{0,12}(?:过长|超长|超限|长度超过)/i;
const unitMs: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

function errorRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try { value = JSON.parse(value.slice(0, QUOTA_ERROR_TEXT_LIMIT)); }
    catch { return; }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function durationMs(text: string): number {
  let rest = text.trimStart(), milliseconds = 0;
  while (rest) {
    const part = /^(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/i.exec(rest);
    if (!part) break;
    milliseconds += Number(part[1]) * unitMs[part[2][0].toLowerCase()];
    rest = rest.slice(part[0].length).replace(/^[,\s]+/, "");
  }
  return milliseconds;
}

function resetMs(value: unknown): number {
  if (typeof value === "number" || (typeof value === "string" && /^\d{10,13}$/.test(value))) {
    const epoch = Number(value);
    return epoch < 1e12 ? epoch * 1_000 : epoch;
  }
  return typeof value === "string" ? Date.parse(value) : NaN;
}

function retryAfterMs(value: unknown, now: number): number {
  if (typeof value === "number" || (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())))
    return now + Number(value) * 1_000;
  if (typeof value !== "string") return NaN;
  const duration = durationMs(value);
  return duration > 0 ? now + duration : Date.parse(value);
}

export function quotaUpdateFromError(error: unknown, servedModel?: string, now = Date.now()): HarnessQuotaUpdate | undefined {
  const row = errorRecord(error), details = errorRecord(row?.details), nested = errorRecord(row?.error);
  const body = errorRecord(details?.quotaBody), bodyError = errorRecord(body?.error);
  const detailRows = [row?.details, nested?.details, body?.details, bodyError?.details]
    .flatMap(value => Array.isArray(value) ? value.map(errorRecord) : []);
  const fields = [row, details, nested, errorRecord(nested?.details), body, bodyError, errorRecord(bodyError?.details), ...detailRows]
    .filter(field => field !== undefined);
  const text = [error, details?.quotaBody, ...fields.flatMap(field => [field.message, field.error, field.content, field.text])]
    .flatMap(value => typeof value === "string" ? [value.slice(0, QUOTA_ERROR_TEXT_LIMIT)] : []).join("\n");
  const quotaCode = fields.some(field => [field.status, field.code].some(code => code === 429 || code === "429"
    || (typeof code === "string" && code.toLowerCase() === "resource_exhausted")));
  if (contextErrorText.test(text) || (!quotaCode && !quotaErrorText.test(text))) return;

  const retry = /\b(?:resets?|retry(?: again)?|try again)\s+(?:in|after)\s+([^\n]+)/i.exec(text)?.[1];
  const iso = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})/i.exec(text)?.[0];
  const reset = [
    ...fields.map(field => resetMs(field.resetsAt ?? field.resetAt ?? field.resets_at ?? field.reset_at ?? field.quotaResetTime)),
    ...fields.map(field => retryAfterMs(field.retryAfter ?? field.retry_after ?? field["retry-after"] ?? field.retryDelay, now)),
    resetMs(iso), now + durationMs(retry ?? ""),
  ].find(time => time > now && Number.isFinite(new Date(time).getTime()));
  const model = servedModel?.trim() || undefined;
  const bucket = normalizeModelFamilyBucket(model);
  return {
    source: "runtime-error", state: "exhausted", checkedAt: new Date(now).toISOString(),
    ...(model && { servedModel: model }), ...(bucket && { bucket }),
    ...(reset !== undefined && { resetsAt: new Date(reset).toISOString() }),
    message: desktopQuotaExhausted,
  };
}
