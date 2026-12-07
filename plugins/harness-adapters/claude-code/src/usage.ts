import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { HarnessReadUsageOptions, HarnessUsageReadResult, HarnessUsageRecord } from "@vortex-of-ai/ai-law-contracts";
import { walkFiles } from "@vortex-of-ai/ai-tide-core";
import { CLAUDE_TARGET_ID } from "./location.js";
import { claudeConfigDir } from "./native.js";
import { asRecord, asString } from "./transcript.js";

const parserVersion = 2, maxBatchRecords = 4_000, maxBatchFiles = 1_000;
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

async function readRows(path: string, since: number) {
  const records = new Map<string, HarnessUsageRecord>();
  let index = 0;
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    index++;
    let row;
    try { row = asRecord(JSON.parse(line)); } catch { continue; }
    const message = asRecord(row?.message), usage = asRecord(message?.usage);
    if (!row || !message || !usage || (row.type !== "assistant" && message.role !== "assistant")) continue;
    const stamp = row.timestamp, date = new Date(typeof stamp === "number" || typeof stamp === "string" ? stamp : NaN);
    const freshInputTokens = count(usage.input_tokens) ?? count(usage.prompt_tokens);
    const reasoningTokens = count(asRecord(usage.output_tokens_details)?.thinking_tokens)
      ?? count(asRecord(usage.completion_tokens_details)?.thinking_tokens);
    const outputTokens = count(usage.output_tokens) ?? count(usage.completion_tokens);
    if (!(date.getTime() >= since) || freshInputTokens === undefined || (outputTokens === undefined && reasoningTokens === undefined)) continue;
    const creation = asRecord(usage.cache_creation);
    const id = asString(message.id) ?? path + ":" + String(row.sessionId ?? "") + ":" + index;
    records.set(id, { id,
      ts: date.toISOString(), model: asString(message.model) ?? undefined, workspacePath: asString(row.cwd) ?? undefined,
      freshInputTokens, outputTokens, reasoningTokens, cacheReadTokens: count(usage.cache_read_input_tokens),
      cacheWriteTokens: count(usage.cache_creation_input_tokens) ?? (creation
        ? (count(creation.ephemeral_5m_input_tokens) ?? 0) + (count(creation.ephemeral_1h_input_tokens) ?? 0) : undefined),
    });
  }
  return [...records.values()];
}

export async function readUsage({ since = -Infinity, knownFiles = {} }: HarnessReadUsageOptions = {}): Promise<HarnessUsageReadResult> {
  const root = resolve(process.env.SHIKO_NATIVE_CLAUDE_DIR ?? join(claudeConfigDir(), "projects"));
  const paths = await walkFiles(root, ".jsonl");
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
  return { targetId: CLAUDE_TARGET_ID, parserVersion, presentFiles, scannedFiles, ...(truncated && { truncated }) };
}
