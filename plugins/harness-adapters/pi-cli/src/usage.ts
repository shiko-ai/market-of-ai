import { basename, join } from "node:path";
import type { HarnessReadUsageOptions } from "@vortex-of-ai/ai-law-contracts";
import { walkFiles } from "@vortex-of-ai/ai-tide-core";
import { scanLocalUsage, usageCount, usageId, usageJsonLines, usageObject, usageText, usageTime } from "@vortex-of-ai/ai-tide-core/adapter";

export async function readUsage(targetId: string, agentDir: string, options: HarnessReadUsageOptions = {}) {
  const paths = await walkFiles(join(agentDir, "sessions"), ".jsonl");
  return scanLocalUsage(targetId, paths, options, async function* (file, filePath, size) {
    const sessionId = basename(filePath, ".jsonl");
    let lineNo = 0;
    for await (const row of usageJsonLines(file, size)) {
      lineNo++;
      const message = usageObject(row.message) ?? row;
      if (usageText(message.role) !== "assistant") continue;
      const usage = usageObject(message.usage) ?? usageObject(row.usage);
      if (!usage) continue;
      const inputTokens = usageCount(usage.input) ?? usageCount(usage.inputTokens);
      const outputTokens = usageCount(usage.output) ?? usageCount(usage.outputTokens);
      const cacheReadTokens = usageCount(usage.cacheRead);
      const cacheWriteTokens = usageCount(usage.cacheWrite);
      if (inputTokens === undefined && outputTokens === undefined && cacheReadTokens === undefined && cacheWriteTokens === undefined) {
        continue;
      }
      const ts = usageTime(message.timestamp) ?? usageTime(row.timestamp);
      if (!ts) continue;
      const model = usageText(message.model) ?? usageText(row.model);
      const id = usageId(targetId, sessionId, usageText(row.id) ?? String(lineNo), ts);
      if (!id) continue;
      yield {
        id,
        ts,
        ...(model ? { model } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      };
    }
  });
}
