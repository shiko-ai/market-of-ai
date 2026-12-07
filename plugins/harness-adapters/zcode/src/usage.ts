import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { HarnessReadUsageOptions } from "@vortex-of-ai/ai-law-contracts";
import { walkFiles } from "@vortex-of-ai/ai-tide-core";
import { scanLocalUsage, usageCount, usageId, usageJsonLines, usageObject, usageText, usageTime } from "@vortex-of-ai/ai-tide-core/adapter";
import { ZCODE_TARGET_ID } from "./shared.js";

export async function readZcodeUsage(options: HarnessReadUsageOptions = {}) {
  const storageDir = resolve(process.env.SHIKO_NATIVE_ZCODE_DIR || process.env.ZCODE_STORAGE_DIR || join(homedir(), ".zcode"));
  const paths = (await walkFiles(join(storageDir, "cli", "rollout"), ".jsonl"))
    .filter((filePath) => basename(filePath).startsWith("model-io-"));
  return scanLocalUsage(ZCODE_TARGET_ID, paths, options, async function* (file, filePath, size) {
    for await (const row of usageJsonLines(file, size)) {
      if (row.type !== "model_io") continue;
      const response = usageObject(row.response);
      const usage = usageObject(response?.usage);
      const model = usageObject(row.model);
      const id = usageId(storageDir, filePath, row.requestId, String(row.attempt ?? 1));
      const ts = usageTime(row.completedAt ?? row.startedAt);
      const inputTokens = usageCount(usage?.inputTokens);
      const outputTokens = usageCount(usage?.outputTokens);
      if (!id || !ts || (inputTokens === undefined && outputTokens === undefined)) continue;
      const modelId = usageText(model?.modelId);
      const providerId = usageText(model?.providerId);
      yield {
        id,
        ts,
        model: modelId,
        upstreamModel: providerId && modelId ? `${providerId}/${modelId}` : undefined,
        workspacePath: usageText(row.workspacePath ?? row.cwd),
        inputTokens,
        outputTokens,
        cacheReadTokens: usageCount(usage?.cacheReadTokens),
        cacheWriteTokens: usageCount(usage?.cacheWriteTokens),
        reasoningTokens: usageCount(usage?.reasoningTokens),
      };
    }
  });
}
