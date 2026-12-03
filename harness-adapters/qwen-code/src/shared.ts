import { homedir } from "node:os";
import { join } from "node:path";
import type { HarnessEnvironmentSpec } from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv } from "@vortex-of-ai/ai-tide-core";
import { commonCliExtraDirs } from "@vortex-of-ai/ai-tide-core/adapter";

export const QWEN_CODE_TARGET_ID = "qwen-code-cli" as const;

export function qwenExtraDirs(): string[] {
  return commonCliExtraDirs();
}

export function nativeQwenHome(): string {
  const fromEnv = process.env.QWEN_HOME?.trim();
  return fromEnv ? fromEnv : join(homedir(), ".qwen");
}

export function qwenEnv(environment?: HarnessEnvironmentSpec): Record<string, string> {
  const effectiveHome = environment?.homeDir ?? environment?.env?.HOME ?? homedir();
  const qwenHome = environment?.env?.QWEN_HOME ?? environment?.configDir ?? environment?.dataDir;
  const isIsolated = Boolean(environment?.configDir || environment?.dataDir || environment?.homeDir);
  const runtimeDir =
    environment?.env?.QWEN_RUNTIME_DIR ??
    (!isIsolated ? process.env.QWEN_RUNTIME_DIR?.trim() || undefined : undefined);
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: effectiveHome,
    ...(process.platform === "win32" ? { USERPROFILE: environment?.env?.USERPROFILE ?? effectiveHome } : {}),
    ...(qwenHome ? { QWEN_HOME: qwenHome } : {}),
    ...(runtimeDir ? { QWEN_RUNTIME_DIR: runtimeDir } : {}),
    ...(environment?.tempDir ? { TMPDIR: environment.tempDir } : {}),
  });
}
