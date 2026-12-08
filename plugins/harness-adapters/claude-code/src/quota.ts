import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { classifyQuotaState, primaryQuotaWindowKey, type HarnessQuotaUpdate, type HarnessReadQuotaOptions, type QuotaWindow } from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, redactLogText } from "@vortex-of-ai/ai-tide-core";
import { checkNativeSessionId, manualQuotaReader } from "@vortex-of-ai/ai-tide-core/adapter";
import { asRecord, asString, claudeConfigDir, extractParts } from "./transcript.js";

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

const MAX_OFFLINE_FILES = 12;
const OFFLINE_TAIL_BYTES = 32 * 1024 * 1024;
const OFFLINE_LINE_BYTES = 64 * 1024;

async function offlineTranscripts(root: string, suffix?: string) {
  const projects = join(root, "projects");
  const dirs = await readdir(projects, { withFileTypes: true }).catch(() => []);
  const rows: Array<{ file: string; mtimeMs: number }> = [];
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const folder = join(projects, dir.name);
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      if (suffix && entry.name !== suffix) continue;
      if (!suffix) {
        try { checkNativeSessionId(entry.name.slice(0, -".jsonl".length)); } catch { continue; }
      }
      const file = join(folder, entry.name);
      const info = await lstat(file).catch(() => undefined);
      if (info?.isFile()) rows.push({ file, mtimeMs: info.mtimeMs });
    }
  }
  return rows;
}

async function offlineTail(file: string, mtimeMs: number) {
  const handle = await open(file, "r").catch(() => undefined);
  if (!handle) return [];
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0) return [];
    const length = Math.min(info.size, OFFLINE_TAIL_BYTES);
    const buffer = Buffer.allocUnsafe(length);
    await handle.read(buffer, 0, length, info.size - length);
    const lines = buffer.toString("utf8").split("\n");
    if (info.size > length) lines.shift();
    const rows: Array<{ row: Record<string, unknown>; at: number }> = [];
    for (const line of lines) {
      if (!line || line.length > OFFLINE_LINE_BYTES) continue;
      if (!/"(?:quotaLimits|rate_limit_info|rate_limit_event)"|"error":"rate_limit/.test(line)) continue;
      let row: Record<string, unknown> | null = null;
      try { row = asRecord(JSON.parse(line)); } catch { continue; }
      if (!row) continue;
      const parsed = Date.parse(asString(row.timestamp) ?? "");
      rows.push({ row, at: Number.isFinite(parsed) ? parsed : mtimeMs });
    }
    return rows;
  } finally {
    await handle.close();
  }
}

function offlineQuota(row: Record<string, unknown>, tracker: ClaudeQuotaTracker, at: number) {
  const info = asRecord(asRecord(row.apiErrorParams)?.rate_limit_info)
    ?? asRecord(row.quotaLimits)
    ?? asRecord(row.rate_limit_info);
  if (info) return tracker.consumeRateLimitEvent({ rate_limit_info: info }, at);
  if (row.type === "rate_limit_event") return tracker.consumeRateLimitEvent(row, at);
  if (row.type === "assistant" && (row.error === "rate_limit" || row.error === "rate_limit_error"))
    return tracker.consumeRateLimitError(row, asString(row.error) ?? undefined, at);
  if (row.type === "result" && row.is_error === true)
    return tracker.consumeRateLimitError(row, asString(row.result) ?? asString(row.error) ?? undefined, at);
  return null;
}

function parseClaudeUsage(value: unknown, checkedAt: string): HarnessQuotaUpdate | null {
  const row = asRecord(value);
  if (!row) return null;
  const quota = new ClaudeQuotaTracker().consumeRateLimitEvent({ rate_limits: row }, Date.parse(checkedAt));
  return quota?.windows?.some(window => window.usedPercent !== undefined) ? { ...quota, source: "adapter-query" } : null;
}

const readClaudeManualQuota = manualQuotaReader(
  ["-p", "/usage", "--output-format", "json", "--tools", "", "--strict-mcp-config"],
  (stdout, checkedAt) => {
    try {
      const reply = asRecord(JSON.parse(stdout));
      if (reply?.is_error === true) return null;
      const result = typeof reply?.result === "string" ? asRecord(JSON.parse(reply.result)) : asRecord(reply?.result);
      const body = result ?? reply;
      return parseClaudeUsage(body?.rate_limits ?? body?.usage ?? body, checkedAt);
    } catch { return null; }
  },
);

async function readClaudeJsonFile(path: string): Promise<Record<string, unknown> | null> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return null;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return null;
    return asRecord(JSON.parse(await file.readFile("utf8")));
  } catch { return null; }
  finally { await file.close(); }
}

async function readClaudeCachedUsage(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return null;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return null;
    const config = asRecord(JSON.parse(await file.readFile("utf8")));
    return parseClaudeUsage(config?.cachedUsageUtilization, info.mtime.toISOString());
  } catch { return null; }
  finally { await file.close(); }
}

