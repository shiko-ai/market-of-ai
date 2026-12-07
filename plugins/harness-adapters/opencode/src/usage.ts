import { lstat, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { HarnessReadUsageOptions, HarnessUsageReadResult, HarnessUsageRecord } from "@vortex-of-ai/ai-law-contracts";
import { readJsonFile, walkFiles } from "@vortex-of-ai/ai-tide-core";
import { OPENCODE_TARGET_ID } from "./location.js";
import { asRecord, asString } from "./transcript.js";

const parserVersion = 3, maxBatchRecords = 4_000, maxBatchFiles = 1_000;
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

function usageRecord(raw: unknown, fallbackId: string, since: number): HarnessUsageRecord | undefined {
  const row = asRecord(raw), tokens = asRecord(row?.tokens);
  if (row?.role !== "assistant" || !tokens) return;
  const time = asRecord(row.time), stamp = time?.completed ?? time?.created ?? row.timestamp;
  const date = new Date(typeof stamp === "number" || typeof stamp === "string" ? stamp : NaN);
  const freshInputTokens = count(tokens.input), outputTokens = count(tokens.output), reasoningTokens = count(tokens.reasoning);
  if (!(date.getTime() >= since) || freshInputTokens === undefined || (outputTokens === undefined && reasoningTokens === undefined)) return;
  const cache = asRecord(tokens.cache), model = asString(row.modelID) ?? undefined, provider = asString(row.providerID);
  return { id: asString(row.id) ?? fallbackId, ts: date.toISOString(), model, upstreamModel: provider && model ? provider + "/" + model : undefined,
    workspacePath: asString(asRecord(row.path)?.cwd) ?? asString(row.cwd) ?? undefined, freshInputTokens, outputTokens, reasoningTokens,
    cacheReadTokens: count(cache?.read), cacheWriteTokens: count(cache?.write) };
}

async function readSqliteUsage(dbPath: string, since: number, limit: number): Promise<{ records: HarnessUsageRecord[]; truncated: boolean } | null> {
  try {
    const sqlite = await import("node:sqlite");
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message'").get() as { name?: string } | undefined;
      if (!table?.name) return { records: [], truncated: false };
      const sinceMs = Number.isFinite(since) ? Math.floor(since) : 0;
      const rows = db.prepare(
        "SELECT id, data FROM message WHERE time_created >= ? AND data LIKE '%\"role\":\"assistant\"%' ORDER BY time_created DESC LIMIT ?",
      ).all(sinceMs, limit + 1) as Array<{ id?: string; data?: string }>;
      const truncated = rows.length > limit;
      const records: HarnessUsageRecord[] = [];
      for (const row of truncated ? rows.slice(0, limit) : rows) {
        if (typeof row.data !== "string") continue;
        try {
          const parsed = JSON.parse(row.data);
          const rec = usageRecord(parsed, typeof row.id === "string" && row.id ? row.id : dbPath, since);
          if (rec) records.push(rec);
        } catch {
          // Skip malformed message rows without aborting the database scan.
        }
      }
      return { records, truncated };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function readUsage({ since = -Infinity, knownFiles = {} }: HarnessReadUsageOptions = {}): Promise<HarnessUsageReadResult> {
  const root = resolve(process.env.SHIKO_NATIVE_OPENCODE_DIR ?? join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode"));
  const messages = join(root, "storage", "message");
  const directory = (await stat(messages).catch(() => undefined))?.isDirectory() ? messages : root;
  const paths = await walkFiles(directory, ".json");
  const presentFiles: string[] = [], scannedFiles: NonNullable<HarnessUsageReadResult["scannedFiles"]> = [];
  let batchRecords = 0, truncated = false;
  for (const path of paths) {
    const file = await lstat(path).catch(() => undefined);
    if (!file?.isFile()) continue;
    presentFiles.push(path);
    const { mtimeMs, size } = file, known = knownFiles[path];
    if (known?.mtimeMs === mtimeMs && known.size === size && (known.parserVersion ?? 1) === parserVersion) continue;
    if (scannedFiles.length > 0 && (batchRecords >= maxBatchRecords || scannedFiles.length >= maxBatchFiles)) {
      truncated = true;
      continue;
    }
    const raw = await readJsonFile(path).catch(error => error instanceof SyntaxError ? null : undefined);
    if (raw === undefined) continue;
    const record = usageRecord(raw, path, since);
    if (record) batchRecords++;
    scannedFiles.push({ path, mtimeMs, size, records: record ? [record] : [] });
  }
  const dbPath = join(root, "opencode.db");
  const dbStat = await stat(dbPath).catch(() => undefined);
  let sqliteFailed = false;
  if (dbStat?.isFile()) {
    const walStat = await stat(`${dbPath}-wal`).catch(() => undefined);
    const mtimeMs = Math.max(dbStat.mtimeMs, walStat?.isFile() ? walStat.mtimeMs : 0);
    const size = dbStat.size + (walStat?.isFile() ? walStat.size : 0);
    const known = knownFiles[dbPath];
    if (known?.mtimeMs === mtimeMs && known.size === size && (known.parserVersion ?? 1) === parserVersion) {
      presentFiles.push(dbPath);
    } else {
      const remaining = Math.max(1, maxBatchRecords - batchRecords);
      const sqliteResult = await readSqliteUsage(dbPath, since, remaining);
      if (sqliteResult) {
        presentFiles.push(dbPath);
        batchRecords += sqliteResult.records.length;
        if (sqliteResult.truncated) truncated = true;
        scannedFiles.push({ path: dbPath, mtimeMs, size, records: sqliteResult.records });
      } else {
        sqliteFailed = true;
      }
    }
  }
  const scannedCounts = new Map(scannedFiles.map(({ path, records }) => [path, records.length]));
  const hasRecords = presentFiles.some(path => (scannedCounts.get(path) ?? knownFiles[path]?.records ?? 1) > 0);
  const notices = sqliteFailed && !truncated && !hasRecords
    ? ["检测到 OpenCode SQLite 数据库（opencode.db），当前未能读取，尚未计入其用量。"] : undefined;
  return { targetId: OPENCODE_TARGET_ID, parserVersion, presentFiles, scannedFiles, ...(truncated && { truncated }), notices };
}
