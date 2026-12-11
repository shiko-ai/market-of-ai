import { basename, join } from "node:path";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { HarnessReadUsageOptions, HarnessUsageRecord } from "@vortex-of-ai/ai-law-contracts";
import { walkFiles } from "@vortex-of-ai/ai-tide-core";
import { scanLocalUsage, usageCount, usageId, usageObject, usageText, usageTime } from "@vortex-of-ai/ai-tide-core/adapter";

const HEADER_BYTES = 64 * 1024;

async function readSessionId(path: string): Promise<string | undefined> {
  try {
    if (await realpath(path) !== path) return;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile()) return;
      const buffer = Buffer.alloc(Math.min(info.size, HEADER_BYTES));
      let used = 0;
      while (used < buffer.length) {
        const { bytesRead } = await file.read(buffer, used, buffer.length - used, used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      const raw = buffer.subarray(0, used).toString("utf8");
      const newline = path.endsWith(".jsonl") ? raw.indexOf("\n") : -1;
      if (newline >= 0 || info.size <= used) {
        const row = usageObject(JSON.parse(newline >= 0 ? raw.slice(0, newline) : raw));
        return typeof row?.sessionId === "string" ? row.sessionId : undefined;
      }
      // Gemini writes sessionId as the first property in both legacy JSON and JSONL metadata.
      // Read only the bounded prefix of a large transcript rather than parsing all messages.
      const match = /^\s*\{\s*"sessionId"\s*:\s*("(?:[^"\\]|\\.)*")\s*[,}]/.exec(raw);
      const value = match && JSON.parse(match[1]);
      return typeof value === "string" ? value : undefined;
    } finally { await file.close(); }
  } catch { return; }
}

export async function findGeminiSessionFile(geminiDir: string, sessionId: string): Promise<string | undefined> {
  const tmp = join(geminiDir, "tmp");
  const info = await lstat(tmp).catch(() => undefined);
  if (!info?.isDirectory()) return;
  const root = await realpath(tmp).catch(() => undefined);
  if (!root) return;
  const paths = (await walkFiles(root, "").catch(() => []))
    .filter(path => basename(path).startsWith("session-") && (path.endsWith(".json") || path.endsWith(".jsonl")));
  const matches: string[] = [];
  for (const path of paths) {
    if (await readSessionId(path) === sessionId) matches.push(path);
  }
  if (matches.length === 1) return matches[0];
  if (matches.length === 2) {
    const legacy = matches.find(path => path.endsWith(".json"));
    const jsonl = matches.find(path => path.endsWith(".jsonl"));
    if (legacy && jsonl === legacy + "l") return jsonl;
  }
}

function parseSessionChat(raw: string, filePath: string, targetId: string): HarnessUsageRecord[] {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return [];
  }
  const root = usageObject(doc);
  const messages = Array.isArray(root?.messages) ? root.messages : [];
  const sessionId = usageText(root?.sessionId) ?? basename(filePath, ".json");
  const records: HarnessUsageRecord[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = usageObject(messages[i]);
    if (!msg) continue;
    const type = usageText(msg.type) ?? usageText(msg.role);
    if (type !== "gemini" && type !== "assistant" && type !== "model") continue;
    const tokens = usageObject(msg.tokens) ?? usageObject(msg.usage);
    if (!tokens) continue;
    const inputTokens = usageCount(tokens.input) ?? usageCount(tokens.promptTokens);
    const outputTokens = usageCount(tokens.output) ?? usageCount(tokens.candidatesTokens);
    const cacheReadTokens = usageCount(tokens.cached);
    const reasoningTokens = usageCount(tokens.thoughts);
    if (inputTokens === undefined && outputTokens === undefined && cacheReadTokens === undefined && reasoningTokens === undefined) {
      continue;
    }
    const ts = usageTime(msg.timestamp) ?? usageTime(root?.lastUpdated) ?? usageTime(root?.startTime);
    if (!ts) continue;
    const model = usageText(msg.model);
    const id = usageId(targetId, sessionId, usageText(msg.id) ?? String(i), ts);
    if (!id) continue;
    records.push({
      id,
      ts,
      ...(model ? { model } : {}),
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    });
  }
  return records;
}

export async function readUsage(targetId: string, geminiDir: string, options: HarnessReadUsageOptions = {}) {
  const allJson = await walkFiles(join(geminiDir, "tmp"), ".json");
  const paths = allJson.filter((filePath) => basename(filePath).startsWith("session-"));
  return scanLocalUsage(targetId, paths, options, async function* (file, filePath) {
    const raw = await file.readFile({ encoding: "utf8" });
    for (const record of parseSessionChat(raw, filePath, targetId)) {
      yield record;
    }
  });
}