const OFFICIAL_ANTHROPIC_HOST = "api.anthropic.com";

function inspectCustomBaseUrl(rawUrl: string): { isCustom: boolean; safeHost?: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { isCustom: false };
  try {
    const parsed = new URL(trimmed);
    const hostname = parsed.hostname.toLowerCase();
    if (parsed.protocol === "https:" && hostname === OFFICIAL_ANTHROPIC_HOST) {
      return { isCustom: false };
    }
    const host = parsed.host.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, "").trim().slice(0, 80);
    return { isCustom: true, ...(host ? { safeHost: host } : {}) };
  } catch {
    return { isCustom: true };
  }
}

async function detectCustomEndpointQuotaNotice(
  profile: string,
  runtimeEnv?: Record<string, string | undefined>,
): Promise<string | null> {
  const [settings, localSettings] = await Promise.all([
    readClaudeJsonFile(join(profile, "settings.json")),
    readClaudeJsonFile(join(profile, "settings.local.json")),
  ]);
  const settingsEnv = asRecord(settings?.env);
  const localEnv = asRecord(localSettings?.env);
  const readVar = (key: string): string | undefined => {
    for (const source of [runtimeEnv, localEnv, settingsEnv]) {
      if (!source || !(key in source)) continue;
      const value = source[key];
      if (typeof value === "string") return value.trim();
    }
    return undefined;
  };

  const baseUrl = readVar("ANTHROPIC_BASE_URL");
  if (baseUrl) {
    const inspected = inspectCustomBaseUrl(baseUrl);
    if (inspected.isCustom) {
      return inspected.safeHost
        ? `当前配置指向自定义端点（${inspected.safeHost}，非 Anthropic 官方订阅），无法查询 Claude 官方订阅额度；请在对应网关或官方账号池中查看。`
        : "当前配置指向自定义端点（非 Anthropic 官方订阅），无法查询 Claude 官方订阅额度；请在对应网关或官方账号池中查看。";
    }
  }

  const apiKey = readVar("ANTHROPIC_API_KEY");
  if (apiKey) {
    return "当前配置使用 ANTHROPIC_API_KEY（非 Anthropic 官方订阅），无法查询 Claude 官方订阅额度；请在 Anthropic Console 或官方账号池中查看。";
  }

  return null;
}

export async function readClaudeOfflineQuota(options: HarnessReadQuotaOptions = {}): Promise<HarnessQuotaUpdate | null> {
  const { environment, nativeSessionId, extraDirs } = options;
  const defaultDir = environment ? claudeConfigDir(environment)
    : resolve(process.env.CLAUDE_CONFIG_DIR?.trim() || claudeConfigDir());
  const roots = new Set<string>([
    ...(environment || extraDirs === undefined ? [defaultDir] : []),
    ...(extraDirs ?? []).filter(isAbsolute).map(dir => resolve(dir)),
  ]);
  const cachePaths = [...roots].map(root => join(root, ".claude.json"));
  if (!environment && roots.has(join(homedir(), ".claude")) && !process.env.CLAUDE_CONFIG_DIR?.trim())
    cachePaths.push(join(homedir(), ".claude.json"));
  const cached = (await Promise.all(cachePaths.map(readClaudeCachedUsage)))
    .filter((quota): quota is HarnessQuotaUpdate => quota !== null)
    .sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt))[0] ?? null;
  const suffix = nativeSessionId === undefined ? undefined : checkNativeSessionId(nativeSessionId) + ".jsonl";
  const files = (await Promise.all([...roots].map(root => offlineTranscripts(root, suffix))))
    .flat().sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_OFFLINE_FILES);
  const latest = await Promise.all(files.map(async ({ file, mtimeMs }) => {
    const tracker = new ClaudeQuotaTracker();
    let last: HarnessQuotaUpdate | null = null;
    for (const { row, at } of (await offlineTail(file, mtimeMs)).sort((a, b) => a.at - b.at)) {
      last = offlineQuota(row, tracker, at) ?? last;
    }
    return last;
  }));
  const snapshot = [cached, ...latest].filter((quota): quota is HarnessQuotaUpdate => quota !== null)
    .sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt))[0] ?? null;
  const profile = environment ? defaultDir : roots.size === 1 ? [...roots][0] : undefined;
  if (!profile) return snapshot;
  if (options.manual === true && !snapshot) {
    const customNotice = await detectCustomEndpointQuotaNotice(profile, environment ? environment.env : process.env);
    if (customNotice) {
      return {
        state: "unknown",
        source: "adapter-query",
        checkedAt: new Date().toISOString(),
        message: customNotice,
      };
    }
  }
  const home = environment?.env?.HOME ?? environment?.homeDir ?? homedir();
  return readClaudeManualQuota(options, profile, buildIsolatedEnv(process.env, { HOME: home, CLAUDE_CONFIG_DIR: profile }), snapshot);
}
