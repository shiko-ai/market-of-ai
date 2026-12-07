import { constants } from "node:fs";
import { lstat, open, readdir, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { classifyQuotaState, primaryQuotaWindowKey, type HarnessQuotaUpdate, type HarnessReadQuotaOptions,
  type QuotaWindow } from "@vortex-of-ai/ai-law-contracts";
import { checkNativeSessionId } from "@vortex-of-ai/ai-tide-core/adapter";
import { asRecord } from "./app-server.js";
import { codexHistoryHome } from "./history.js";

const BLOCK_BYTES = 256 * 1024;
const TAIL_BYTES = 1024 * 1024;
const MAX_LINE_BYTES = 64 * 1024;
const MAX_ROLLOUTS = 5;
const CREDITS_FALLBACK_MESSAGE = "订阅窗口已满，当前消耗付费积分";

function isBlockingRateLimitReached(row: Record<string, unknown>, outer: Record<string, unknown>): boolean {
  const raw = row.rate_limit_reached_type ?? row.rateLimitReachedType
    ?? outer.rate_limit_reached_type ?? outer.rateLimitReachedType;
  const value = typeof raw === "string" ? raw : asRecord(raw)?.type;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 && normalized !== "none" && normalized !== "null";
}

function number(value: unknown): number | undefined {
  const parsed = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : undefined;
}

function resetTime(value: unknown): string | undefined {
  const numeric = number(value);
  const ms = numeric !== undefined ? numeric * (numeric < 1e12 ? 1000 : 1)
    : typeof value === "string" ? Date.parse(value) : NaN;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function windowKey(minutes: number | undefined, fallback: string): string {
  if (!minutes || !Number.isSafeInteger(minutes) || minutes < 0) return fallback;
  if (minutes % 1440 === 0) return minutes / 1440 + "d";
  if (minutes % 60 === 0) return minutes / 60 + "h";
  return minutes + "m";
}

function readWindow(raw: unknown, fallback: string): QuotaWindow[] {
  const row = asRecord(raw);
  if (!row) return [];
  const used = number(row.usedPercent ?? row.used_percent);
  const resetsAt = resetTime(row.resetsAt ?? row.resets_at);
  if (used === undefined && !resetsAt) return [];
  return [{
    key: windowKey(number(row.windowDurationMins ?? row.window_minutes), fallback),
    ...(used !== undefined && { usedPercent: Math.min(100, Math.max(0, used)) }),
    ...(resetsAt && { resetsAt }),
  }];
}

function isCodexBucket(row: Record<string, unknown>): boolean {
  return [row.limitId, row.limit_id].every(id => id == null || id === "codex");
}

export function parseCodexRateLimits(raw: unknown, checkedAt = new Date().toISOString(),
  source: HarnessQuotaUpdate["source"] = "harness-event"): HarnessQuotaUpdate | null {
  const outer = asRecord(raw);
  if (!outer) return null;
  const codex = asRecord(asRecord(outer.rateLimitsByLimitId)?.codex ?? asRecord(outer.rate_limits_by_limit_id)?.codex);
  const direct = asRecord(outer.rateLimits ?? outer.rate_limits) ?? codex ?? outer;
  const row = isCodexBucket(outer) && isCodexBucket(direct) ? direct : codex;
  if (!row || !isCodexBucket(row)) return null;
  const windows = [...readWindow(row.primary, "5h"), ...readWindow(row.secondary, "7d")];
  const credits = asRecord(row.credits);
  const balance = number(credits?.balance);
  const unlimited = credits?.unlimited === true;
  const hasCredits = (credits?.hasCredits ?? credits?.has_credits) === true;
  const hasPaidCredits = unlimited || (hasCredits && balance !== undefined && balance > 0);
  const remaining = hasCredits && !unlimited && balance !== undefined && (windows.length ? balance > 0 : balance >= 0)
    ? balance : undefined;
  if (!windows.length && remaining === undefined) return null;
  const primary = primaryQuotaWindowKey({ windows });
  const resetsAt = windows.find(window => window.key === primary)?.resetsAt
    ?? windows.flatMap(window => window.resetsAt ?? []).sort()[0];
  const classified = classifyQuotaState({ windows, remaining });
  const hardBlocked = source === "runtime-error" || isBlockingRateLimitReached(row, outer);
  const creditsFallback = classified === "exhausted" && windows.length > 0 && hasPaidCredits && !hardBlocked;
  const state = hardBlocked ? "exhausted" : creditsFallback ? "low" : classified;
  return { source, checkedAt, state,
    ...(windows.length && { windows }), ...(remaining !== undefined && { remaining, unit: "credits" }),
    ...(resetsAt && { resetsAt }), ...(creditsFallback && { message: CREDITS_FALLBACK_MESSAGE }) };
}

type Rollout = { path: string; mtimeMs: number };

async function rolloutFiles(dir: string, suffix: string, candidates: Rollout[] = []): Promise<Rollout[]> {
  const info = await lstat(dir).catch(() => undefined);
  if (!info?.isDirectory()) return candidates;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory()) await rolloutFiles(join(dir, entry.name), suffix, candidates);
  }
  const files = await Promise.all(entries.flatMap(entry => {
    if (!entry.isFile() || !entry.name.startsWith("rollout-") || !entry.name.endsWith(suffix)) return [];
    const path = join(dir, entry.name);
    return lstat(path).then(stat => stat.isFile() ? { path, mtimeMs: stat.mtimeMs } : null, () => null);
  }));
  for (const file of files) if (file) candidates.push(file);
  return candidates;
}

