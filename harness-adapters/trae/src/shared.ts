import { homedir } from "node:os";
import { join } from "node:path";
import type { HarnessEnvironmentSpec } from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv } from "@vortex-of-ai/ai-tide-core";
import { commonCliExtraDirs } from "@vortex-of-ai/ai-tide-core/adapter";

export const TRAE_TARGET_ID = "trae-cli" as const;
export const TRAE_MODEL_KEY_ENV = "VORTEX_TRAE_MODEL_KEY" as const;

export function traeExtraDirs(): string[] {
  return commonCliExtraDirs();
}

export function nativeTraeHome(): string {
  const fromEnv = process.env.TRAE_HOME?.trim();
  return fromEnv ? fromEnv : join(homedir(), ".trae");
}

export function nativeTraeCliHome(): string {
  const fromEnv = process.env.TRAECLI_HOME?.trim();
  return fromEnv ? fromEnv : join(nativeTraeHome(), "cli");
}

export function traeEnv(environment?: HarnessEnvironmentSpec): Record<string, string> {
  const traeHome = environment?.env?.TRAE_HOME ?? environment?.configDir ?? environment?.dataDir;
  const isIsolated = Boolean(environment?.configDir || environment?.dataDir);
  // TRAE_HOME and TRAECLI_HOME have distinct semantics in official traecli:
  // TRAE_HOME defaults to ~/.trae while TRAECLI_HOME defaults to $TRAE_HOME/cli.
  const traeCliHome =
    environment?.env?.TRAECLI_HOME ??
    (isIsolated && traeHome ? join(traeHome, "cli") : (!isIsolated ? process.env.TRAECLI_HOME?.trim() || undefined : undefined));
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: environment?.homeDir ?? environment?.env?.HOME ?? homedir(),
    ...(traeHome ? { TRAE_HOME: traeHome } : {}),
    ...(traeCliHome ? { TRAECLI_HOME: traeCliHome } : {}),
    ...(environment?.tempDir ? { TMPDIR: environment.tempDir } : {}),
  });
}
