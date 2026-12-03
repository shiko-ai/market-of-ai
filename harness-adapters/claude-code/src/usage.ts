import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { HarnessReadUsageOptions, HarnessUsageReadResult } from "@vortex-of-ai/ai-law-contracts";
import { CLAUDE_TARGET_ID } from "./location.js";
import { claudeConfigDir } from "./native.js";
import { asRecord, asString } from "./transcript.js";

const parserVersion = 1;
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

async function readRows(path: string, since: number) {
  const records = [];
  let index = 0;
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    index++;
    let row;
    try { row = asRecord(JSON.parse(line)); } catch { continue; }
    const message = asRecord(row?.message), usage = asRecord(message?.usage);
    if (!row || !message || !usage || (row.type !== "assistant" && message.role !== "assistant")) continue;
    const stamp = row.timestamp, date = new Date(typeof stamp === "number" || typeof stamp === "string" ? stamp : NaN);
    const freshInputTokens = count(usage.input_tokens) ?? count(usage.prompt_tokens);
    const reasoningTokens = count(asRecord(usage.output_tokens_details ?? usage.completion_tokens_details)?.thinking_tokens);
    const outputTokens = count(usage.output_tokens) ?? count(usage.completion_tokens);
    if (!(date.getTime() >= since) || freshInputTokens === undefined || (outputTokens === undefined && reasoningTokens === undefined)) continue;
    const creation = asRecord(usage.cache_creation);
    records.push({ id: asString(message.id) ?? path + ":" + String(row.sessionId ?? "") + ":" + index,
      ts: date.toISOString(), model: asString(message.model) ?? undefined, workspacePath: asString(row.cwd) ?? undefined,
      freshInputTokens, outputTokens, reasoningTokens, cacheReadTokens: count(usage.cache_read_input_tokens),
      cacheWriteTokens: count(usage.cache_creation_input_tokens) ?? (creation
        ? (count(creation.ephemeral_5m_input_tokens) ?? 0) + (count(creation.ephemeral_1h_input_tokens) ?? 0) : undefined),
    });
  }
  return records;
}

export async function readUsage({ since = -Infinity, knownFiles = {} }: HarnessReadUsageOptions = {}): Promise<HarnessUsageReadResult> {
  const root = resolve(process.env.SHIKO_NATIVE_CLAUDE_DIR ?? join(claudeConfigDir(), "projects"));
  const listing = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  const paths = listing.flatMap(file => file.isFile() && file.name.endsWith(".jsonl") ? [join(file.parentPath, file.name)] : []).sort();
  const presentFiles: string[] = [], scannedFiles = [];
  for (const path of paths) {
    const file = await lstat(path).catch(() => undefined);
    if (!file?.isFile()) continue;
    presentFiles.push(path);
    const { mtimeMs, size } = file, known = knownFiles[path];
    if (known?.mtimeMs === mtimeMs && known.size === size && (known.parserVersion ?? 1) === parserVersion) continue;
    const records = await readRows(path, since).catch(() => undefined);
    if (records) scannedFiles.push({ path, mtimeMs, size, records });
  }
  return { targetId: CLAUDE_TARGET_ID, parserVersion, presentFiles, scannedFiles };
}
