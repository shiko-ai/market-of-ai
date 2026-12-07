import { basename, join, resolve } from "node:path";
import type { HarnessReadUsageOptions } from "@vortex-of-ai/ai-law-contracts";
import { walkFiles } from "@vortex-of-ai/ai-tide-core";
import { scanLocalUsage, usageCount, usageId, usageObject, usageText, usageTime } from "@vortex-of-ai/ai-tide-core/adapter";
import { decompressDshLines } from "./turn-log.js";

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  try {
    return usageObject(JSON.parse(line));
  } catch {
    return undefined;
  }
}

export async function readUsage(targetId: string, configDir: string, options: HarnessReadUsageOptions = {}) {
  const profile = resolve(configDir);
  const paths = (await walkFiles(join(profile, "sessions"), "session.v4.jsonl.zstd"))
    .filter(path => basename(path) === "session.v4.jsonl.zstd");
  return scanLocalUsage(targetId, paths, options, async function* (file, _path, size) {
    if (size <= 0 || size > 32 * 1024 * 1024) return;
    let lines: string[];
    try {
      lines = decompressDshLines(await file.readFile());
    } catch {
      return;
    }
    if (!lines.length) return;
    const header = parseJsonLine(lines[0]);
    const sessionId = header?.type === "session" && header.version === 4 ? usageText(header.id) : undefined;
    if (!sessionId) return;
    const workspacePath = usageText(header?.cwd);
    for (let i = 1; i < lines.length; i++) {
      const row = parseJsonLine(lines[i]);
      if (row?.type !== "assistant/message") continue;
      const data = usageObject(row.data);
      const usage = usageObject(data?.usage);
      const message = usageObject(data?.message);
      const source = usageObject(message?.source);
      const itemKey = usageText(message?.id) ?? (typeof row.seq === "number" ? String(row.seq) : undefined);
      const id = usageId(profile, sessionId, itemKey);
      const ts = usageTime(row.time);
      const freshInputTokens = usageCount(usage?.inputTokens);
      const outputTokens = usageCount(usage?.outputTokens);
      if (!id || !ts || (freshInputTokens === undefined && outputTokens === undefined)) continue;
      yield {
        id,
        ts,
        ...(workspacePath && { workspacePath }),
        model: usageText(source?.model),
        freshInputTokens,
        outputTokens,
        cacheReadTokens: usageCount(usage?.cacheReadTokens),
        cacheWriteTokens: usageCount(usage?.cacheWriteTokens),
      };
    }
  });
}