function parseQuotaLine(line: Buffer, mtimeMs: number, nowMs: number): HarnessQuotaUpdate | null {
  if (line.length > MAX_LINE_BYTES || !line.includes("token_count") || !line.includes("rate_limits")) return null;
  try {
    const row = asRecord(JSON.parse(line.toString("utf8")));
    const payload = asRecord(row?.payload) ?? row;
    if (payload?.type !== "token_count" || !asRecord(payload.rate_limits)) return null;
    const time = typeof row?.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
    const checkedAt = new Date(Math.min(Number.isFinite(time) ? time : mtimeMs, nowMs)).toISOString();
    return parseCodexRateLimits(payload, checkedAt);
  } catch { return null; }
}

async function readTail(file: FileHandle, nowMs: number): Promise<HarnessQuotaUpdate | null> {
  const stat = await file.stat();
  if (!stat.isFile()) return null;
  const bytes = Buffer.allocUnsafe(Math.min(stat.size, TAIL_BYTES));
  const position = stat.size - bytes.length;
  let start = bytes.length, lineEnd = bytes.length;
  while (start > 0) {
    const end = start;
    start = Math.max(0, start - BLOCK_BYTES);
    for (let offset = start; offset < end;) {
      const { bytesRead } = await file.read(bytes, offset, end - offset, position + offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    for (let offset = end - 1; offset >= start; offset--) {
      if (bytes[offset] !== 10) continue;
      const quota = parseQuotaLine(bytes.subarray(offset + 1, lineEnd), stat.mtimeMs, nowMs);
      if (quota) return quota;
      lineEnd = offset;
    }
  }
  return position === 0 ? parseQuotaLine(bytes.subarray(0, lineEnd), stat.mtimeMs, nowMs) : null;
}

export async function readCodexOfflineQuota({ environment, nativeSessionId, extraDirs }: HarnessReadQuotaOptions = {}): Promise<HarnessQuotaUpdate | null> {
  const defaultDir = environment ? codexHistoryHome(environment) : process.env.CODEX_HOME || codexHistoryHome();
  const dirs = [...(environment || extraDirs === undefined ? [defaultDir] : []), ...extraDirs ?? []];
  const suffix = nativeSessionId === undefined ? ".jsonl" : "-" + checkNativeSessionId(nativeSessionId) + ".jsonl";
  const roots = [...new Set(dirs.filter(isAbsolute).map(dir => resolve(dir)))];
  const rollouts = (await Promise.all(roots.map(root => rolloutFiles(join(root, "sessions"), suffix)))).flat();
  const candidates = rollouts.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_ROLLOUTS);
  const nowMs = Date.now();
  for (const { path } of candidates) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
    if (!file) continue;
    try {
      const quota = await readTail(file, nowMs);
      if (quota) return quota;
    } finally { await file.close(); }
  }
  return null;
}
