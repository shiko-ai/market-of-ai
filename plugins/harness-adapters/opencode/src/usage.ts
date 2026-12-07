import { lstat, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { HarnessReadUsageOptions, HarnessUsageReadResult } from "@vortex-of-ai/ai-law-contracts";
import { readJsonFile, walkFiles } from "@vortex-of-ai/ai-tide-core";
import { OPENCODE_TARGET_ID } from "./location.js";
import { asRecord, asString } from "./transcript.js";

const parserVersion = 2, maxBatchRecords = 4_000, maxBatchFiles = 1_000;
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

function usageRecord(raw: unknown, path: string, since: number) {
  const row = asRecord(raw), tokens = asRecord(row?.tokens);
  if (row?.role !== "assistant" || !tokens) return;
  const time = asRecord(row.time), stamp = time?.completed ?? time?.created ?? row.timestamp;
  const date = new Date(typeof stamp === "number" || typeof stamp === "string" ? stamp : NaN);
  const freshInputTokens = count(tokens.input), outputTokens = count(tokens.output), reasoningTokens = count(tokens.reasoning);
  if (!(date.getTime() >= since) || freshInputTokens === undefined || (outputTokens === undefined && reasoningTokens === undefined)) return;
  const cache = asRecord(tokens.cache), model = asString(row.modelID) ?? undefined, provider = asString(row.providerID);
  return { id: asString(row.id) ?? path, ts: date.toISOString(), model, upstreamModel: provider && model ? provider + "/" + model : undefined,
    workspacePath: asString(asRecord(row.path)?.cwd) ?? asString(row.cwd) ?? undefined, freshInputTokens, outputTokens, reasoningTokens,
    cacheReadTokens: count(cache?.read), cacheWriteTokens: count(cache?.write) };
}

export async function readUsage({ since = -Infinity, knownFiles = {} }: HarnessReadUsageOptions = {}): Promise<HarnessUsageReadResult> {
  const root = resolve(process.env.SHIKO_NATIVE_OPENCODE_DIR ?? join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode"));
  const messages = join(root, "storage", "message");
  const directory = (await stat(messages).catch(() => undefined))?.isDirectory() ? messages : root;
  const paths = await walkFiles(directory, ".json");
  const presentFiles: string[] = [], scannedFiles = [];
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
  const scannedCounts = new Map(scannedFiles.map(({ path, records }) => [path, records.length]));
  const hasRecords = presentFiles.some(path => (scannedCounts.get(path) ?? knownFiles[path]?.records ?? 1) > 0);
  const notices = !truncated && !hasRecords && (await stat(join(root, "opencode.db")).catch(() => undefined))?.isFile()
    ? ["检测到 OpenCode SQLite 数据库（opencode.db），当前版本尚未计入其用量。"] : undefined;
  return { targetId: OPENCODE_TARGET_ID, parserVersion, presentFiles, scannedFiles, ...(truncated && { truncated }), notices };
}
