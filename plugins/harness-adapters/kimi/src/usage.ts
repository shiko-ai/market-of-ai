import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { HarnessReadUsageOptions } from "@vortex-of-ai/ai-law-contracts";
import { walkFiles } from "@vortex-of-ai/ai-tide-core";
import { scanLocalUsage, usageCount, usageId, usageJsonLines, usageObject, usageText, usageTime } from "@vortex-of-ai/ai-tide-core/adapter";
import { KIMI_TARGET_ID, nativeKimiDir } from "./shared.js";

async function readSessionWorkDir(wirePath: string): Promise<string | undefined> {
  // Layout: <root>/sessions/<wd>/<session>/agents/<agent>/wire.jsonl -> state.json is 2 levels up
  const statePath = join(dirname(dirname(dirname(wirePath))), "state.json");
  try {
    const raw = usageObject(JSON.parse(await readFile(statePath, "utf8")));
    return usageText(raw?.workDir);
  } catch {
    return undefined;
  }
}

export async function readKimiUsage(options: HarnessReadUsageOptions = {}) {
  const root = resolve(process.env.SHIKO_NATIVE_KIMI_DIR || nativeKimiDir());
  const paths = (await walkFiles(join(root, "sessions"), ".jsonl"))
    .filter((filePath) => basename(filePath) === "wire.jsonl");
  return scanLocalUsage(KIMI_TARGET_ID, paths, options, async function* (file, filePath, size) {
    const workspacePath = await readSessionWorkDir(filePath);
    let lineIndex = 0;
    for await (const row of usageJsonLines(file, size)) {
      lineIndex += 1;
      if (row.type !== "usage.record") continue;
      const usage = usageObject(row.usage);
      const ts = usageTime(row.time);
      const freshInputTokens = usageCount(usage?.inputOther);
      const outputTokens = usageCount(usage?.output);
      const id = usageId(root, filePath, usageText(row.agentId) ?? "main", String(row.time ?? ""), String(lineIndex));
      if (!id || !ts || (freshInputTokens === undefined && outputTokens === undefined)) continue;
      const rawModel = usageText(row.model);
      const slash = rawModel?.indexOf("/") ?? -1;
      const model = rawModel && slash > 0 ? rawModel.slice(slash + 1) : rawModel;
      yield {
        id,
        ts,
        model,
        upstreamModel: rawModel && slash > 0 ? rawModel : undefined,
        ...(workspacePath && { workspacePath }),
        freshInputTokens,
        outputTokens,
        cacheReadTokens: usageCount(usage?.inputCacheRead),
        cacheWriteTokens: usageCount(usage?.inputCacheCreation),
      };
    }
  });
}
