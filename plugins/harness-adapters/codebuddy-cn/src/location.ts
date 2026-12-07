import { readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  failedPrecondition,
  invalidArgument,
  type HarnessInstallation,
  type HarnessLocation,
  type HarnessLocationOptions,
  type HarnessLoginShareOptions,
  type HarnessLoginStatus,
  type HarnessLoginStatusOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { writeJsonAtomic } from "@vortex-of-ai/ai-tide-core";
import { linkLoginFile } from "@vortex-of-ai/ai-tide-core/adapter";
import {
  CODEBUDDY_TARGET_ID,
  codebuddyEnv,
  DEFAULT_CODEBUDDY_AUTH_ID,
  nativeCodebuddyAuthDir,
  nativeCodebuddyConfigDir,
} from "./shared.js";

const ISOLATED_AUTH_FILENAME = "auth.info";

async function nonEmptyFile(path: string): Promise<boolean> {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  return Boolean(info?.isFile() && info.size > 0);
}

function hasPopulatedJsonValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number" || typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.some((item) => hasPopulatedJsonValue(item));
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) => hasPopulatedJsonValue(entry));
  }
  return false;
}

async function hasCodebuddyCredentials(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size === 0) return false;
    const raw = (await readFile(path, "utf8")).trim();
    if (!raw) return false;
    if (raw.startsWith("{") || raw.startsWith("[")) {
      try {
        return hasPopulatedJsonValue(JSON.parse(raw));
      } catch {
        // Non-JSON opaque auth payload.
        return true;
      }
    }
    return true;
  } catch {
    return false;
  }
}

interface CodebuddyCustomization {
  endpoint?: unknown;
  branding?: { binaryName?: unknown };
}

