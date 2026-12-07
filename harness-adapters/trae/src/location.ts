import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { link, lstat, readFile, readlink, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  failedPrecondition,
  invalidArgument,
  type HarnessLocation,
  type HarnessLocationOptions,
  type HarnessLoginShareOptions,
  type HarnessLoginStatus,
  type HarnessLoginStatusOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, KeyedSerialQueue, writeJsonAtomic } from "@vortex-of-ai/ai-tide-core";
import { linkLoginFile } from "@vortex-of-ai/ai-tide-core/adapter";
import { hasTraeRollouts } from "./archive.js";
import { nativeTraeCliHome, nativeTraeHome, TRAE_TARGET_ID, traeEnv } from "./shared.js";

const AUTH_RELATIVE_PATHS = [join("cli", "auth.json"), "auth.json"] as const;
const CREDENTIAL_KEY_RE = /(?:token|api[_-]?key|secret|cookie|session[_-]?id|jwt|credential|password)/i;

function hasCredentialMaterial(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasCredentialMaterial(item));
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (CREDENTIAL_KEY_RE.test(key) && typeof entry === "string" && entry.trim().length > 0) {
      return true;
    }
    if (entry && typeof entry === "object" && hasCredentialMaterial(entry)) {
      return true;
    }
  }
  return false;
}

async function hasValidAuthJson(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size === 0) return false;
    const raw = await readFile(path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return hasCredentialMaterial(parsed);
  } catch {
    return false;
  }
}

export async function traeLocation({
  installation,
  harnessDir,
  identityProfileDir,
}: HarnessLocationOptions): Promise<HarnessLocation> {
  if (!installation || installation.targetId !== TRAE_TARGET_ID) {
    throw invalidArgument("Expected a Trae CLI installation.");
  }
  const home = homedir();
  const nativeDir = nativeTraeHome();
  harnessDir ??= identityProfileDir;
  if (harnessDir === undefined) {
    const explicitCliHome = process.env.TRAECLI_HOME?.trim();
    return {
      nativeDir,
      environment: {
        env: {
          HOME: home,
          TRAE_HOME: nativeDir,
          ...(explicitCliHome ? { TRAECLI_HOME: explicitCliHome } : {}),
        },
      },
    };
  }
  if (typeof harnessDir !== "string" || !isAbsolute(harnessDir)) {
    throw invalidArgument("harnessDir must be absolute.");
  }
  const cacheDir = join(harnessDir, "cache");
  const tempDir = join(harnessDir, "tmp");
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
        TRAE_HOME: harnessDir,
        TRAECLI_HOME: join(harnessDir, "cli"),
        TMPDIR: tempDir,
      },
    },
  };
}

export async function shareTraeLogin({
  nativeDir,
  harnessDir,
  identityProfileDir,
}: HarnessLoginShareOptions): Promise<void> {
  if (typeof nativeDir !== "string" || typeof harnessDir !== "string") {
    throw invalidArgument("Expected login directories.");
  }
  if (identityProfileDir === harnessDir) return;
  const candidates: Array<{ source: string; target: string }> = [];
  if (identityProfileDir) {
    for (const rel of AUTH_RELATIVE_PATHS) {
      candidates.push({ source: join(identityProfileDir, rel), target: join(harnessDir, rel) });
    }
  } else {
    const cliHomeAuth = join(nativeTraeCliHome(), "auth.json");
    candidates.push({ source: cliHomeAuth, target: join(harnessDir, "cli", "auth.json") });
    for (const rel of AUTH_RELATIVE_PATHS) {
      const source = join(nativeDir, rel);
      if (source !== cliHomeAuth) {
        candidates.push({ source, target: join(harnessDir, rel) });
      }
    }
  }

  let linked = false;
  let sharedCliSource: string | undefined;
  const linkedTargets = new Set<string>();
  for (const { source, target } of candidates) {
    if (linkedTargets.has(target)) continue;
    if (await hasValidAuthJson(source)) {
      await ensureDir(dirname(target));
      if (source !== target) await linkLoginFile(source, target, { replaceSymlink: true });
      if (target === join(harnessDir, "cli", "auth.json")) sharedCliSource = source;
      linkedTargets.add(target);
      linked = true;
    }
  }

  // Legacy Round-3 member profiles store rollouts directly under `<harnessDir>/sessions`;
  // keep `<harnessDir>/auth.json` linked when resuming those sessions under native login.
  const legacyAuthTarget = join(harnessDir, "auth.json");
  if (sharedCliSource && !linkedTargets.has(legacyAuthTarget) && await hasTraeRollouts(harnessDir)) {
    if (sharedCliSource !== legacyAuthTarget) {
      await linkLoginFile(sharedCliSource, legacyAuthTarget, { replaceSymlink: true });
    }
  }

  if (!linked) {
    throw failedPrecondition("Log in with Trae CLI (`traecli login`) before sharing credentials.", {
      code: "LOGIN_REQUIRED",
      engineName: "Trae CLI",
      shareLogin: true,
      ...(identityProfileDir ? { loginMode: "identity" } : {}),
    });
  }

  if (!identityProfileDir && resolve(nativeDir) !== resolve(harnessDir)) {
    await configSyncQueue.run(resolve(harnessDir), () => syncTraeConfigFiles(nativeDir, harnessDir));
  }
}

