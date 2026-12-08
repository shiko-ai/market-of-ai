import {
  classifyQuotaState,
  type HarnessQuotaUpdate,
  type QuotaWindow,
} from "@vortex-of-ai/ai-law-contracts";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  const parsed = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : undefined;
}

function parseIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1_000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value.trim());
    if (Number.isFinite(numeric) && numeric > 0) return parseIsoTimestamp(numeric);
    const date = new Date(value.trim());
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  return undefined;
}

function normalizeWindowKey(period: string | undefined): { key: string; label?: string } {
  const lowered = period?.toLowerCase();
  if (!lowered) return { key: "plan", label: "Plan" };
  if (lowered.includes("month") || lowered === "30d") return { key: "30d", label: "Monthly" };
  if (lowered.includes("week") || lowered === "7d") return { key: "7d", label: "Weekly" };
  if (lowered.includes("day") || lowered === "24h" || lowered === "1d") return { key: "24h", label: "Daily" };
  if (lowered === "5h") return { key: "5h", label: "5h" };
  return { key: lowered.replace(/[^a-z0-9_-]+/g, "-") || "plan", label: period };
}

export function parseGrokQuota(stdout: string, checkedAt: string): HarnessQuotaUpdate | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const start = trimmed.indexOf("{");
  if (start < 0) return null;
  let root: Record<string, unknown> | null;
  try {
    root = asRecord(JSON.parse(trimmed.slice(start)));
  } catch {
    return null;
  }
  if (!root) return null;

  const plan = asRecord(root.planUsage) ?? asRecord(root.plan) ?? root;
  const billingCycle = asRecord(root.billingCycle) ?? asRecord(plan.billingCycle);

  const usedCents = asNumber(plan.usedCents) ?? asNumber(plan.spentCents);
  const limitCents = asNumber(plan.limitCents) ?? asNumber(plan.totalCents) ?? asNumber(plan.includedCents);
  const remainingCents = asNumber(plan.remainingCents);

  const rawPercent =
    asNumber(plan.usedPercent) ??
    asNumber(root.usedPercent) ??
    asNumber(root.creditUsagePercent) ??
    asNumber(plan.percentUsed);
  const derivedPercent =
    rawPercent !== undefined
      ? rawPercent
      : limitCents !== undefined && limitCents > 0 && usedCents !== undefined
        ? (usedCents / limitCents) * 100
        : undefined;
  const usedPercent = derivedPercent !== undefined ? Math.max(0, Math.min(100, Math.round(derivedPercent * 10) / 10)) : undefined;

  const limit = limitCents !== undefined && limitCents > 0 ? Math.round(limitCents) / 100 : undefined;
  const remaining =
    remainingCents !== undefined
      ? Math.max(0, Math.round(remainingCents) / 100)
      : limit !== undefined && usedCents !== undefined
        ? Math.max(0, Math.round(limitCents! - usedCents) / 100)
        : undefined;
  const unit = limit !== undefined || remaining !== undefined ? ("usd" as const) : usedPercent !== undefined ? ("percent" as const) : undefined;

  if (usedPercent === undefined && remaining === undefined && limit === undefined) {
    return null;
  }

  const resetsAt =
    parseIsoTimestamp(plan.resetsAtMs) ??
    parseIsoTimestamp(plan.resetsAt) ??
    parseIsoTimestamp(billingCycle?.endsAtMs) ??
    parseIsoTimestamp(billingCycle?.endsAt) ??
    parseIsoTimestamp(root.resetsAtMs) ??
    parseIsoTimestamp(root.resetsAt);

  const { key, label } = normalizeWindowKey(asString(plan.period) ?? asString(billingCycle?.period));
  const window: QuotaWindow = {
    key,
    ...(label ? { label } : {}),
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(unit ? { unit } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  };
  const windows = [window];
  const planLabel = asString(root.planName) ?? asString(plan.planName) ?? asString(root.planType) ?? asString(root.tier);

  return {
    state: classifyQuotaState({ remaining, limit, windows }),
    windows,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(unit ? { unit } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(planLabel ? { planLabel } : {}),
    source: "adapter-query",
    checkedAt,
  };
}
