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

type TrackedWindow = { window: QuotaWindow; status?: ReturnType<typeof statusOf> };

function windowReset(windows: QuotaWindow[]): string | undefined {
  const primary = primaryQuotaWindowKey({ windows });
  return windows.find(window => window.key === primary)?.resetsAt
    ?? windows.flatMap(window => window.resetsAt ?? []).sort()[0];
}

export class ClaudeQuotaTracker {
  private readonly windows = new Map<string, TrackedWindow>();
  private rejectionReported = false;
  private rejectionReset?: string;

  resetTurn(): void {
    this.rejectionReported = false;
    this.rejectionReset = undefined;
  }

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
    const unassignedStatus = entries.length ? undefined : status;
    let rejected = unassignedStatus === "rejected", found = status !== undefined;
    for (const [key, raw] of entries) {
      const row = asRecord(raw) ?? { utilization: raw };
      const nextStatus = statusOf(row.status) ?? status;
      rejected ||= nextStatus === "rejected";
      const usedPercent = percent(row) ?? (nextStatus === "rejected" ? 100 : undefined);
      const resetsAt = resetTime(row.resetsAt ?? row.resets_at);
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
    const resetsAt = windowReset(state === "exhausted" ? exhausted : low) ?? windowReset(windows)
      ?? (windows.length ? undefined : resetTime(info?.resetsAt ?? info?.resets_at));
    if (rejected && state === "exhausted") {
      this.rejectionReported = true;
      this.rejectionReset = resetsAt;
    }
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
    if (this.rejectionReported && (!resetsAt || resetsAt === this.rejectionReset)) return null;
    this.rejectionReported = true;
    this.rejectionReset = resetsAt;
    const windows = this.activeWindows(nowMs).map(({ window }) => window);
    return { state: "exhausted", source: "runtime-error", checkedAt: new Date(nowMs).toISOString(),
      ...(windows.length && { windows }), ...(resetsAt && { resetsAt }), message: "Claude Code 触发限流（429）" };
  }

  private activeWindows(nowMs: number): TrackedWindow[] {
    for (const [key, { window }] of this.windows) {
      if (window.resetsAt && Date.parse(window.resetsAt) <= nowMs) this.windows.delete(key);
    }
    return [...this.windows.values()];
  }
}
