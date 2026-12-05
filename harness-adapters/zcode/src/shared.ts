import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { HarnessEnvironmentSpec } from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv } from "@vortex-of-ai/ai-tide-core";

export const ZCODE_TARGET_ID = "zcode-cli" as const;

export const MACOS_ZCODE_BUNDLE_PATHS = [
  "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
];

export const ZCODE_APP_ENTRY_REL = "Contents/Resources/glm/zcode.cjs";

export function resolveZcodeEntryPath(entryPath: string): string {
  const target = resolve(entryPath);
  if (target.toLowerCase().endsWith(".app")) {
    const bundled = join(target, ZCODE_APP_ENTRY_REL);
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

export function zcodeExtraDirs(): string[] {
  if (process.platform === "win32") return [];
  const home = homedir();
  return [
    join(home, ".local", "bin"),
    join(home, ".bun", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
}

export function isZcodeScript(entryPath: string): boolean {
  return entryPath.endsWith(".cjs") || entryPath.endsWith(".js") || entryPath.endsWith(".mjs");
}

export function resolveZcodeBuiltinProviderConfig(entryPath: string): string | undefined {
  const candidates = [
    resolve(dirname(entryPath), "..", "config", "provider", "zcode-builtin.json"),
    "/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json",
  ];
  return candidates.find((p) => existsSync(p));
}

export function zcodeCommandAndArgs(entryPath: string, extraArgs: string[]): { command: string; args: string[] } {
  const target = resolveZcodeEntryPath(entryPath);
  if (isZcodeScript(target)) {
    return { command: process.execPath, args: [target, ...extraArgs] };
  }
  return { command: target, args: extraArgs };
}

export function zcodeEnv(entryPath: string, environment?: HarnessEnvironmentSpec): Record<string, string> {
  const target = resolveZcodeEntryPath(entryPath);
  const dataBaseDir = environment?.env?.ZCODE_DATA_BASE_DIR ?? environment?.dataDir ?? environment?.configDir
    ?? environment?.homeDir ?? environment?.env?.HOME ?? homedir();
  const home = environment?.homeDir ?? environment?.env?.HOME ?? dataBaseDir;
  const storageDir = environment?.env?.ZCODE_STORAGE_DIR ?? join(dataBaseDir, ".zcode");
  const builtinConfig = resolveZcodeBuiltinProviderConfig(target);
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: home,
    ...(process.platform === "win32" && { USERPROFILE: home }),
    ZCODE_DATA_BASE_DIR: dataBaseDir,
    ZCODE_STORAGE_DIR: storageDir,
    ...(builtinConfig ? { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtinConfig } : {}),
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: join(storageDir, "v2", "provider_config.json"),
    ...(isZcodeScript(target) && process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    // ZCode creates Unix domain sockets (znr-<uuid>.sock) in TMPDIR; keep TMPDIR short on macOS (<104-byte sun_path limit).
    ...(process.platform !== "win32" ? { TMPDIR: "/tmp" } : environment?.tempDir ? { TMPDIR: environment.tempDir } : {}),
  });
}
