import { basename, dirname, join, resolve } from "node:path";
import type { HarnessReadUsageOptions } from "@vortex-of-ai/ai-law-contracts";
import { walkFiles } from "@vortex-of-ai/ai-tide-core";
import { scanLocalUsage, usageCount, usageId, usageJsonLines, usageObject, usageText, usageTime } from "@vortex-of-ai/ai-tide-core/adapter";

export async function findCodebuddySessionFile(configDir: string, sessionId: string): Promise<string | undefined> {
  const root = join(resolve(configDir), "projects");
  const paths = (await walkFiles(root, ".jsonl"))
    .filter(path => dirname(dirname(path)) === root && basename(path, ".jsonl") === sessionId);
  return paths.length === 1 ? paths[0] : undefined;
}

export async function readUsage(targetId: string, configDir: string, options: HarnessReadUsageOptions = {}) {
  const profile = resolve(configDir);
  const paths = (await walkFiles(join(profile, "projects"), ".jsonl"))
    .filter(path => dirname(dirname(path)) === join(profile, "projects"));
  return scanLocalUsage(targetId, paths, options, async function* (file, path, size) {
    for await (const row of usageJsonLines(file, size)) {
      if (row.type !== "message" || row.role !== "assistant" || row.sessionId !== basename(path, ".jsonl")) continue;
      const message = usageObject(row.message), usage = usageObject(message?.usage);
      const id = usageId(profile, row.sessionId, row.id), ts = usageTime(row.timestamp);
      const freshInputTokens = usageCount(usage?.input_tokens), outputTokens = usageCount(usage?.output_tokens);
      if (!id || !ts || (freshInputTokens === undefined && outputTokens === undefined)) continue;
      yield { id, ts, model: usageText(message?.model), freshInputTokens, outputTokens, cacheReadTokens: usageCount(usage?.cache_read_input_tokens),
        cacheWriteTokens: usageCount(usage?.cache_creation_input_tokens) };
    }
  });
}
