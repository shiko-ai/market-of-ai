import { lstat, readFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  failedPrecondition,
  invalidArgument,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessLocation,
  type HarnessLocationOptions,
  type HarnessLoginShareOptions,
  type HarnessLoginStatus,
  type HarnessLoginStatusOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { writeJsonAtomic } from "@vortex-of-ai/ai-tide-core";
import { linkLoginFile } from "@vortex-of-ai/ai-tide-core/adapter";
import { nativeQwenHome, QWEN_CODE_TARGET_ID, qwenEnv } from "./shared.js";

const OAUTH_CREDS_FILE = "oauth_creds.json";
const SUBSCRIPTION_CREDS_FILE = "subscription_credentials.json";
const SETTINGS_FILE = "settings.json";
const DOT_ENV_FILE = ".env";
const API_KEY_NAMES = [
  "OPENAI_API_KEY",
  "DASHSCOPE_API_KEY",
  "QWEN_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
] as const;

const SHARED_AUTH_ENV_KEYS = new Set<string>([
  ...API_KEY_NAMES,
  "OPENAI_BASE_URL",
  "OPENAI_MODEL",
  "OPENAI_WIRE_API",
  "QWEN_MODEL",
  "DASHSCOPE_BASE_URL",
  "QWEN_BASE_URL",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
  "GEMINI_MODEL",
  "GOOGLE_MODEL",
]);

// Earlier member projections copied these even without a provider referring to them.
const PREVIOUSLY_SHARED_ENV_KEYS = ["QWENCLOUD_API_KEY", "QWENCLOUD_TOKEN_PLAN_API_KEY", "BAILIAN_CODING_PLAN_API_KEY"];

const DEFAULT_PROVIDER_ENV_KEYS: Record<string, readonly string[]> = {
  openai: [
    "OPENAI_API_KEY",
    "DASHSCOPE_API_KEY",
    "QWEN_API_KEY",
  ],
  anthropic: ["ANTHROPIC_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  "vertex-ai": ["GOOGLE_API_KEY"],
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Strips UTF-8 BOM, `//` line comments, and `/* ... *\/` block comments while preserving string literals,
 * matching Qwen Code's `JSON.parse(stripJsonComments(stripUtf8Bom(content)))`.
 */
export function stripJsonCommentsAndBom(raw: string): string {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 1;
      while (i + 1 < text.length && text[i + 1] !== "\n" && text[i + 1] !== "\r") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 1;
      while (i + 1 < text.length) {
        i += 1;
        if (text[i] === "*" && text[i + 1] === "/") {
          i += 1;
          break;
        }
      }
      continue;
    }
    out += ch;
  }
  return out;
}

export type JsonObjectReadStatus =
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "ok"; doc: Record<string, unknown> };

export async function readJsonObjectStatus(path: string): Promise<JsonObjectReadStatus> {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
    return { status: "invalid" };
  }
  if (!info.isFile()) return { status: "missing" };
  try {
    const raw = await readFile(path, "utf8");
    const parsed = asRecord(JSON.parse(stripJsonCommentsAndBom(raw)));
    return parsed ? { status: "ok", doc: parsed } : { status: "invalid" };
  } catch {
    return { status: "invalid" };
  }
}

export async function readJsonObject(path: string): Promise<Record<string, unknown> | null> {
  const result = await readJsonObjectStatus(path);
  return result.status === "ok" ? result.doc : null;
}

export async function listQwenModels({ environment }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
  const env = qwenEnv(environment);
  const root = env.QWEN_HOME ?? (environment?.homeDir || environment?.env?.HOME ? join(env.HOME, ".qwen") : nativeQwenHome());
  const settings = await readJsonObject(join(root, SETTINGS_FILE));
  const models = Object.entries(asRecord(settings?.modelProviders) ?? {}).flatMap(([providerId, rows]) => {
    if (!Array.isArray(rows)) return [];
    return rows.flatMap(value => {
      const row = asRecord(value);
      const id = asNonEmptyString(row?.id);
      const label = asNonEmptyString(row?.name);
      return id ? [{ id, providerId, ...(label && { label }) }] : [];
    });
  });
  return { models, source: "config" };
}

