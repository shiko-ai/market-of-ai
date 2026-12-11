import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { HarnessReadUsageOptions } from "@vortex-of-ai/ai-law-contracts";
import { walkFiles } from "@vortex-of-ai/ai-tide-core";
import { scanLocalUsage, usageCount, usageId, usageJsonLines, usageObject, usageText, usageTime } from "@vortex-of-ai/ai-tide-core/adapter";

export async function findMiniMaxSessionFile(configDir: string, sessionId: string): Promise<string | undefined> {
  const paths = (await walkFiles(join(resolve(configDir), "v2", "sessions"), "messages.jsonl"))
    .filter(path => basename(path) === "messages.jsonl");
  const matches: string[] = [];
  for (const path of paths) {
    try {
      const manifest = await open(join(dirname(path), "manifest.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await manifest.stat();
        if (info.isFile() && info.size <= 1024 * 1024 &&
            usageObject(JSON.parse(await manifest.readFile("utf8")))?.sessionId === sessionId) matches.push(path);
      } finally { await manifest.close(); }
    } catch { /* Ignore incomplete or unreadable sessions. */ }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

export async function readUsage(targetId: string, configDir: string, options: HarnessReadUsageOptions = {}) {
  const profile = resolve(configDir);
  const paths = (await walkFiles(join(profile, "v2", "sessions"), "messages.jsonl"))
    .filter(path => basename(path) === "messages.jsonl");
  return scanLocalUsage(targetId, paths, options, async function* (file, path, size) {
    const manifest = await open(join(dirname(path), "manifest.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let sessionId: string | undefined;
    try {
      const info = await manifest.stat();
      if (!info.isFile() || info.size > 1024 * 1024) return;
      sessionId = usageText(usageObject(JSON.parse(await manifest.readFile("utf8")))?.sessionId);
    } finally {
      await manifest.close();
    }
    if (!sessionId) return;
    for await (const row of usageJsonLines(file, size)) {
      const message = usageObject(row.message);
      if (message?.role !== "assistant") continue;
      const usage = usageObject(message.usage);
      const id = usageId(profile, sessionId, row.message_id), ts = usageTime(message.timestamp);
      const freshInputTokens = usageCount(usage?.input), outputTokens = usageCount(usage?.output);
      if (!id || !ts || (freshInputTokens === undefined && outputTokens === undefined)) continue;
      yield { id, ts, model: usageText(message.model), freshInputTokens, outputTokens, cacheReadTokens: usageCount(usage?.cacheRead),
        cacheWriteTokens: usageCount(usage?.cacheWrite) };
    }
  });
}
