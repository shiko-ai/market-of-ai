import { lstat, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  failedPrecondition, invalidArgument,
  type HarnessLocation, type HarnessLocationOptions,
  type HarnessLoginShareOptions, type HarnessLoginStatus, type HarnessLoginStatusOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, writeJsonAtomic } from "@vortex-of-ai/ai-tide-core";
import { linkLoginFile } from "@vortex-of-ai/ai-tide-core/adapter";
import { asRecord, asString, ZCODE_TARGET_ID, zcodeEnv } from "./shared.js";

export async function zcodeLocation({ installation, harnessDir, identityProfileDir }: HarnessLocationOptions): Promise<HarnessLocation> {
  if (!installation || installation.targetId !== ZCODE_TARGET_ID) {
    throw invalidArgument("Expected a ZCode installation.");
  }
  const home = homedir();
  const nativeDir = join(home, ".zcode");
  harnessDir ??= identityProfileDir;
  if (harnessDir === undefined) {
    return { nativeDir, environment: { env: { HOME: home, ZCODE_DATA_BASE_DIR: home, ZCODE_STORAGE_DIR: nativeDir } } };
  }
  if (typeof harnessDir !== "string" || !isAbsolute(harnessDir)) {
    throw invalidArgument("harnessDir must be absolute.");
  }
  const tempDir = join(harnessDir, "tmp");
  return {
    nativeDir,
    environment: {
      homeDir: harnessDir,
      configDir: harnessDir,
      dataDir: harnessDir,
      stateDir: harnessDir,
      cacheDir: join(harnessDir, "cache"),
      tempDir,
      env: {
        HOME: harnessDir,
        ...(process.platform === "win32" && { USERPROFILE: harnessDir }),
        ZCODE_DATA_BASE_DIR: harnessDir,
        ZCODE_STORAGE_DIR: join(harnessDir, ".zcode"),
        TMPDIR: tempDir,
      },
    },
  };
}

async function optionalStat(path: string, followLink = false) {
  return (followLink ? stat(path) : lstat(path)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

async function ensureProfileDirectory(path: string) {
  await ensureDir(path);
  if (!(await lstat(path)).isDirectory()) throw failedPrecondition("ZCode profile directories must be local directories.");
}

export async function prepareZcodeProfile(storageDir: string): Promise<void> {
  const cliDir = join(storageDir, "cli");
  await ensureProfileDirectory(storageDir);
  await ensureProfileDirectory(cliDir);
  const config = join(cliDir, "config.json");
  const existing = await optionalStat(config);
  if (existing?.isFile()) return;
  // Older profiles linked the daily CLI config, which can contain personal MCP settings.
  if (existing?.isSymbolicLink()) {
    await writeJsonAtomic(config, {});
  } else {
    await writeFile(config, "{}\n", { flag: "wx", mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  if (!(await lstat(config)).isFile()) throw failedPrecondition("ZCode profile CLI config must be a local file.");
}

export async function shareZcodeLogin({ nativeDir, harnessDir, identityProfileDir }: HarnessLoginShareOptions): Promise<void> {
  if (typeof nativeDir !== "string" || typeof harnessDir !== "string") {
    throw invalidArgument("Expected login directories.");
  }
  const sourceBase = identityProfileDir ? join(identityProfileDir, ".zcode") : nativeDir;
  const targetBase = join(harnessDir, ".zcode");
  await prepareZcodeProfile(targetBase);
  await ensureProfileDirectory(join(targetBase, "v2"));
  for (const name of ["provider_config.json", "credentials.json", "config.json"]) {
    const source = join(sourceBase, "v2", name);
    const target = join(targetBase, "v2", name);
    if (source !== target && (await optionalStat(source, true))?.isFile()) {
      await linkLoginFile(source, target, { replaceSymlink: true });
    }
  }
  if (!(await hasZcodeLogin(targetBase))) {
    throw failedPrecondition("Log in with ZCode (`zcode login`) before sharing credentials.", {
      code: "LOGIN_REQUIRED",
      engineName: "ZCode",
      shareLogin: true,
      ...(identityProfileDir ? { loginMode: "identity" } : {}),
    });
  }
}

async function hasProviderConfig(path: string): Promise<boolean> {
  const info = await optionalStat(path, true);
  return Boolean(info?.isFile() && info.size > 0);
}

async function hasCredentialsFile(path: string): Promise<boolean> {
  const info = await optionalStat(path, true);
  if (!info?.isFile() || info.size === 0) return false;
  try {
    const raw: unknown = JSON.parse(await readFile(path, "utf8"));
    if (Array.isArray(raw)) return raw.length > 0;
    const obj = asRecord(raw);
    return Boolean(obj && Object.keys(obj).length > 0);
  } catch {
    return false;
  }
}

async function hasDesktopProviderKey(path: string): Promise<boolean> {
  const info = await optionalStat(path, true);
  if (!info?.isFile() || info.size === 0) return false;
  try {
    const cfg = asRecord(JSON.parse(await readFile(path, "utf8")));
    const providers = asRecord(cfg?.provider);
    if (!providers) return false;
    return Object.entries(providers).some(([id, raw]) => {
      if (id === "shiko-gateway") return false;
      const entry = asRecord(raw);
      return Boolean(entry && entry.enabled !== false && asString(asRecord(entry.options)?.apiKey));
    });
  } catch {
    return false;
  }
}

async function hasZcodeLogin(storageDir: string, personalProviderConfig?: string): Promise<boolean> {
  const providerFile = personalProviderConfig ?? join(storageDir, "v2", "provider_config.json");
  if (await hasProviderConfig(providerFile)) return true;
  if (await hasCredentialsFile(join(storageDir, "v2", "credentials.json"))) return true;
  return hasDesktopProviderKey(join(storageDir, "v2", "config.json"));
}

async function readZcodeAccountLabel(path: string): Promise<string | undefined> {
  const info = await optionalStat(path, true);
  if (!info?.isFile() || info.size === 0) return undefined;
  try {
    const obj = asRecord(JSON.parse(await readFile(path, "utf8")));
    if (!obj) return undefined;
    for (const [key, value] of Object.entries(obj)) {
      if (!key.endsWith(":user_info")) continue;
      const user = asRecord(value);
      const label = asString(user?.email) ?? asString(user?.username) ?? asString(user?.nickname) ?? asString(user?.name);
      if (label) return label;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function zcodeLoginStatus({ installation, environment }: HarnessLoginStatusOptions): Promise<HarnessLoginStatus> {
  if (!environment || typeof environment !== "object") {
    throw invalidArgument("Expected a login environment.");
  }
  const env = zcodeEnv(installation?.entryPath ?? "zcode", environment);
  if (!(await hasZcodeLogin(env.ZCODE_STORAGE_DIR, env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE))) {
    return { state: "logged-out" };
  }
  const accountLabel = await readZcodeAccountLabel(join(env.ZCODE_STORAGE_DIR, "v2", "credentials.json"));
  return { state: "logged-in", ...(accountLabel ? { accountLabel } : {}) };
}