function extractStringMap(value: unknown): Record<string, string> {
  const rec = asRecord(value);
  if (!rec) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    const trimmed = asNonEmptyString(v);
    if (trimmed) result[k] = trimmed;
  }
  return result;
}

/**
 * Parses `.env` values following `dotenv` rules (quoted strings, inline `#` comments on unquoted values).
 */
export function parseDotEnv(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const cleaned = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eq = cleaned.indexOf("=");
    if (eq <= 0) continue;
    const key = cleaned.slice(0, eq).trim();
    if (!key) continue;
    let rawVal = cleaned.slice(eq + 1).trim();
    let value: string;
    if (rawVal.startsWith('"') || rawVal.startsWith("'") || rawVal.startsWith("`")) {
      const quote = rawVal[0]!;
      let end = -1;
      for (let i = 1; i < rawVal.length; i++) {
        if (quote === '"' && rawVal[i] === "\\") {
          i += 1;
          continue;
        }
        if (rawVal[i] === quote) {
          end = i;
          break;
        }
      }
      const inner = end >= 0 ? rawVal.slice(1, end) : rawVal.slice(1);
      value = quote === '"'
        ? inner.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\"/g, '"').replace(/\\\\/g, "\\")
        : inner;
    } else {
      const hash = rawVal.indexOf("#");
      if (hash >= 0) rawVal = rawVal.slice(0, hash);
      value = rawVal.trim();
    }
    if (value.trim().length > 0) result[key] = value.trim();
  }
  return result;
}

export async function readDotEnv(path: string): Promise<Record<string, string>> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size === 0) return {};
    return parseDotEnv(await readFile(path, "utf8"));
  } catch {
    return {};
  }
}

function hasOauthCredentials(doc: Record<string, unknown> | null): boolean {
  if (!doc) return false;
  return Boolean(
    asNonEmptyString(doc.access_token) ||
    asNonEmptyString(doc.accessToken) ||
    asNonEmptyString(doc.refresh_token) ||
    asNonEmptyString(doc.refreshToken) ||
    asNonEmptyString(doc.token) ||
    asNonEmptyString(doc.id_token) ||
    asNonEmptyString(doc.apiKey),
  );
}

interface QwenAuthProjection {
  hasCredentials: boolean;
  canShare: boolean;
  minimalSettings: Record<string, unknown>;
}

/**
 * Resolves Qwen credentials across single-file `settings.json` (`modelProviders[*]` with explicit or
 * default `envKey` + `settings.env`, inline `apiKey`) and `.env` (with `.env` taking precedence over
 * `settings.env`, matching Qwen v0.29.2), and projects ONLY authentication/model-routing fields across
 * all configured models so removing an unavailable default cannot silently select a different model.
 * Members can select any credentialed model without inheriting native plugins,
 * MCP servers, hooks, or unrelated secrets.
 */
