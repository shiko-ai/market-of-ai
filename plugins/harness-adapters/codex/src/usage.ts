import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { HarnessReadUsageOptions, HarnessUsageReadResult } from "@vortex-of-ai/ai-law-contracts";
import { walkFiles } from "@vortex-of-ai/ai-tide-core";
import { asRecord, asString } from "./app-server.js";
import { codexHistoryHome } from "./history.js";
import { CODEX_TARGET_ID } from "./location.js";

const parserVersion = 1, maxBatchRecords = 4_000, maxBatchFiles = 1_000;
const countFields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const;
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

function tokenUsage(raw: unknown): Partial<Record<(typeof countFields)[number], number>> | undefined {
  const usage = asRecord(raw);
  const input = count(usage?.input_tokens) ?? count(usage?.prompt_tokens);
  const output = count(usage?.output_tokens) ?? count(usage?.completion_tokens);
  const inputDetails = asRecord(usage?.input_tokens_details ?? usage?.prompt_tokens_details);
  const outputDetails = asRecord(usage?.output_tokens_details ?? usage?.completion_tokens_details);
  const cacheReadTokens = count(inputDetails?.cached_tokens) ?? count(inputDetails?.cached_input_tokens)
    ?? count(usage?.cached_tokens) ?? count(usage?.cached_input_tokens);
  const cacheWriteTokens = count(inputDetails?.cache_creation_tokens) ?? count(inputDetails?.cache_write_tokens)
    ?? count(inputDetails?.cache_write_input_tokens) ?? count(usage?.cache_creation_tokens)
    ?? count(usage?.cache_write_tokens) ?? count(usage?.cache_write_input_tokens);
  const reasoningTokens = count(outputDetails?.reasoning_tokens) ?? count(outputDetails?.reasoning_output_tokens)
    ?? count(usage?.reasoning_tokens) ?? count(usage?.reasoning_output_tokens);
  if (input === undefined || (output === undefined && reasoningTokens === undefined)) return;
  return { inputTokens: Math.max(input, (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)),
    outputTokens: Math.max(output ?? 0, reasoningTokens ?? 0), cacheReadTokens, cacheWriteTokens, reasoningTokens };
}

async function readRows(path: string, since: number) {
  const records = [];
  let cwd: string | undefined, model: string | undefined, previous: ReturnType<typeof tokenUsage>, index = 0;
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    index++;
    let row;
    try { row = asRecord(JSON.parse(line)); } catch { continue; }
    if (!row) continue;
    const payload = asRecord(row.payload) ?? row;
    if (row.type === "session_meta" || row.type === "turn_context") {
      cwd = asString(payload.cwd) ?? cwd;
      model = asString(payload.model) ?? model;
      if (row.type === "session_meta") previous = undefined;
      continue;
    }
    if (payload.type !== "token_count") continue;
    const info = asRecord(payload.info), total = tokenUsage(info?.total_token_usage);
    let usage = tokenUsage(info?.last_token_usage);
    if (total) {
      const prior = previous;
      previous = total;
      if (prior) {
        const delta = countFields.map(field => (total[field] ?? 0) - (prior[field] ?? 0));
        if (delta.every(value => value === 0)) continue;
        if (delta.every(value => value >= 0)) usage = Object.fromEntries(countFields.flatMap((field, at) =>
          total[field] !== undefined || prior[field] !== undefined ? [[field, delta[at]]] : []));
      }
    }
    const stamp = row.timestamp ?? payload.timestamp;
    const date = new Date(typeof stamp === "number" || typeof stamp === "string" ? stamp : NaN);
    if (usage && date.getTime() >= since) records.push({ ...usage, id: path + ":" + index, ts: date.toISOString(),
      model: asString(payload.model) ?? asString(info?.model) ?? model, workspacePath: asString(payload.cwd) ?? cwd });
  }
  return records;
}

export async function readUsage({ since = -Infinity, knownFiles = {} }: HarnessReadUsageOptions = {}): Promise<HarnessUsageReadResult> {
  const overrideDir = process.env.SHIKO_NATIVE_CODEX_DIR;
  const home = resolve(process.env.CODEX_HOME || codexHistoryHome());
  const paths = overrideDir
    ? await walkFiles(resolve(overrideDir), ".jsonl")
    : [...(await walkFiles(join(home, "sessions"), ".jsonl")), ...(await walkFiles(join(home, "archived_sessions"), ".jsonl"))];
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
    const records = await readRows(path, since).catch(() => undefined);
    if (records) {
      batchRecords += records.length;
      scannedFiles.push({ path, mtimeMs, size, records });
    }
  }
  return { targetId: CODEX_TARGET_ID, parserVersion, presentFiles, scannedFiles, ...(truncated && { truncated }) };
}
