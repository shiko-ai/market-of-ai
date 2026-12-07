import { realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  invalidArgument, timeoutError, unavailable,
  type HarnessListNativeSessionsOptions, type HarnessNativeSessionSummary, type HarnessReadHistoryOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { isPathWithin, runProcess } from "@vortex-of-ai/ai-tide-core";
import { checkNativeSessionId, pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import { asRecord, asString, OPENCODE_TARGET_ID, openCodeEnv } from "../shared.js";
import { dateTime, mapOpenCodeV2Messages } from "./transcript.js";

const maxHistoryBytes = 32 * 1024 * 1024;
export const isMissingOpenCodeSession = (message: string) => /session not found/i.test(message);

export async function waitForOpenCodeMigration(
  entryPath: string, env: Record<string, string>, cwd: string, deadline: number,
): Promise<boolean> {
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeoutError("OpenCode is still migrating v1 session history.");
    const state = await runProcess(entryPath, ["api", "get", "/api/experimental/migration/v1", "--standalone"], {
      cwd, env, timeoutMs: Math.min(remaining, 4_000), maxOutputBytes: 64 * 1024,
    });
    if (state.code !== 0 || state.stdoutTruncated) return false;
    let status: unknown;
    try { status = asRecord(JSON.parse(state.stdout))?.status; }
    catch { return false; }
    if (status === "completed") return true;
    if (status === "failed") throw unavailable("OpenCode could not migrate its v1 session history.");
    if (status !== "running") return false;
    await delay(Math.min(180, Math.max(0, deadline - Date.now())));
  }
}

export function openCodeSessionId(value: unknown): string {
  const id = checkNativeSessionId(value);
  if (id.startsWith("-")) throw invalidArgument("Invalid OpenCode session ID.");
  return id;
}

async function usableDirectory(cwd?: string) {
  return cwd && (await stat(cwd).catch(() => undefined))?.isDirectory() ? cwd : tmpdir();
}

async function sessionJson(
  options: HarnessReadHistoryOptions | HarnessListNativeSessionsOptions,
  args: string[],
  cwd: string,
  operation: string,
  timeoutMs: number,
) {
  const result = await runProcess(options.entryPath, [...args, "--standalone"], {
    cwd, env: openCodeEnv(options.environment), timeoutMs, maxOutputBytes: maxHistoryBytes,
  });
  if (result.timedOut) throw timeoutError(`OpenCode ${operation} timed out.`);
  if (result.stdoutTruncated) throw unavailable(`OpenCode ${operation} exceeded 32 MiB.`);
  if (result.code !== 0 || !result.stdout.trim()) {
    throw unavailable(`OpenCode could not ${operation}.`, { sessionMissing: isMissingOpenCodeSession(result.stderr) });
  }
  try { return asRecord(JSON.parse(result.stdout)); }
  catch { throw unavailable(`OpenCode returned invalid JSON while trying to ${operation}.`); }
}

export async function exportOpenCodeV2Turn(options: HarnessReadHistoryOptions) {
  const id = openCodeSessionId(options.nativeSessionId);
  const exported = await sessionJson(options, ["session", "export", id],
    await usableDirectory(options.cwd), "read native turn evidence", 4_000);
  return asRecord(exported?.info)?.id === id && Array.isArray(exported?.messages) ? exported.messages : undefined;
}

export async function readOpenCodeV2History(options: HarnessReadHistoryOptions) {
  const id = openCodeSessionId(options.nativeSessionId);
  const cwd = await usableDirectory(options.cwd);
  const deadline = Date.now() + 12_000;
  const read = () => sessionJson(options, ["session", "export", id], cwd, "export session history", Math.max(1, deadline - Date.now()));
  let exported;
  try { exported = await read(); }
  catch (error) {
    if (!(error as { details?: { sessionMissing?: boolean } })?.details?.sessionMissing ||
        !(await waitForOpenCodeMigration(options.entryPath, openCodeEnv(options.environment), cwd, deadline))) throw error;
    exported = await read();
  }
  if (!Array.isArray(exported?.messages)) throw unavailable("OpenCode export did not return session messages.");
  return pageHistory(mapOpenCodeV2Messages(exported.messages), options);
}

export async function listOpenCodeV2Sessions(options: HarnessListNativeSessionsOptions) {
  const limit = options.limit ?? 50;
  if (limit <= 0) return [];
  const cwd = await usableDirectory(options.cwd);
  const requested = options.cwd && resolve(options.cwd);
  const roots = requested ? [requested, await realpath(requested).catch(() => requested)] : [];
  const sessions = new Map<string, HarnessNativeSessionSummary>();
  const cursors = new Set<string>();
  const deadline = Date.now() + 15_000;
  await waitForOpenCodeMigration(options.entryPath, openCodeEnv(options.environment), cwd, deadline);
  let cursor: string | null = null;
  do {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) throw timeoutError("OpenCode session listing timed out.");
    const params = ["--param", "parentID=null", "--param", `limit=${Math.min(limit + 50, 100)}`];
    if (cursor) params.push("--param", `cursor=${cursor}`);
    const page = await sessionJson(options, ["api", "session.list", ...params], cwd, "list native sessions", timeoutMs);
    if (!Array.isArray(page?.data)) throw unavailable("OpenCode session listing was invalid.");
    for (const item of page.data) {
      const row = asRecord(item), nativeSessionId = asString(row?.id), directory = asString(asRecord(row?.location)?.directory);
      if (!nativeSessionId || sessions.has(nativeSessionId) ||
          (roots.length && (!directory || !isAbsolute(directory) || !roots.some(root => isPathWithin(root, directory))))) continue;
      const time = asRecord(row?.time);
      sessions.set(nativeSessionId, {
        targetId: OPENCODE_TARGET_ID, nativeSessionId, title: asString(row?.title) ?? undefined,
        cwd: directory ?? undefined, createdAt: dateTime(time?.created), updatedAt: dateTime(time?.updated),
      });
      if (sessions.size >= limit) return [...sessions.values()];
    }
    cursor = asString(asRecord(page.cursor)?.next);
    if (cursor && cursors.has(cursor)) throw unavailable("OpenCode session listing returned a repeated cursor.");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return [...sessions.values()];
}
