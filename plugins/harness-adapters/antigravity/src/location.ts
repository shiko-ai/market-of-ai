import { realpathSync } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  invalidArgument,
  notSupported,
  type HarnessInstallation,
  type HarnessLocation,
  type HarnessLocationOptions,
  type HarnessLoginShareOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { isExecutableFile, isPathWithin, readJsonFile, runProcess } from "@vortex-of-ai/ai-tide-core";

export const ANTIGRAVITY_TARGET_ID = "antigravity-desktop" as const;
export const ANTIGRAVITY_BUNDLE_ID = "com.google.antigravity" as const;

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function isolatedShikoHome(shikoHome = process.env.SHIKO_HOME): string | undefined {
  const path = shikoHome?.trim();
  if (!path) return undefined;
  const canonical = canonicalPath(path);
  return canonical === canonicalPath(join(homedir(), ".shiko")) ? undefined : canonical;
}

function defaultAntigravityDir(name: string, override: string | undefined, shikoHome?: string): string {
  const explicit = override?.trim();
  if (explicit) return explicit;
  const isolated = isolatedShikoHome(shikoHome);
  return isolated ? join(isolated, "antigravity-isolated", name) : join(homedir(), ".gemini", name);
}

export function defaultAntigravityConfigDir(shikoHome?: string): string {
  return defaultAntigravityDir("config", process.env.ANTIGRAVITY_CONFIG_DIR, shikoHome);
}

export function defaultAntigravityDataDir(shikoHome?: string): string {
  return defaultAntigravityDir("antigravity", process.env.ANTIGRAVITY_APP_DATA_DIR, shikoHome);
}

export function isolatedAntigravityDataDir(shikoHome?: string): string | undefined {
  return isolatedShikoHome(shikoHome) ? defaultAntigravityDataDir(shikoHome) : undefined;
}

export async function discoverAntigravityAppPaths(): Promise<string[]> {
  if (process.platform !== "darwin") return [];
  const candidates = [
    "/Applications/Antigravity.app",
    join(homedir(), "Applications", "Antigravity.app"),
  ];
  const seen = new Set<string>();
  const found: string[] = [];
  for (const appPath of candidates) {
    const info = await stat(appPath).catch(() => undefined);
    if (!info?.isDirectory()) continue;
    const canonical = await realpath(appPath).catch(() => resolve(appPath));
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    found.push(appPath);
  }
  return found;
}

async function readPlistValue(plistPath: string, key: string): Promise<string | null> {
  if (process.platform === "darwin") {
    const res = await runProcess("/usr/bin/plutil", ["-extract", key, "raw", plistPath], { timeoutMs: 3_000 });
    if (res.code === 0 && res.stdout.trim()) return res.stdout.trim();
  }
  const xml = await readFile(plistPath, "utf8").catch(() => "");
  const match = new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`).exec(xml);
  return match?.[1]?.trim() ?? null;
}

export async function probeAntigravityApp(entryPath: string, shikoHome?: string): Promise<HarnessInstallation> {
  const target = resolve(entryPath);
  const plistPath = join(target, "Contents", "Info.plist");
  const bundleId = await readPlistValue(plistPath, "CFBundleIdentifier");
  if (bundleId !== ANTIGRAVITY_BUNDLE_ID) {
    return {
      targetId: ANTIGRAVITY_TARGET_ID,
      displayName: "Antigravity Desktop",
      kind: "desktop",
      entryPath: target,
      version: null,
      available: false,
      reason: "APP_NOT_RECOGNIZED",
    };
  }

  const langServer = join(target, "Contents", "Resources", "bin", "language_server");
  if (!(await isExecutableFile(langServer))) {
    return {
      targetId: ANTIGRAVITY_TARGET_ID,
      displayName: "Antigravity Desktop",
      kind: "desktop",
      entryPath: target,
      version: null,
      available: false,
      reason: "LANGUAGE_SERVER_MISSING",
    };
  }

  const version = await readPlistValue(plistPath, "CFBundleShortVersionString");
  return {
    targetId: ANTIGRAVITY_TARGET_ID,
    displayName: "Antigravity Desktop",
    kind: "desktop",
    entryPath: target,
    version,
    available: Boolean(version),
    configDir: defaultAntigravityConfigDir(shikoHome),
    ...(!version ? { reason: "VERSION_NOT_RECOGNIZED" } : {}),
  };
}

export async function antigravityLocation({
  installation,
  harnessDir,
  identityProfileDir,
}: HarnessLocationOptions, shikoHome?: string): Promise<HarnessLocation> {
  if (!installation || installation.targetId !== ANTIGRAVITY_TARGET_ID) {
    throw invalidArgument("Expected an Antigravity Desktop installation.");
  }
  if (identityProfileDir !== undefined)
    throw notSupported("Antigravity does not support isolated login.", { code: "IDENTITY_LOGIN_UNSUPPORTED" });
  if (harnessDir !== undefined && (typeof harnessDir !== "string" || !isAbsolute(harnessDir))) {
    throw invalidArgument("harnessDir must be absolute.");
  }
  const home = homedir();
  const nativeDir = defaultAntigravityDataDir(shikoHome);
  return {
    nativeDir,
    environment: {
      configDir: defaultAntigravityConfigDir(shikoHome),
      dataDir: harnessDir ?? nativeDir,
      env: { HOME: home },
    },
  };
}

/** Antigravity Desktop manages its own logged-in account inside the app. */
export async function shareAntigravityLogin({
  nativeDir,
  harnessDir,
}: HarnessLoginShareOptions): Promise<void> {
  if (typeof nativeDir !== "string" || typeof harnessDir !== "string") {
    throw invalidArgument("Expected login directories.");
  }
}

/** Match a working directory to an existing Antigravity Desktop projectId when available. */
export async function findAntigravityProjectId(
  cwd: string,
  configDir = defaultAntigravityConfigDir(),
): Promise<string | undefined> {
  const targetCwd = await realpath(cwd).catch(() => resolve(cwd));
  const projectsDir = join(configDir, "projects");
  const files = await readdir(projectsDir).catch(() => []);

  let best: { id: string; length: number } | undefined;
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const doc = await readJsonFile<{
      id?: string;
      sidecar?: unknown;
      projectResources?: { resources?: Array<{ folderUri?: string }> };
    }>(join(projectsDir, file));
    if (!doc?.id || doc.sidecar || !Array.isArray(doc.projectResources?.resources)) continue;
    for (const res of doc.projectResources.resources) {
      if (typeof res.folderUri !== "string" || !res.folderUri.startsWith("file://")) continue;
      let folderPath: string;
      try {
        folderPath = fileURLToPath(res.folderUri);
      } catch {
        continue;
      }
      const canonical = await realpath(folderPath).catch(() => resolve(folderPath));
      if (isPathWithin(canonical, targetCwd) && (!best || canonical.length > best.length)) {
        best = { id: doc.id, length: canonical.length };
      }
    }
  }
  return best?.id;
}
