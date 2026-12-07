import { basename, dirname, join, resolve } from "node:path";
import type { HarnessReadUsageOptions } from "@vortex-of-ai/ai-law-contracts";
import { walkFiles } from "@vortex-of-ai/ai-tide-core";
import { scanLocalUsage, usageCount, usageId, usageObject, usageText, usageTime } from "@vortex-of-ai/ai-tide-core/adapter";

export async function readUsage(targetId: string, configDir: string, options: HarnessReadUsageOptions = {}) {
  const profile = resolve(configDir);
  const paths = (await walkFiles(join(profile, "agent-host", "sessions"), "usage.json"))
    .filter(path => basename(path) === "usage.json");
  return scanLocalUsage(targetId, paths, options, async function* (file, path, size) {
    if (size > 16 * 1024 * 1024) throw new Error("Usage file exceeds read limit.");
    const raw = usageObject(JSON.parse(await file.readFile("utf8")));
    if (!raw || raw.sessionId !== basename(dirname(path)) || !Array.isArray(raw.turns)) return;
    for (const turn of raw.turns) {
      const row = usageObject(turn);
      if (!row) continue;
      const id = usageId(profile, raw.sessionId, row.turnId), ts = usageTime(row.endedAt);
      const inputTokens = usageCount(row.inputTokens), outputTokens = usageCount(row.outputTokens);
      if (!id || !ts || (inputTokens === undefined && outputTokens === undefined)) continue;
      const primaryModel = usageText(row.primaryModelId);
      const model = primaryModel && primaryModel !== "shiko_gateway" ? primaryModel : undefined;
      yield { id, ts, ...(model && { model }), inputTokens, outputTokens, cacheReadTokens: usageCount(row.cachedReadTokens),
        cacheWriteTokens: usageCount(row.cacheCreationTokens), reasoningTokens: usageCount(row.reasoningTokens) };
    }
  });
}