function inspectQwenAuth(
  settingsDoc: Record<string, unknown> | null,
  dotEnvVars: Record<string, string>,
  runtimeEnv: Record<string, string> = {},
  hasOauth = false,
  requestedModel?: string,
  hasSubscription = false,
): QwenAuthProjection {
  const settingsEnv = extractStringMap(settingsDoc?.env);
  // Official Qwen v0.29.2 loads `.env` before `settings.env` using set-if-unset, so `.env` overrides `settings.env`.
  const diskEnv: Record<string, string> = { ...settingsEnv, ...dotEnvVars };
  const combinedEnv: Record<string, string> = { ...diskEnv, ...runtimeEnv };

  const securityAuth = asRecord(asRecord(settingsDoc?.security)?.auth);
  const selectedType = asNonEmptyString(securityAuth?.selectedType);
  const modelSettings = asRecord(settingsDoc?.model);
  const configuredModel = asNonEmptyString(modelSettings?.name);
  const configuredBaseUrl = asNonEmptyString(modelSettings?.baseUrl);
  const envModel = selectedType === "anthropic" ? combinedEnv.ANTHROPIC_MODEL
    : selectedType === "gemini" ? combinedEnv.GEMINI_MODEL
    : selectedType === "vertex-ai" ? combinedEnv.GOOGLE_MODEL
    : combinedEnv.OPENAI_MODEL || combinedEnv.QWEN_MODEL;
  const selectedModel = asNonEmptyString(requestedModel) ?? configuredModel ?? asNonEmptyString(envModel);
  const rootApiKey = asNonEmptyString(settingsDoc?.apiKey);
  const authApiKey = asNonEmptyString(securityAuth?.apiKey);
  const authBaseUrl = asNonEmptyString(securityAuth?.baseUrl);

  const referencedEnvKeys = new Set<string>();
  const projectedProviders: Record<string, Record<string, unknown>[]> = {};
  const routes: Array<{ type: string; id: string; baseUrl?: string; ready: boolean }> = [];

  const providers = asRecord(settingsDoc?.modelProviders);
  if (providers) {
    for (const [providerType, list] of Object.entries(providers)) {
      if (!Array.isArray(list)) continue;
      const items = list.map(asRecord).filter((entry): entry is Record<string, unknown> => entry !== null);
      const defaultKeysForType = DEFAULT_PROVIDER_ENV_KEYS[providerType] ?? [];
      const hasDefaultKeyForType =
        Boolean(rootApiKey || authApiKey) ||
        defaultKeysForType.some((k) => Boolean(asNonEmptyString(combinedEnv[k])));

      for (const entry of items) {
        const id = asNonEmptyString(entry.id);
        if (!id) continue;
        const inlineKey = asNonEmptyString(entry.apiKey);
        const envKey = asNonEmptyString(entry.envKey);
        const envKeyResolved = envKey ? asNonEmptyString(combinedEnv[envKey]) : undefined;
        // Official Qwen allows omitting `envKey` on modelProviders entries, falling back to the provider's default env var.
        const entryAuthorized = Boolean(inlineKey || envKeyResolved || (!envKey && hasDefaultKeyForType));
        if (envKey) referencedEnvKeys.add(envKey);
        routes.push({ type: providerType, id, baseUrl: asNonEmptyString(entry.baseUrl), ready: entryAuthorized });
      }
      if (items.length) projectedProviders[providerType] = items;
    }
  }

  const protocolRoutes = selectedType ? routes.filter(route => route.type === selectedType) : routes;
  const typeKeys = selectedType ? DEFAULT_PROVIDER_ENV_KEYS[selectedType] ?? [] : API_KEY_NAMES;
  const defaultCredential = Boolean(rootApiKey || authApiKey || typeKeys.some(key => combinedEnv[key]));
  const anyModelReady = protocolRoutes.some(route => route.ready);
  const anyTokenCred = hasOauth || hasSubscription;
  const canShare = selectedType === "qwen-oauth"
    ? hasOauth
    : selectedType === "qwen-subscription"
      ? hasSubscription
      : Boolean(defaultCredential || anyModelReady || (!selectedType && anyTokenCred));
  const matches = protocolRoutes.filter(route => route.id === selectedModel);
  // Qwen uses the saved base URL to disambiguate only a selection read from settings.
  const savedRoute = !requestedModel && configuredModel && configuredBaseUrl
    ? matches.find(route => route.baseUrl === configuredBaseUrl) : undefined;
  // With no saved or requested model ID, Qwen ACP opens the first model in its catalog.
  // When an explicit/saved model is not in modelProviders, Qwen falls back to the protocol's default env credential.
  const selectedRoute = savedRoute ?? matches[0] ?? (!selectedModel ? protocolRoutes[0] : undefined);
  const hasCredentials = selectedType === "qwen-oauth" || selectedType === "qwen-subscription"
    ? canShare
    : selectedRoute
      ? selectedRoute.ready
      : selectedModel
        ? Boolean(defaultCredential || (!selectedType && anyTokenCred))
        : canShare;

  const projectedEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(diskEnv)) {
    if (SHARED_AUTH_ENV_KEYS.has(key) || referencedEnvKeys.has(key)) {
      projectedEnv[key] = value;
    }
  }

  const minimalSettings: Record<string, unknown> = {};
  if (rootApiKey) minimalSettings.apiKey = rootApiKey;
  if (selectedType || authApiKey || authBaseUrl) {
    const minimalAuth: Record<string, unknown> = {};
    if (selectedType) minimalAuth.selectedType = selectedType;
    if (authApiKey) minimalAuth.apiKey = authApiKey;
    if (authBaseUrl) minimalAuth.baseUrl = authBaseUrl;
    minimalSettings.security = { auth: minimalAuth };
  }
  if (configuredModel) minimalSettings.model = { name: configuredModel, ...(configuredBaseUrl ? { baseUrl: configuredBaseUrl } : {}) };
  if (Object.keys(projectedProviders).length > 0) minimalSettings.modelProviders = projectedProviders;
  if (Object.keys(projectedEnv).length > 0) minimalSettings.env = projectedEnv;

  const rootApprovalMode = asNonEmptyString(settingsDoc?.approvalMode);
  if (rootApprovalMode) minimalSettings.approvalMode = rootApprovalMode;
  const permissionsDoc = asRecord(settingsDoc?.permissions);
  if (permissionsDoc && Object.keys(permissionsDoc).length > 0) {
    minimalSettings.permissions = permissionsDoc;
  }
  const toolsDoc = asRecord(settingsDoc?.tools);
  if (toolsDoc) {
    const projectedTools: Record<string, unknown> = {};
    const toolApproval = asNonEmptyString(toolsDoc.approvalMode);
    if (toolApproval) projectedTools.approvalMode = toolApproval;
    if (typeof toolsDoc.autoAccept === "boolean") projectedTools.autoAccept = toolsDoc.autoAccept;
    if (Array.isArray(toolsDoc.allowed)) projectedTools.allowed = toolsDoc.allowed;
    if (Array.isArray(toolsDoc.exclude)) projectedTools.exclude = toolsDoc.exclude;
    if (Object.keys(projectedTools).length > 0) minimalSettings.tools = projectedTools;
  }

  return { hasCredentials, canShare, minimalSettings };
}

