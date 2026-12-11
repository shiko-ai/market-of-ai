import { basename, join } from "node:path";
import { readFile } from "node:fs/promises";
import type { HarnessReadUsageOptions, HarnessUsageRecord } from "@vortex-of-ai/ai-law-contracts";
import { walkFiles } from "@vortex-of-ai/ai-tide-core";
import { scanLocalUsage, usageCount, usageId, usageObject, usageText, usageTime } from "@vortex-of-ai/ai-tide-core/adapter";

export async function findGeminiSessionFile(geminiDir: string, sessionId: string): Promise<string | undefined> {
  const paths = (await walkFiles(join(geminiDir, "tmp"), ".json"))
    .filter(path => basename(path).startsWith("session-"));
  const matches: string[] = [];
  for (const path of paths) {
    try {
      const row = usageObject(JSON.parse(await readFile(path, "utf8")));
      if (row?.sessionId === sessionId) matches.push(path);
    } catch { /* A partial or unreadable session is not a match. */ }
  }
  return matches.length === 1 ? matches[0] : undefined;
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