const SHARED_CONFIG_MARKER = ".shiko-shared-config.json";
const configSyncQueue = new KeyedSerialQueue();

async function readManagedConfigs(markerPath: string): Promise<Record<string, string>> {
  try {
    const raw = await readFile(markerPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function configDigest(bytes: Buffer): string {
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

function missingFile(error: NodeJS.ErrnoException): undefined {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
  throw error;
}

async function sameConfigEntry(target: string, previous: Stats): Promise<boolean> {
  const entry = await lstat(target).catch(missingFile);
  return entry?.dev === previous.dev && entry.ino === previous.ino && entry.ctimeMs === previous.ctimeMs;
}

async function syncTraeConfigFile(source: string, target: string, recorded?: string): Promise<string | undefined> {
  const current = await lstat(target).catch(missingFile);
  if (current) {
    if (!recorded) return;
    if (current.isSymbolicLink()) {
      // Older members recorded the absolute destination of links created by this adapter.
      if (!isAbsolute(recorded) || (await readlink(target)) !== recorded) return;
    } else {
      if (!current.isFile() || !recorded.startsWith("sha256:")) return;
      if (configDigest(await readFile(target)) !== recorded) return;
    }
  }

  const native = await stat(source).catch(missingFile);
  if (!native?.isFile()) {
    if (current && await sameConfigEntry(target, current)) await rm(target, { force: true });
    return;
  }
  const bytes = await readFile(source);
  const digest = configDigest(bytes);
  if (current?.isFile() && digest === recorded) return recorded;

  // Publish a complete member-owned file. Replacing the directory entry also detaches legacy links.
  const parent = await ensureDir(dirname(target));
  const temp = join(parent, `.${randomUUID()}.tmp`);
  const mode = (current?.isFile() ? current.mode : native.mode) & 0o777;
  try {
    await writeFile(temp, bytes, { mode, flag: "wx" });
    if (current) {
      // A running Trae session can edit or replace the member file while the new copy is staged.
      if (!(await sameConfigEntry(target, current))) return;
      await rename(temp, target);
    } else {
      // Publish exclusively so a member config created in the meantime keeps its ownership.
      try {
        await link(temp, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
        throw error;
      }
    }
    return digest;
  } finally {
    await rm(temp, { force: true });
  }
}

async function syncTraeConfigFiles(nativeDir: string, harnessDir: string): Promise<void> {
  const markerPath = join(harnessDir, SHARED_CONFIG_MARKER);
  const managed = await readManagedConfigs(markerPath);
  const sources = [
    ["traecli.toml", nativeDir],
    [join("cli", "traecli.toml"), nativeTraeCliHome()],
  ] as const;
  for (const [relKey, sourceDir] of sources) {
    const source = join(sourceDir, "traecli.toml");
    const target = join(harnessDir, relKey);
    if (resolve(source) === resolve(target)) continue;
    const updated = await syncTraeConfigFile(source, target, managed[relKey]);
    if (updated === managed[relKey]) continue;
    if (updated === undefined) delete managed[relKey];
    else managed[relKey] = updated;
    if (Object.keys(managed).length > 0) {
      await writeJsonAtomic(markerPath, managed, { mode: 0o600 });
    } else {
      await rm(markerPath, { force: true });
    }
  }
}

export async function traeLoginStatus({
  environment,
}: HarnessLoginStatusOptions): Promise<HarnessLoginStatus> {
  if (!environment || typeof environment !== "object") {
    throw invalidArgument("Expected a login environment.");
  }
  const env = traeEnv(environment);
  if (
    env.DOUBAO_API_KEY?.trim() ||
    env.ARK_API_KEY?.trim() ||
    env.VOLC_API_KEY?.trim() ||
    env.TRAE_API_KEY?.trim() ||
    env.OPENAI_API_KEY?.trim() ||
    env.ANTHROPIC_API_KEY?.trim()
  ) {
    return { state: "logged-in" };
  }
  const authCandidates: string[] = [];
  if (env.TRAECLI_HOME?.trim()) {
    authCandidates.push(join(env.TRAECLI_HOME.trim(), "auth.json"));
  }
  const traeHome = env.TRAE_HOME?.trim() || nativeTraeHome();
  for (const rel of AUTH_RELATIVE_PATHS) {
    authCandidates.push(join(traeHome, rel));
  }
  for (const candidate of new Set(authCandidates)) {
    if (await hasValidAuthJson(candidate)) {
      return { state: "logged-in" };
    }
  }
  return { state: "logged-out" };
}
