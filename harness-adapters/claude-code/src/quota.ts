import { classifyQuotaState, primaryQuotaWindowKey, type HarnessQuotaUpdate, type QuotaWindow } from "@vortex-of-ai/ai-law-contracts";
import { asRecord } from "./transcript.js";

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

export class ClaudeQuotaTracker {
  private readonly windows = new Map<string, QuotaWindow>();
  private rejected = false;

  get reportedRejection(): boolean { return this.rejected; }
  resetTurn(): void { this.rejected = false; }

  consumeRateLimitEvent(msg: Record<string, unknown>, nowMs = Date.now()): HarnessQuotaUpdate | null {
    const info = asRecord(msg.rate_limit_info);
    const limits = asRecord(msg.rate_limits);
    const status = statusOf(info?.status ?? msg.status);
    const entries: [string, unknown][] = Object.entries(limits ?? {}).flatMap(([kind, raw]) => {
      const key = windowKeys.get(kind);
      return key ? [[key, raw]] : [];
    });
    if (info) {
      const key = typeof info.rateLimitType === "string" ? windowKeys.get(info.rateLimitType) : undefined;
      if (key) entries.push([key, info]);
      else if (!entries.length && percent(info) !== undefined) entries.push(["rate-limit", info]);
    }
    let rejected = status === "rejected", warning = status === "allowed_warning", found = status !== undefined;
    for (const [key, raw] of entries) {
      const row = asRecord(raw) ?? { utilization: raw };
      const nextStatus = statusOf(row.status);
      rejected ||= nextStatus === "rejected";
      warning ||= nextStatus === "allowed_warning";
      const usedPercent = percent(row) ?? (nextStatus === "rejected" ? 100 : undefined);
      const resetsAt = resetTime(row.resetsAt ?? row.resets_at);
      if (usedPercent === undefined && !resetsAt && !nextStatus) continue;
      found = true;
      if (key !== "rate-limit") this.windows.delete("rate-limit");
      this.windows.set(key, { key, ...(usedPercent !== undefined && { usedPercent }), ...(resetsAt && { resetsAt }) });
    }
    if (!found) return null;
    this.rejected ||= rejected;
    const windows = this.activeWindows(nowMs);
    const classified = classifyQuotaState({ windows });
    const state = rejected || classified === "exhausted" ? "exhausted" : warning ? "low" : classified === "unknown" ? "ok" : classified;
    const primary = primaryQuotaWindowKey({ windows });
    const resetsAt = resetTime(info?.resetsAt ?? info?.resets_at) ?? windows.find(window => window.key === primary)?.resetsAt
      ?? windows.flatMap(window => window.resetsAt ?? []).sort()[0];
    return { state, source: "harness-event", checkedAt: new Date(nowMs).toISOString(),
      ...(windows.length && { windows }), ...(resetsAt && { resetsAt }) };
  }

  consumeRateLimitError(msg: Record<string, unknown>, errorText?: string, nowMs = Date.now()): HarnessQuotaUpdate | null {
    const errors = Array.isArray(msg.errors) ? msg.errors.filter(error => typeof error === "string") : [];
    const hint = [typeof msg.error === "string" ? msg.error : "", errorText, ...errors].join(" ");
    if (/\b529\b|\boverloaded(?:_error)?\b/i.test(hint)
      || (msg.error !== "rate_limit" && !/\b429\b|rate[_\s-]?limit|hit your limit/i.test(hint))) return null;
    const retryAfter = number(msg.retry_after ?? msg.retryAfter);
    const info = asRecord(msg.rate_limit_info);
    const resetsAt = resetTime(msg.resetsAt ?? msg.resets_at ?? info?.resetsAt)
      ?? (retryAfter !== undefined && retryAfter >= 0 ? iso(nowMs + retryAfter * 1000) : undefined);
    const windows = this.activeWindows(nowMs);
    this.rejected = true;
    return { state: "exhausted", source: "runtime-error", checkedAt: new Date(nowMs).toISOString(),
      ...(windows.length && { windows }), ...(resetsAt && { resetsAt }), message: "Claude Code 触发限流（429）" };
  }

  private activeWindows(nowMs: number): QuotaWindow[] {
    for (const [key, window] of this.windows) {
      if (window.resetsAt && Date.parse(window.resetsAt) <= nowMs) this.windows.delete(key);
    }
    return [...this.windows.values()];
  }
}
