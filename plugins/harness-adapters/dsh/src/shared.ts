import { homedir } from "node:os";
import { join } from "node:path";
import type { HarnessEnvironmentSpec, IdentityPermissionMode } from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv } from "@vortex-of-ai/ai-tide-core";

export const DSH_TARGET_ID = "dsh-cli" as const;
export const MODEL_KEY_ENV = "VORTEX_DSH_MODEL_KEY";

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function dshExtraDirs(): string[] {
  if (process.platform === "win32") return [];
  const home = homedir();
  return [
    join(home, ".local", "bin"),
    join(home, ".bun", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
}

export function nativeDshHome(): string {
  const fromEnv = process.env.DSH_HOME?.trim();
  return fromEnv ? fromEnv : join(homedir(), ".dsh");
}

export function dshEnv(
  environment?: HarnessEnvironmentSpec,
  requestedMode?: IdentityPermissionMode,
  restricted = false,
): Record<string, string> {
  const dshHome = environment?.env?.DSH_HOME ?? environment?.dataDir ?? environment?.configDir;
  const permissionMode = restricted
    ? undefined
    : requestedMode === "full-access"
      ? "danger-full-access"
      : environment?.env?.DSH_PERMISSION_MODE ?? process.env.DSH_PERMISSION_MODE?.trim();
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: environment?.homeDir ?? environment?.env?.HOME ?? homedir(),
    ...(dshHome ? { DSH_HOME: dshHome } : {}),
    ...(permissionMode ? { DSH_PERMISSION_MODE: permissionMode } : {}),
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}