const SHARED_PERMISSIONS_MARKER = ".shiko-shared-permissions.json";

function extractManagedQwenPermissions(settings: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if ("approvalMode" in settings) result.approvalMode = settings.approvalMode;
  if (asRecord(settings.permissions)) result.permissions = settings.permissions;
  const tools = asRecord(settings.tools);
  if (tools) {
    const managedTools: Record<string, unknown> = {};
    for (const key of ["approvalMode", "autoAccept", "allowed", "exclude"]) {
      if (key in tools) managedTools[key] = tools[key];
    }
    if (Object.keys(managedTools).length > 0) result.tools = managedTools;
  }
  return result;
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Merges a permission rule array (e.g. `allow`, `deny`, `ask`, `allowed`, `exclude`) entry-by-entry:
 * - Preserves all member-own entries (not in `prevShared`).
 * - Removes entries that were previously synced from native (`prevShared`) and later removed natively.
 * - Appends new native entries without duplicates.
 */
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

function mergeManagedPermissionObject(
  existingObj: Record<string, unknown> | null,
  prevSharedObj: Record<string, unknown> | null,
  nextNativeObj: Record<string, unknown> | null,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existingObj };
  const keys = new Set<string>([
    ...Object.keys(prevSharedObj ?? {}),
    ...Object.keys(nextNativeObj ?? {}),
  ]);
  for (const key of keys) {
    const hasPrev = Boolean(prevSharedObj && key in prevSharedObj);
    const hasNext = Boolean(nextNativeObj && key in nextNativeObj);
    const prevVal = hasPrev ? prevSharedObj![key] : undefined;
    const nextVal = hasNext ? nextNativeObj![key] : undefined;
    const existingVal = merged[key];
    if (Array.isArray(existingVal) || Array.isArray(prevVal) || Array.isArray(nextVal)) {
      const nextArray = mergeManagedArrayField(existingVal, prevVal, nextVal);
      if (nextArray !== undefined) merged[key] = nextArray;
      else delete merged[key];
    } else if (hasNext) {
      merged[key] = nextVal;
    } else if (hasPrev && sameJsonValue(existingVal, prevVal)) {
      delete merged[key];
    }
  }
  return merged;
}

