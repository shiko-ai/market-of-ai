import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { HarnessEnvironmentSpec } from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv } from "@vortex-of-ai/ai-tide-core";

export const KIMI_TARGET_ID = "kimi-cli" as const;

export const MACOS_KIMI_DAIMON_PATHS = [
  "/Applications/Kimi.app/Contents/Resources/resources/daimon-bundle/bin/kimi-daimon",
];

export const KIMI_APP_DAIMON_REL = "Contents/Resources/resources/daimon-bundle/bin/kimi-daimon";

export function resolveKimiEntryPath(entryPath: string): string {
  const target = resolve(entryPath);
  if (target.toLowerCase().endsWith(".app")) {
    const bundled = join(target, KIMI_APP_DAIMON_REL);
    try {
      if (statSync(bundled).isFile()) {
        accessSync(bundled, constants.X_OK);
        return bundled;
      }
    } catch { /* The bundle has no usable CLI entry. */ }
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

export function daimonConfigPath(root: string): string {
  return join(root, "daimon", "config.json");
}

export function nativeKimiDir(entryPath?: string, home = homedir()): string {
  if (entryPath && isKimiDaimonEntry(resolveKimiEntryPath(entryPath))) {
    const desktop = join(home, "Library", "Application Support", "kimi-desktop", "daimon-share");
    return process.platform === "darwin" && existsSync(daimonConfigPath(desktop)) ? desktop : join(home, ".kimi");
  }
  const kimiCode = join(home, ".kimi-code");
  if (existsSync(kimiCode)) return kimiCode;
  return join(home, ".kimi");
}

export function kimiIdentityProfile(environment?: HarnessEnvironmentSpec): string | undefined {
  const profile = environment?.dataDir ?? environment?.configDir ??
    environment?.env?.KIMI_CODE_HOME ?? environment?.env?.KIMI_SHARE_DIR;
  if (profile) return resolve(profile);
  const home = environment?.homeDir ?? environment?.env?.HOME;
  if (home && resolve(home) !== homedir()) return resolve(home, ".kimi-code");
}

export function kimiGatewayProfile(profile: string): string {
  return join(profile, "shiko-gateway");
}

export function kimiEnv(entryPath: string, environment?: HarnessEnvironmentSpec): Record<string, string> {
  const target = resolveKimiEntryPath(entryPath);
  const daimon = isKimiDaimonEntry(target);
  const nodeBin = daimon ? resolveDaimonNodeBin(target) : undefined;
  const shareDir = daimon ? environment?.dataDir ?? environment?.configDir : kimiIdentityProfile(environment);
  const daimonDir = daimon ? shareDir ?? environment?.env?.KIMI_SHARE_DIR ?? nativeKimiDir(target) : undefined;
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: environment?.homeDir ?? environment?.env?.HOME ?? homedir(),
    ...(shareDir ? { KIMI_SHARE_DIR: shareDir, ...(!daimon && { KIMI_CODE_HOME: shareDir }) } : {}),
    ...(daimonDir ? { KIMI_SHARE_DIR: daimonDir,
      DAIMON_CONFIG_PATH: environment?.env?.DAIMON_CONFIG_PATH ?? daimonConfigPath(daimonDir) } : {}),
    ...(nodeBin ? { DAIMON_BUNDLE_NODE_BIN: nodeBin } : {}),
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}
