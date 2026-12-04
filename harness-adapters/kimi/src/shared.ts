import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { HarnessEnvironmentSpec } from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv } from "@vortex-of-ai/ai-tide-core";

export const KIMI_TARGET_ID = "kimi-cli" as const;

export const MACOS_KIMI_DAIMON_PATHS = [
  "/Applications/Kimi.app/Contents/Resources/resources/daimon-bundle/bin/kimi-daimon",
];

const KIMI_APP_DAIMON_REL = join("Contents", "Resources", "resources", "daimon-bundle", "bin", "kimi-daimon");

export function resolveKimiEntryPath(entryPath: string): string {
  const target = resolve(entryPath);
  if (target.toLowerCase().endsWith(".app")) {
    const bundled = join(target, KIMI_APP_DAIMON_REL);
    if (existsSync(bundled)) return bundled;
  }
  return target;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function kimiExtraDirs(): string[] {
  if (process.platform === "win32") return [];
  const home = homedir();
  return [
    join(home, ".local", "bin"),
    join(home, ".kimi-code", "bin"),
    join(home, ".bun", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
}

export function isKimiDaimonEntry(entryPath: string): boolean {
  const name = basename(entryPath).toLowerCase();
  return name === "kimi-daimon" || name === "daimon";
}

export function resolveDaimonNodeBin(entryPath: string): string | undefined {
  const bundled = resolve(dirname(entryPath), "..", "..", "runtime", "node");
  if (existsSync(bundled)) return bundled;
  const fallback = "/Applications/Kimi.app/Contents/Resources/resources/runtime/node";
  return existsSync(fallback) ? fallback : undefined;
}

export function nativeKimiDir(): string {
  const home = homedir();
  const kimiCode = join(home, ".kimi-code");
  if (existsSync(kimiCode)) return kimiCode;
  return join(home, ".kimi");
}

export function kimiEnv(entryPath: string, environment?: HarnessEnvironmentSpec): Record<string, string> {
  const target = resolveKimiEntryPath(entryPath);
  const nodeBin = isKimiDaimonEntry(target) ? resolveDaimonNodeBin(target) : undefined;
  const shareDir = environment?.dataDir ?? environment?.configDir;
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: environment?.homeDir ?? environment?.env?.HOME ?? homedir(),
    ...(shareDir ? { KIMI_SHARE_DIR: shareDir } : {}),
    ...(nodeBin ? { DAIMON_BUNDLE_NODE_BIN: nodeBin } : {}),
    ...(environment?.tempDir ? { TMPDIR: environment.tempDir } : {}),
  });
}