function mergeManagedAuthSettings(
  existingMember: Record<string, unknown>,
  minimalSettings: Record<string, unknown>,
  prevSharedPerms: Record<string, unknown> = {},
  preservePermissions = false,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existingMember };
  if ("apiKey" in minimalSettings) merged.apiKey = minimalSettings.apiKey;
  else delete merged.apiKey;

  const security = { ...asRecord(existingMember.security) };
  const auth = { ...asRecord(security.auth) };
  for (const key of ["selectedType", "apiKey", "baseUrl"]) delete auth[key];
  Object.assign(auth, asRecord(asRecord(minimalSettings.security)?.auth));
  if (Object.keys(auth).length) security.auth = auth;
  else delete security.auth;
  if (Object.keys(security).length) merged.security = security;
  else delete merged.security;

  const model = { ...asRecord(existingMember.model) };
  delete model.name;
  delete model.baseUrl;
  Object.assign(model, asRecord(minimalSettings.model));
  if (Object.keys(model).length) merged.model = model;
  else delete merged.model;

  if ("modelProviders" in minimalSettings) {
    merged.modelProviders = minimalSettings.modelProviders;
  } else {
    delete merged.modelProviders;
  }

  const env = { ...asRecord(existingMember.env) };
  for (const key of SHARED_AUTH_ENV_KEYS) delete env[key];
  for (const key of PREVIOUSLY_SHARED_ENV_KEYS) delete env[key];
  // Older shared profiles already record ownership of custom keys in modelProviders.
  for (const list of Object.values(asRecord(existingMember.modelProviders) ?? {})) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const key = asNonEmptyString(asRecord(entry)?.envKey);
      if (key) delete env[key];
    }
  }
  Object.assign(env, asRecord(minimalSettings.env));
  if (Object.keys(env).length) merged.env = env;
  else delete merged.env;

  if (preservePermissions) {
    return merged;
  }

  // Permission fields: sync native keys, revoke only what Shiko previously synced, and never delete member-own restrictions.
  if ("approvalMode" in minimalSettings) {
    merged.approvalMode = minimalSettings.approvalMode;
  } else if ("approvalMode" in prevSharedPerms && sameJsonValue(existingMember.approvalMode, prevSharedPerms.approvalMode)) {
    delete merged.approvalMode;
  }

  const nextPerms = asRecord(minimalSettings.permissions);
  const prevPerms = asRecord(prevSharedPerms.permissions);
  const existingPerms = asRecord(existingMember.permissions);
  if (nextPerms || prevPerms) {
    const perms = mergeManagedPermissionObject(existingPerms, prevPerms, nextPerms);
    if (Object.keys(perms).length) merged.permissions = perms;
    else delete merged.permissions;
  }

  const nextTools = asRecord(minimalSettings.tools);
  const prevTools = asRecord(prevSharedPerms.tools);
  const existingTools = asRecord(existingMember.tools);
  if (nextTools || prevTools) {
    const tools = mergeManagedPermissionObject(existingTools, prevTools, nextTools);
    if (Object.keys(tools).length) merged.tools = tools;
    else delete merged.tools;
  }

  return merged;
}

