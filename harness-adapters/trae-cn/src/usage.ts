import { basename, join, resolve } from "node:path";
import type { HarnessReadUsageOptions } from "@vortex-of-ai/ai-law-contracts";
import { walkFiles } from "@vortex-of-ai/ai-tide-core";
import { scanLocalUsage, usageCount, usageId, usageJsonLines, usageObject, usageText, usageTime } from "@vortex-of-ai/ai-tide-core/adapter";

export async function readUsage(targetId: string, configDir: string, options: HarnessReadUsageOptions = {}) {
  const profile = resolve(configDir);
  const paths = (await walkFiles(join(profile, "sessions"), ".jsonl")).filter(path => basename(path).startsWith("rollout-"));
  return scanLocalUsage(targetId, paths, options, async function* (file, _path, size) {
    for await (const row of usageJsonLines(file, size)) {
      if (row.type !== "token_usage_record") continue;
      const payload = usageObject(row.payload), usage = usageObject(payload?.usage);
      const id = usageId(profile, payload?.thread_id, payload?.response_id), ts = usageTime(row.timestamp);
      const inputTokens = usageCount(usage?.input_tokens), outputTokens = usageCount(usage?.output_tokens);
      if (!id || !ts || (inputTokens === undefined && outputTokens === undefined)) continue;
      yield { id, ts, model: usageText(payload?.model_identity), inputTokens, outputTokens,
        cacheReadTokens: usageCount(usage?.cached_input_tokens), cacheWriteTokens: usageCount(usage?.cache_creation_input_tokens),
        reasoningTokens: usageCount(usage?.reasoning_output_tokens) };
    }
  });
}
