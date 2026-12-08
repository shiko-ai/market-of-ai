import { lstat, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  failedPrecondition, invalidArgument,
  type HarnessLocation, type HarnessLocationOptions,
  type HarnessLoginShareOptions, type HarnessLoginStatus, type HarnessLoginStatusOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { linkLoginFile, syncNativeExtensionLinks } from "@vortex-of-ai/ai-tide-core/adapter";
import { daimonHasLogin, readDaimonConfig, shareDaimonLogin } from "./daimon-config.js";
import { asRecord, asString, daimonConfigPath, isKimiDaimonEntry, KIMI_TARGET_ID, kimiEnv, nativeKimiDir, resolveKimiEntryPath } from "./shared.js";

const CONFIG_FILE = "config.toml";
const CREDENTIAL_FILE = join("credentials", "kimi-code.json");
const OAUTH_FILE = join("oauth", "kimi-code");
const REGION_FILE = "region";

async function nonEmptyFile(path: string): Promise<boolean> {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  return Boolean(info?.isFile() && info.size > 0);
}

async function hasKimiOAuthCredentials(root: string): Promise<boolean> {
  const raw = await readFile(join(root, CREDENTIAL_FILE), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  if (raw !== undefined) {
    try {
      const parsed = asRecord(JSON.parse(raw));
      if (asString(parsed?.access_token) || asString(parsed?.refresh_token)) return true;
    } catch {
      // Ignore corrupt credential files.
    }
  }
  return nonEmptyFile(join(root, OAUTH_FILE));
}

export async function kimiLocation({ installation, harnessDir, identityProfileDir }: HarnessLocationOptions): Promise<HarnessLocation> {
  if (!installation || installation.targetId !== KIMI_TARGET_ID) {
    throw invalidArgument("Expected a Kimi installation.");
  }
  const entry = resolveKimiEntryPath(installation.entryPath);
  const daimon = isKimiDaimonEntry(entry);
  const nativeDir = nativeKimiDir(entry);
  const home = daimon ? harnessDir ?? identityProfileDir ?? homedir() : homedir();
  harnessDir ??= identityProfileDir;
  if (harnessDir === undefined) {
    return { nativeDir, environment: { env: { HOME: home, ...(daimon && {
      KIMI_SHARE_DIR: nativeDir, DAIMON_CONFIG_PATH: daimonConfigPath(nativeDir),
    }) } } };
  }
  if (typeof harnessDir !== "string" || !isAbsolute(harnessDir)) {
    throw invalidArgument("harnessDir must be absolute.");
  }
  const tempDir = join(harnessDir, "tmp");
  return {
    nativeDir,
    environment: {
      homeDir: home,
      configDir: harnessDir,
      dataDir: harnessDir,
      stateDir: harnessDir,
      cacheDir: join(harnessDir, "cache"),
      tempDir,
      env: {
        HOME: home,
        KIMI_SHARE_DIR: harnessDir,
        ...(!daimon && { KIMI_CODE_HOME: harnessDir }),
        ...(daimon && { DAIMON_CONFIG_PATH: daimonConfigPath(harnessDir) }),
        TMPDIR: tempDir,
      },
    },
  };
}

export async function shareKimiLogin({ nativeDir, harnessDir, identityProfileDir, installation }: HarnessLoginShareOptions): Promise<void> {
  if (typeof nativeDir !== "string" || typeof harnessDir !== "string") {
    throw invalidArgument("Expected login directories.");
  }
  if (identityProfileDir === harnessDir) return;
  const sourceDir = identityProfileDir ?? nativeDir;
  if (installation && isKimiDaimonEntry(resolveKimiEntryPath(installation.entryPath))) {
    return shareDaimonLogin(sourceDir, harnessDir);
  }
  const sourceConfig = join(sourceDir, CONFIG_FILE);
  const configInfo = await lstat(sourceConfig).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const hasConfig = Boolean(configInfo?.isFile());
  const hasOAuth = await hasKimiOAuthCredentials(sourceDir);
  if (!hasConfig && !hasOAuth) {
    throw failedPrecondition("Configure or log in with Kimi before sharing credentials.", {
      code: "LOGIN_REQUIRED",
      engineName: "Kimi",
      shareLogin: true,
      ...(identityProfileDir ? { loginMode: "identity" } : {}),
    });
  }
  if (hasConfig) await linkLoginFile(sourceConfig, join(harnessDir, CONFIG_FILE));
  if (await nonEmptyFile(join(sourceDir, REGION_FILE))) {
    await linkLoginFile(join(sourceDir, REGION_FILE), join(harnessDir, REGION_FILE));
  }
  await syncNativeExtensionLinks(sourceDir, harnessDir, ["oauth", "credentials"], true);
}

export async function kimiLoginStatus({ installation, environment, model }: HarnessLoginStatusOptions): Promise<HarnessLoginStatus> {
  if (!environment || typeof environment !== "object") {
    throw invalidArgument("Expected a login environment.");
  }
  const env = kimiEnv(installation?.entryPath ?? "kimi", environment);
  if (installation && isKimiDaimonEntry(resolveKimiEntryPath(installation.entryPath))) {
    return { state: daimonHasLogin(await readDaimonConfig(env.DAIMON_CONFIG_PATH), env, model) ? "logged-in" : "logged-out" };
  }
  if (env.KIMI_API_KEY?.trim() || env.MOONSHOT_API_KEY?.trim()) return { state: "logged-in" };
  const root = env.KIMI_SHARE_DIR ?? nativeKimiDir();
  if (await hasKimiOAuthCredentials(root)) return { state: "logged-in" };
  if (await nonEmptyFile(join(root, CONFIG_FILE))) return { state: "logged-in" };
  return { state: "logged-out" };
}