async function removeIfSymlink(filePath: string): Promise<void> {
  const info = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info?.isSymbolicLink()) {
    await rm(filePath, { force: true });
  }
}

export async function qwenLocation({
  installation,
  harnessDir,
  identityProfileDir,
}: HarnessLocationOptions): Promise<HarnessLocation> {
  if (!installation || installation.targetId !== QWEN_CODE_TARGET_ID) {
    throw invalidArgument("Expected a Qwen Code installation.");
  }
  const home = homedir();
  const nativeDir = nativeQwenHome();
  harnessDir ??= identityProfileDir;
  if (harnessDir === undefined) {
    const nativeRuntimeDir = process.env.QWEN_RUNTIME_DIR?.trim();
    return {
      nativeDir,
      environment: {
        env: {
          HOME: home,
          QWEN_HOME: nativeDir,
          ...(nativeRuntimeDir ? { QWEN_RUNTIME_DIR: nativeRuntimeDir } : {}),
        },
      },
    };
  }
  if (typeof harnessDir !== "string" || !isAbsolute(harnessDir)) {
    throw invalidArgument("harnessDir must be absolute.");
  }
  // Qwen v0.29+ hardcodes a fallback read of `<os.homedir()>/.qwen/.env` and `<os.homedir()>/.env`
  // even when QWEN_HOME is set. Isolate HOME/USERPROFILE so empty members cannot inherit native keys.
  const isolatedHome = join(harnessDir, "home");
  const cacheDir = join(harnessDir, "cache");
  const tempDir = join(harnessDir, "tmp");
  const runtimeDir = join(harnessDir, "run");
  return {
    nativeDir,
    environment: {
      homeDir: isolatedHome,
      configDir: harnessDir,
      dataDir: harnessDir,
      stateDir: harnessDir,
      cacheDir,
      tempDir,
      env: {
        HOME: isolatedHome,
        ...(process.platform === "win32" ? { USERPROFILE: isolatedHome } : {}),
        QWEN_HOME: harnessDir,
        QWEN_RUNTIME_DIR: runtimeDir,
        TMPDIR: tempDir,
      },
    },
  };
}

