import { basename, join, resolve } from "node:path";
import type { HarnessReadUsageOptions } from "@vortex-of-ai/ai-law-contracts";
import { walkFiles } from "@vortex-of-ai/ai-tide-core";
import { scanLocalUsage, usageCount, usageId, usageJsonLines, usageText, usageTime } from "@vortex-of-ai/ai-tide-core/adapter";

export async function readUsage(targetId: string, configDir: string, options: HarnessReadUsageOptions = {}) {
  const profile = resolve(configDir);
  const paths = (await walkFiles(join(profile, "usage"), ".jsonl"))
    .filter(path => /^token-usage-\d{4}-\d{2}\.jsonl$/.test(basename(path)));
  return scanLocalUsage(targetId, paths, options, async function* (file, _path, size) {
    for await (const row of usageJsonLines(file, size)) {
      const id = usageId(profile, row.id), ts = usageTime(row.timestamp);
      const inputTokens = usageCount(row.inputTokens), outputTokens = usageCount(row.outputTokens);
      if (!id || !ts || (inputTokens === undefined && outputTokens === undefined)) continue;
      yield { id, ts, model: usageText(row.model), inputTokens, outputTokens, cacheReadTokens: usageCount(row.cachedTokens),
        reasoningTokens: usageCount(row.thoughtsTokens), source: usageText(row.source), executionId: usageText(row.executionId) };
    }
  });
}
