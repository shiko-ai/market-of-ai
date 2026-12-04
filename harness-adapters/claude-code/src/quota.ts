import { classifyQuotaState, primaryQuotaWindowKey, type HarnessQuotaUpdate, type QuotaWindow } from "@vortex-of-ai/ai-law-contracts";
import { redactLogText } from "@vortex-of-ai/ai-tide-core";
import { asRecord, asString, extractParts } from "./transcript.js";

const DEFAULT_COOLDOWN_MS = 60_000;
const DURATION_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
const RATE_LIMIT_STATUS = /^(?:API Error:\s*429\b|(?:API Error:\s*)?(?:(?:HTTP(?:\/[\d.]+)?|status(?: code)?)[ :]+429\b|Request rejected\s*\(429\))|429(?=$|\s*[:{]|\s+too many requests\b))/i;
const RATE_LIMIT_TEXT = /^(?:API Error:\s*)?(?:rate_limit(?:_error)?\b|rate limit (?:exceeded|reached)\b|too many requests\b|(?:you(?:'ve| have)\s+)?hit your limit\b)/i;

const windowKeys = new Map([
  ["five_hour", "5h"], ["seven_day", "7d"], ["seven_day_opus", "7d-opus"], ["seven_day_sonnet", "7d-sonnet"],
]);

function number(value: unknown): number | undefined {
  const parsed = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : undefined;
}

function iso(ms: number): string | undefined {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function resetTime(value: unknown): string | undefined {
  const numeric = number(value);
  return iso(numeric !== undefined ? numeric * (numeric < 1e12 ? 1000 : 1)
    : typeof value === "string" ? Date.parse(value) : NaN);
}

function futureReset(resetsAt: string | undefined, nowMs: number): string | undefined {
  return resetsAt && Date.parse(resetsAt) > nowMs ? resetsAt : undefined;
}

function relativeResetTime(text: string, nowMs: number): string | undefined {
  const duration = /\bresets\s+in\s+(\d+[dhms](?:\s*\d+[dhms])*)\b/i.exec(text)?.[1];
  if (!duration) return undefined;
  let delay = 0;
  for (const [, amount, unit] of duration.toLowerCase().matchAll(/(\d+)([dhms])/g)) {
    delay += Number(amount) * DURATION_MS[unit as keyof typeof DURATION_MS];
  }
  return iso(nowMs + delay);
}

function percent(row: Record<string, unknown>): number | undefined {
  const explicit = number(row.used_percentage ?? row.usedPercent);
  if (explicit !== undefined) return Math.max(0, Math.min(100, explicit));
  const utilization = number(row.utilization);
  if (utilization === undefined || utilization < 0 || utilization > 100) return undefined;
  return utilization < 1 ? Math.min(99.9, Math.round(utilization * 1000) / 10) : utilization === 1 ? 100 : utilization;
}

function statusOf(value: unknown) {
  return value === "allowed" || value === "allowed_warning" || value === "rejected" ? value : undefined;
}

type TrackedWindow = { window: QuotaWindow; status?: ReturnType<typeof statusOf> };

function windowReset(windows: QuotaWindow[]): string | undefined {
  const primary = primaryQuotaWindowKey({ windows });
  return windows.find(window => window.key === primary)?.resetsAt
    ?? windows.flatMap(window => window.resetsAt ?? []).sort()[0];
}

export class ClaudeQuotaTracker {
  private readonly windows = new Map<string, TrackedWindow>();
  private rejection?: { resetsAt: string; message?: string };

  resetTurn(): void {
    this.rejection = undefined;
  }

  consumeRateLimitEvent(msg: Record<string, unknown>, nowMs = Date.now()): HarnessQuotaUpdate | null {
    const info = asRecord(msg.rate_limit_info);
    const limits = asRecord(msg.rate_limits);
    const status = statusOf(info?.status ?? msg.status);
    const eventReset = resetTime(info?.resetsAt ?? info?.resets_at ?? msg.resetsAt ?? msg.resets_at);
    const fallbackReset = new Date(nowMs + DEFAULT_COOLDOWN_MS).toISOString();
    const entries: [string, unknown][] = Object.entries(limits ?? {}).flatMap(([kind, raw]) => {
      const key = windowKeys.get(kind);
      return key ? [[key, raw]] : [];
    });
    if (info) {
      const key = typeof info.rateLimitType === "string" ? windowKeys.get(info.rateLimitType) : undefined;
      if (key) entries.push([key, info]);
      else if (!entries.length && percent(info) !== undefined) entries.push(["rate-limit", info]);
    }
    const unassignedStatus = entries.length ? undefined : status;
    let rejected = unassignedStatus === "rejected", found = status !== undefined;
    for (const [key, raw] of entries) {
      const row = asRecord(raw) ?? { utilization: raw };
      const nextStatus = statusOf(row.status) ?? status;
      rejected ||= nextStatus === "rejected";
      const usedPercent = percent(row) ?? (nextStatus === "rejected" ? 100 : undefined);
      const rowReset = resetTime(row.resetsAt ?? row.resets_at);
      const resetsAt = nextStatus === "rejected"
        ? futureReset(rowReset, nowMs) ?? futureReset(eventReset, nowMs) ?? fallbackReset : rowReset;
      if (usedPercent === undefined && !resetsAt && !nextStatus) continue;
      found = true;
      if (key !== "rate-limit") this.windows.delete("rate-limit");
      this.windows.set(key, { status: nextStatus,
        window: { key, ...(usedPercent !== undefined && { usedPercent }), ...(resetsAt && { resetsAt }) } });
    }
    if (!found) return null;
    const windows: QuotaWindow[] = [], exhausted: QuotaWindow[] = [], low: QuotaWindow[] = [];
    for (const { window, status } of this.activeWindows(nowMs)) {
      windows.push(window);
      const classified = classifyQuotaState({ windows: [window] });
      if (status === "rejected" || classified === "exhausted") exhausted.push(window);
      else if (status === "allowed_warning" || classified === "low") low.push(window);
    }
    const state = unassignedStatus === "rejected" || exhausted.length ? "exhausted"
      : unassignedStatus === "allowed_warning" || low.length ? "low" : "ok";
    const stateReset = windowReset(state === "exhausted" ? exhausted : low);
    const rejectionReset = rejected && state === "exhausted"
      ? (unassignedStatus === "rejected"
        ? futureReset(eventReset, nowMs) ?? futureReset(stateReset, nowMs)
        : futureReset(stateReset, nowMs) ?? futureReset(eventReset, nowMs)) ?? fallbackReset
      : undefined;
    if (rejectionReset) this.rejection = { resetsAt: rejectionReset };
    const resetsAt = rejectionReset ?? stateReset ?? windowReset(windows) ?? (windows.length ? undefined : eventReset);
    return { state, source: "harness-event", checkedAt: new Date(nowMs).toISOString(),
      ...(windows.length && { windows }), ...(resetsAt && { resetsAt }) };
  }

  consumeRateLimitError(msg: Record<string, unknown>, errorText?: string, nowMs = Date.now()): HarnessQuotaUpdate | null {
    const error = asString(msg.error);
    const marked = error === "rate_limit" || error === "rate_limit_error" || msg.status === 429;
    const content = extractParts(asRecord(msg.message)?.content).flatMap(part => part.type === "text" ? [part.text] : []);
    const errors = Array.isArray(msg.errors) ? msg.errors : [];
    const details = [...content, ...errors, errorText, ...(marked ? [] : [error])]
      .map(asString).filter((text): text is string => text !== null);
    const reasons = marked ? details : details.filter(text => RATE_LIMIT_STATUS.test(text) || RATE_LIMIT_TEXT.test(text));
    if (!marked && !reasons.length) return null;

    const retryAfter = number(msg.retry_after ?? msg.retryAfter);
    const info = asRecord(msg.rate_limit_info);
    const resetsAt = resetTime(msg.resetsAt ?? msg.resets_at ?? info?.resetsAt ?? info?.resets_at)
      ?? (retryAfter !== undefined && retryAfter >= 0 ? iso(nowMs + retryAfter * 1000) : undefined)
      ?? relativeResetTime(reasons.join(" "), nowMs)
      ?? futureReset(this.rejection?.resetsAt, nowMs)
      ?? new Date(nowMs + DEFAULT_COOLDOWN_MS).toISOString();
    const reason = reasons.find(text => RATE_LIMIT_STATUS.exec(text)?.[0] !== text) ?? this.rejection?.message ?? reasons[0];
    const message = reason && Array.from(redactLogText(reason).replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").trim()).slice(0, 160).join("");
    if (this.rejection?.resetsAt === resetsAt && this.rejection.message === message) return null;
    this.rejection = { resetsAt, message };
    const windows = this.activeWindows(nowMs).map(({ window }) => window);
    return { state: "exhausted", source: "runtime-error", checkedAt: new Date(nowMs).toISOString(), resetsAt,
      ...(windows.length && { windows }), ...(message && { message }) };
  }

  private activeWindows(nowMs: number): TrackedWindow[] {
    for (const [key, { window }] of this.windows) {
      if (window.resetsAt && Date.parse(window.resetsAt) <= nowMs) this.windows.delete(key);
    }
    return [...this.windows.values()];
  }
}