export async function shareQwenLogin({
  nativeDir,
  harnessDir,
  identityProfileDir,
}: HarnessLoginShareOptions): Promise<void> {
  if (typeof nativeDir !== "string" || typeof harnessDir !== "string") {
    throw invalidArgument("Expected login directories.");
  }
  if (identityProfileDir === harnessDir) return;
  const sourceDir = identityProfileDir ?? nativeDir;
  const oauthSource = join(sourceDir, OAUTH_CREDS_FILE);
  const subscriptionSource = join(sourceDir, SUBSCRIPTION_CREDS_FILE);
  const settingsSource = join(sourceDir, SETTINGS_FILE);
  const dotEnvSource = join(sourceDir, DOT_ENV_FILE);

  const hasOauth = hasOauthCredentials(await readJsonObject(oauthSource));
  const subscriptionDoc = await readJsonObject(subscriptionSource);
  const hasSubscription = hasOauthCredentials(subscriptionDoc);
  const settingsStatus = await readJsonObjectStatus(settingsSource);
  const settingsDoc = settingsStatus.status === "ok" ? settingsStatus.doc : null;
  const preservePermissions = settingsStatus.status === "invalid";
  const dotEnvVars = await readDotEnv(dotEnvSource);
  const projection = inspectQwenAuth(settingsDoc, dotEnvVars, {}, hasOauth, undefined, hasSubscription);

  if (!projection.canShare) {
    throw failedPrecondition("Log in or configure Qwen Code (`qwen`) credentials before sharing login.", {
      code: "LOGIN_REQUIRED",
      engineName: "Qwen Code",
      shareLogin: true,
      ...(identityProfileDir ? { loginMode: "identity" } : {}),
    });
  }

  // Never symlink whole native settings.json or .env into a member directory: they carry plugins,
  // MCP servers, hooks, unrelated secrets, and mutable preferences.
  await removeIfSymlink(join(harnessDir, DOT_ENV_FILE));

  if (hasOauth && oauthSource !== join(harnessDir, OAUTH_CREDS_FILE)) {
    await linkLoginFile(oauthSource, join(harnessDir, OAUTH_CREDS_FILE), { replaceSymlink: true });
  } else if (!hasOauth) {
    await removeIfSymlink(join(harnessDir, OAUTH_CREDS_FILE));
  }

  // Qwen v0.29.5 opens subscription_credentials.json with O_NOFOLLOW; copy with 0600 instead of symlinking.
  const targetSubscription = join(harnessDir, SUBSCRIPTION_CREDS_FILE);
  if (hasSubscription && subscriptionDoc && subscriptionSource !== targetSubscription) {
    await removeIfSymlink(targetSubscription);
    await writeJsonAtomic(targetSubscription, subscriptionDoc, { mode: 0o600 });
  } else if (!hasSubscription) {
    await removeIfSymlink(targetSubscription);
  }

  const targetSettings = join(harnessDir, SETTINGS_FILE);
  const markerPath = join(harnessDir, SHARED_PERMISSIONS_MARKER);
  const prevSharedPerms = (await readJsonObject(markerPath)) ?? {};
  const nextSharedPerms = extractManagedQwenPermissions(projection.minimalSettings);
  const existingTarget = await lstat(targetSettings).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });

  if (existingTarget?.isFile()) {
    const existingMemberDoc = await readJsonObject(targetSettings);
    if (!existingMemberDoc) throw failedPrecondition("Cannot merge Qwen credentials into unreadable member settings.");
    await writeJsonAtomic(
      targetSettings,
      mergeManagedAuthSettings(existingMemberDoc, projection.minimalSettings, prevSharedPerms, preservePermissions),
      { mode: 0o600 },
    );
  } else if (Object.keys(projection.minimalSettings).length) {
    await writeJsonAtomic(targetSettings, projection.minimalSettings, { mode: 0o600 });
  } else {
    await removeIfSymlink(targetSettings);
  }
  if (!preservePermissions) {
    if (Object.keys(nextSharedPerms).length > 0) {
      await writeJsonAtomic(markerPath, nextSharedPerms, { mode: 0o600 });
    } else {
      await rm(markerPath, { force: true }).catch(() => undefined);
    }
  }
}

export async function qwenLoginStatus({
  environment,
  model,
}: HarnessLoginStatusOptions): Promise<HarnessLoginStatus> {
  if (!environment || typeof environment !== "object") {
    throw invalidArgument("Expected a login environment.");
  }
  const env = qwenEnv(environment);
  const root = env.QWEN_HOME ?? nativeQwenHome();
  const hasOauth = hasOauthCredentials(await readJsonObject(join(root, OAUTH_CREDS_FILE)));
  const hasSubscription = hasOauthCredentials(await readJsonObject(join(root, SUBSCRIPTION_CREDS_FILE)));
  const settingsDoc = await readJsonObject(join(root, SETTINGS_FILE));
  const dotEnvVars = await readDotEnv(join(root, DOT_ENV_FILE));
  if (inspectQwenAuth(settingsDoc, dotEnvVars, env, hasOauth, model, hasSubscription).hasCredentials) {
    return { state: "logged-in" };
  }
  return { state: "logged-out" };
}

export async function stripQwenAuthSettings(rootDir: string): Promise<void> {
  const settingsPath = join(rootDir, SETTINGS_FILE);
  const existing = await readJsonObject(settingsPath);
  if (!existing) return;
  const next = mergeManagedAuthSettings(existing, {}, {}, true);
  if (Object.keys(next).length > 0) {
    await writeJsonAtomic(settingsPath, next, { mode: 0o600 });
  } else {
    await rm(settingsPath, { force: true });
  }
}