function resolveCustomAuthId(baseAuthId: string, customConfig: CodebuddyCustomization | null): string {
  const binaryName =
    typeof customConfig?.branding?.binaryName === "string"
      ? customConfig.branding.binaryName.trim()
      : "";
  if (binaryName) {
    return `${baseAuthId}-custom-${binaryName}`;
  }
  const endpoint = typeof customConfig?.endpoint === "string" ? customConfig.endpoint.trim() : "";
  if (endpoint) {
    try {
      const host = new URL(endpoint).host;
      if (host) {
        return `${baseAuthId}-custom-${host.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
      }
    } catch {
      // Ignore malformed endpoint URL and fall back to baseAuthId.
    }
  }
  return baseAuthId;
}

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

export async function listCodebuddyModels({ environment }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
  const env = codebuddyEnv(environment);
  const dir = env.CODEBUDDY_CONFIG_DIR ??
    (environment?.homeDir || environment?.env?.HOME ? join(env.HOME, ".codebuddy") : nativeCodebuddyConfigDir());
  const config = await readJsonSafe<{ models?: Array<{ id?: unknown; name?: unknown }>; availableModels?: unknown[] }>(join(dir, "models.json"));
  const names = new Map<string, string>();
  if (Array.isArray(config?.models)) {
    for (const row of config.models) {
      if (typeof row?.id === "string" && row.id.trim())
        names.set(row.id, typeof row.name === "string" && row.name ? row.name : row.id);
    }
  }
  const allowed = Array.isArray(config?.availableModels) && config.availableModels.length > 0 ? config.availableModels : undefined;
  const candidates = allowed ?? [...names.keys()];
  if (!allowed && !candidates.length) {
    const settings = await readJsonSafe<{ model?: unknown }>(join(dir, "settings.json"));
    if (typeof settings?.model === "string" && settings.model.trim()) candidates.push(settings.model);
  }
  const models = [...new Set(candidates)].flatMap(id => {
    if (typeof id !== "string" || !id.trim()) return [];
    const label = names.get(id);
    return [{ id, ...(label && label !== id && { label }) }];
  });
  return { models, source: "config" };
}

const MAX_WRAPPER_BYTES = 32 * 1024;

function extractWrapperTargets(script: string, scriptDir: string): string[] {
  const candidates = new Set<string>();
  const addCandidate = (rawPath: string) => {
    const cleaned = rawPath.trim().replace(/^['"]|['"]$/g, "");
    if (!cleaned || cleaned.includes("$") || cleaned.includes("%")) return;
    if (/^(?:node|sh|bash|zsh|cmd(?:\.exe)?|pwsh|powershell)$/i.test(cleaned)) return;
    if (/^\/(?:usr\/bin\/env|bin\/(?:sh|bash|zsh))$/.test(cleaned)) return;
    const normalized = cleaned.replace(/\\/g, "/");
    candidates.add(isAbsolute(normalized) ? resolve(normalized) : resolve(scriptDir, normalized));
  };

  // Replace common shell/cmd shim base-directory expressions with scriptDir before scanning paths.
  const expanded = script
    .replace(/\$\{?basedir\}?/g, scriptDir)
    .replace(/%~?dp0[\\/]?/gi, `${scriptDir}/`)
    .replace(/\$\(dirname\s+["']?\$0["']?\)/g, scriptDir)
    .replace(/`dirname\s+["']?\$0["']?`/g, scriptDir);

  // Match quoted paths (pnpm/npm/yarn/bun/custom shims) and JS import/require targets.
  const quotedRe = /["']([^"'\r\n]+?(?:codebuddy[^"'\r\n]*|\.(?:[cm]?js|ts)))["']/gi;
  let match: RegExpExecArray | null;
  while ((match = quotedRe.exec(expanded)) !== null) {
    if (match[1]) addCandidate(match[1]);
  }

  // Match unquoted exec targets like `exec /abs/path/to/codebuddy "$@"`.
  const execRe = /\bexec\s+(?:(?:\S*node(?:\.exe)?)\s+)?([^\s"'`;&|<>]+)(?:\s|$)/gi;
  while ((match = execRe.exec(expanded)) !== null) {
    if (match[1]) addCandidate(match[1]);
  }

  return [...candidates];
}

interface ResolvedPackageMetadata {
  foundProduct: boolean;
  baseAuthId: string;
  customConfig: CodebuddyCustomization | null;
}

async function locateCodebuddyPackage(entryPath: string): Promise<ResolvedPackageMetadata> {
  const visited = new Set<string>();
  const queue: Array<{ path: string; depth: number }> = [{ path: resolve(entryPath), depth: 0 }];

  while (queue.length > 0 && visited.size < 16) {
    const item = queue.shift()!;
    const resolved = await realpath(item.path).catch(() => resolve(item.path));
    if (visited.has(resolved)) continue;
    visited.add(resolved);

    let dir = dirname(resolved);
    let customConfig: CodebuddyCustomization | null = null;
    for (let up = 0; up < 4; up++) {
      if (!customConfig) {
        customConfig = await readJsonSafe<CodebuddyCustomization>(join(dir, "customization.json"));
      }
      const product = await readJsonSafe<{ authentication?: { id?: unknown } }>(join(dir, "product.json"));
      if (typeof product?.authentication?.id === "string" && product.authentication.id.trim()) {
        return {
          foundProduct: true,
          baseAuthId: product.authentication.id.trim(),
          customConfig,
        };
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }

    if (item.depth >= 4) continue;
    const info = await stat(resolved).catch(() => undefined);
    if (!info?.isFile() || info.size === 0 || info.size > MAX_WRAPPER_BYTES) continue;
    const rawBuf = await readFile(resolved).catch(() => undefined);
    if (!rawBuf || rawBuf.includes(0)) continue;
    const targets = extractWrapperTargets(rawBuf.toString("utf8"), dirname(resolved));
    for (const target of targets) {
      if (visited.has(target)) continue;
      const targetInfo = await stat(target).catch(() => undefined);
      if (targetInfo?.isFile()) {
        queue.push({ path: target, depth: item.depth + 1 });
      }
    }
  }

  return { foundProduct: false, baseAuthId: DEFAULT_CODEBUDDY_AUTH_ID, customConfig: null };
}

/**
 * Deterministically resolves the product auth ID from the CLI's vendor package `product.json`
 * (`authentication.id`) and optional `customization.json` (`branding.binaryName` / `endpoint`),
 * following symlinks and package-manager wrapper scripts (pnpm/npm/yarn/shell shims).
 * Returns `undefined` when `entryPath` is provided but no vendor `product.json` can be located,
 * refusing to guess the default account.
 */
export async function resolveCodebuddyAuthId(entryPath?: string): Promise<string | undefined> {
  if (!entryPath?.trim()) {
    return DEFAULT_CODEBUDDY_AUTH_ID;
  }
  const meta = await locateCodebuddyPackage(entryPath);
  if (!meta.foundProduct) {
    return undefined;
  }
  return resolveCustomAuthId(meta.baseAuthId, meta.customConfig);
}

async function resolveNativeAuthPath(installation?: HarnessInstallation): Promise<string | undefined> {
  const override = process.env.CODEBUDDY_AUTH_FILE_PATH?.trim();
  if (override) return override;
  const authId = await resolveCodebuddyAuthId(installation?.entryPath);
  if (!authId) return undefined;
  return join(nativeCodebuddyAuthDir(), `${authId}.info`);
}

async function resolveNativeAuthSource(installation?: HarnessInstallation): Promise<{
  source?: string;
  unresolvedPackage: boolean;
}> {
  const exactPath = await resolveNativeAuthPath(installation);
  if (!exactPath) return { unresolvedPackage: true };
  return {
    source: (await nonEmptyFile(exactPath)) ? exactPath : undefined,
    unresolvedPackage: false,
  };
}

export async function codebuddyLocation({
  installation,
  harnessDir,
  identityProfileDir,
}: HarnessLocationOptions): Promise<HarnessLocation> {
  if (!installation || installation.targetId !== CODEBUDDY_TARGET_ID) {
    throw invalidArgument("Expected a CodeBuddy Code CN installation.");
  }
  const home = homedir();
  const nativeDir = nativeCodebuddyConfigDir();
  harnessDir ??= identityProfileDir;
  if (harnessDir === undefined) {
    const nativeAuthPath = await resolveNativeAuthPath(installation);
    return {
      nativeDir,
      environment: {
        env: {
          HOME: home,
          CODEBUDDY_CONFIG_DIR: nativeDir,
          CODEBUDDY_INTERNET_ENVIRONMENT: "internal",
          ...(nativeAuthPath ? { CODEBUDDY_AUTH_FILE_PATH: nativeAuthPath } : {}),
        },
      },
    };
  }
  if (typeof harnessDir !== "string" || !isAbsolute(harnessDir)) {
    throw invalidArgument("harnessDir must be absolute.");
  }
  const cacheDir = join(harnessDir, "cache");
  const tempDir = join(harnessDir, "tmp");
  const authFile = join(harnessDir, ISOLATED_AUTH_FILENAME);
  return {
    nativeDir,
    environment: {
      homeDir: home,
      configDir: harnessDir,
      dataDir: harnessDir,
      stateDir: harnessDir,
      cacheDir,
      tempDir,
      env: {
        HOME: home,
        CODEBUDDY_CONFIG_DIR: harnessDir,
        CODEBUDDY_INTERNET_ENVIRONMENT: "internal",
        CODEBUDDY_AUTH_FILE_PATH: authFile,
        TMPDIR: tempDir,
      },
    },
  };
}

export async function shareCodebuddyLogin({
  nativeDir,
  harnessDir,
  identityProfileDir,
  installation,
}: HarnessLoginShareOptions): Promise<void> {
  if (typeof nativeDir !== "string" || typeof harnessDir !== "string") {
    throw invalidArgument("Expected login directories.");
  }
  if (identityProfileDir === harnessDir) return;
  const target = join(harnessDir, ISOLATED_AUTH_FILENAME);

  // Never share CODEBUDDY_CONFIG_DIR/credentials.json — Tencent uses it for third-party plugin secret options.
  let source: string | undefined;
  if (identityProfileDir) {
    const candidate = join(identityProfileDir, ISOLATED_AUTH_FILENAME);
    if (await nonEmptyFile(candidate)) source = candidate;
  } else {
    const resolved = await resolveNativeAuthSource(installation);
    if (resolved.unresolvedPackage) {
      throw failedPrecondition(
        "Could not resolve CodeBuddy Code CN package metadata for this executable; set CODEBUDDY_AUTH_FILE_PATH explicitly.",
        { code: "ACCOUNT_SOURCE_UNRESOLVED" },
      );
    }
    source = resolved.source;
  }

  if (!source) {
    throw failedPrecondition("Log in with CodeBuddy Code CN (`codebuddy`) before sharing credentials.", {
      code: "LOGIN_REQUIRED",
      engineName: "CodeBuddy Code CN",
      shareLogin: true,
      ...(identityProfileDir ? { loginMode: "identity" } : {}),
    });
  }
  if (source !== target) {
    await linkLoginFile(source, target, { replaceSymlink: true });
  }
  if (!identityProfileDir) {
    await syncCodebuddyPermissions(nativeDir, harnessDir);
  }
}

type JsonRecordReadStatus =
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "ok"; doc: Record<string, unknown> };

async function readJsonRecordStatus(filePath: string): Promise<JsonRecordReadStatus> {
  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
    return { status: "invalid" };
  }
  if (!info.isFile()) return { status: "missing" };
  try {
    const raw = (await readFile(filePath, "utf8")).replace(/^\uFEFF/, "");
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { status: "ok", doc: parsed as Record<string, unknown> }
      : { status: "invalid" };
  } catch {
    return { status: "invalid" };
  }
}

function mergeManagedArrayField(existingVal: unknown, prevSharedVal: unknown, nextNativeVal: unknown): unknown[] | undefined {
  const existingArr = Array.isArray(existingVal) ? existingVal : [];
  const prevArr = Array.isArray(prevSharedVal) ? prevSharedVal : [];
  const nextArr = Array.isArray(nextNativeVal) ? nextNativeVal : [];

  const prevSet = new Set(prevArr.map((item) => JSON.stringify(item)));
  const nextSet = new Set(nextArr.map((item) => JSON.stringify(item)));

  const kept: unknown[] = [];
  const seen = new Set<string>();
  for (const item of existingArr) {
    const key = JSON.stringify(item);
    if (prevSet.has(key) && !nextSet.has(key)) continue;
    if (!seen.has(key)) {
      kept.push(item);
      seen.add(key);
    }
  }
  for (const item of nextArr) {
    const key = JSON.stringify(item);
    if (!seen.has(key)) {
      kept.push(item);
      seen.add(key);
    }
  }
  if (kept.length > 0) return kept;
  return Array.isArray(nextNativeVal) && nextNativeVal.length === 0 ? [] : undefined;
}

const SHARED_PERMISSIONS_MARKER = ".shiko-shared-permissions.json";

/** Project only `permissions` from native `settings.json`, merging rule arrays per-entry and revoking only previously synced values. */
async function syncCodebuddyPermissions(nativeDir: string, harnessDir: string): Promise<void> {
  if (resolve(nativeDir) === resolve(harnessDir)) return;
  const nativeStatus = await readJsonRecordStatus(join(nativeDir, "settings.json"));
  // If native settings.json exists but fails to parse, do NOT revoke previously synced permissions.
  if (nativeStatus.status === "invalid") return;
  const rawNativePerms = nativeStatus.status === "ok" ? nativeStatus.doc.permissions : undefined;
  const nativePerms =
    rawNativePerms && typeof rawNativePerms === "object" && !Array.isArray(rawNativePerms) && Object.keys(rawNativePerms).length > 0
      ? (rawNativePerms as Record<string, unknown>)
      : null;

  const markerPath = join(harnessDir, SHARED_PERMISSIONS_MARKER);
  const markerStatus = await readJsonRecordStatus(markerPath);
  const prevSharedPerms = markerStatus.status === "ok" ? markerStatus.doc : null;
  if (!nativePerms && !prevSharedPerms) return;

  const targetSettingsPath = join(harnessDir, "settings.json");
  const targetStatus = await readJsonRecordStatus(targetSettingsPath);
  if (targetStatus.status === "invalid") {
    throw failedPrecondition("Cannot merge CodeBuddy permissions into unreadable member settings.");
  }
  const existing = targetStatus.status === "ok" ? targetStatus.doc : {};
  const existingPerms =
    existing.permissions && typeof existing.permissions === "object" && !Array.isArray(existing.permissions)
      ? ({ ...(existing.permissions as Record<string, unknown>) })
      : {};

  const keys = new Set<string>([
    ...Object.keys(prevSharedPerms ?? {}),
    ...Object.keys(nativePerms ?? {}),
  ]);
  for (const key of keys) {
    const hasPrev = Boolean(prevSharedPerms && key in prevSharedPerms);
    const hasNext = Boolean(nativePerms && key in nativePerms);
    const prevVal = hasPrev ? prevSharedPerms![key] : undefined;
    const nextVal = hasNext ? nativePerms![key] : undefined;
    const currentVal = existingPerms[key];
    if (Array.isArray(currentVal) || Array.isArray(prevVal) || Array.isArray(nextVal)) {
      const nextArray = mergeManagedArrayField(currentVal, prevVal, nextVal);
      if (nextArray !== undefined) existingPerms[key] = nextArray;
      else delete existingPerms[key];
    } else if (hasNext) {
      existingPerms[key] = nextVal;
    } else if (hasPrev && JSON.stringify(currentVal) === JSON.stringify(prevVal)) {
      delete existingPerms[key];
    }
  }

  const nextDoc: Record<string, unknown> = { ...existing };
  if (Object.keys(existingPerms).length > 0) nextDoc.permissions = existingPerms;
  else delete nextDoc.permissions;

  if (Object.keys(nextDoc).length > 0 || targetStatus.status === "ok") {
    await writeJsonAtomic(targetSettingsPath, nextDoc, { mode: 0o600 });
  }
  if (nativePerms) {
    await writeJsonAtomic(markerPath, nativePerms, { mode: 0o600 });
  } else {
    await rm(markerPath, { force: true }).catch(() => undefined);
  }
}

export async function codebuddyLoginStatus({
  installation,
  environment,
}: HarnessLoginStatusOptions): Promise<HarnessLoginStatus> {
  if (!environment || typeof environment !== "object") {
    throw invalidArgument("Expected a login environment.");
  }
  const env = codebuddyEnv(environment);
  if (env.CODEBUDDY_AUTH_TOKEN?.trim() || env.CODEBUDDY_API_KEY?.trim()) {
    return { state: "logged-in" };
  }
  const explicitAuth = env.CODEBUDDY_AUTH_FILE_PATH?.trim();
  if (explicitAuth) {
    return (await hasCodebuddyCredentials(explicitAuth)) ? { state: "logged-in" } : { state: "logged-out" };
  }
  if (!environment.configDir && !environment.dataDir) {
    const nativeAuthPath = await resolveNativeAuthPath(installation);
    if (nativeAuthPath && (await hasCodebuddyCredentials(nativeAuthPath))) return { state: "logged-in" };
  }
  return { state: "logged-out" };
}
import type { HarnessListModelsOptions, HarnessListModelsResult } from "@vortex-of-ai/ai-law-contracts";
