import { lstat, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  failedPrecondition, invalidArgument,
  type HarnessLocation, type HarnessLocationOptions,
  type HarnessLoginShareOptions, type HarnessLoginStatus, type HarnessLoginStatusOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir } from "@vortex-of-ai/ai-tide-core";
import { linkLoginFile } from "@vortex-of-ai/ai-tide-core/adapter";
import { ZCODE_TARGET_ID, zcodeEnv } from "./shared.js";

export async function zcodeLocation({ installation, harnessDir, identityProfileDir }: HarnessLocationOptions): Promise<HarnessLocation> {
  if (!installation || installation.targetId !== ZCODE_TARGET_ID) {
    throw invalidArgument("Expected a ZCode installation.");
  }
  const home = homedir();
  const nativeDir = join(home, ".zcode");
  harnessDir ??= identityProfileDir;
  if (harnessDir === undefined) {
    return { nativeDir, environment: { env: { HOME: home, ZCODE_DATA_BASE_DIR: home } } };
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
        ZCODE_DATA_BASE_DIR: harnessDir,
        TMPDIR: tempDir,
      },
    },
  };
}

async function optionalFile(path: string): Promise<boolean> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  return Boolean(info?.isFile());
}

export async function shareZcodeLogin({ nativeDir, harnessDir, identityProfileDir }: HarnessLoginShareOptions): Promise<void> {
  if (typeof nativeDir !== "string" || typeof harnessDir !== "string") {
    throw invalidArgument("Expected login directories.");
  }
  if (identityProfileDir === harnessDir) return;
  const sourceBase = identityProfileDir ? join(identityProfileDir, ".zcode") : nativeDir;
  const targetBase = join(harnessDir, ".zcode");
  let linked = false;

  for (const rel of [join("cli", "config.json"), join("v2", "provider_config.json")]) {
    const src = join(sourceBase, rel);
    if (await optionalFile(src)) {
      await ensureDir(join(targetBase, rel, ".."));
      await linkLoginFile(src, join(targetBase, rel));
      linked = true;
    }
  }

  if (!linked) {
    throw failedPrecondition("Log in with ZCode (`zcode login`) before sharing credentials.", {
      code: "LOGIN_REQUIRED",
      ...(identityProfileDir ? { loginMode: "identity" } : {}),
    });
  }
}

export async function zcodeLoginStatus({ installation, environment }: HarnessLoginStatusOptions): Promise<HarnessLoginStatus> {
  if (!environment || typeof environment !== "object") {
    throw invalidArgument("Expected a login environment.");
  }
  const env = zcodeEnv(installation?.entryPath ?? "zcode", environment);
  const base = join(env.ZCODE_DATA_BASE_DIR ?? homedir(), ".zcode");
  for (const rel of [join("cli", "config.json"), join("v2", "provider_config.json")]) {
    const info = await stat(join(base, rel)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info?.isFile() && info.size > 0) return { state: "logged-in" };
  }
  return { state: "logged-out" };
}
