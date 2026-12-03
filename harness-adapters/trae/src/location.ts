import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
  failedPrecondition,
  invalidArgument,
  type HarnessLocation,
  type HarnessLocationOptions,
  type HarnessLoginShareOptions,
  type HarnessLoginStatus,
  type HarnessLoginStatusOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, linkLoginFile } from "@vortex-of-ai/ai-tide-core";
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
      ...(identityProfileDir ? { loginMode: "identity" } : {}),
    });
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
