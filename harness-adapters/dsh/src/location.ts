import { lstat, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  failedPrecondition, invalidArgument,
  type HarnessLocation, type HarnessLocationOptions,
  type HarnessLoginShareOptions, type HarnessLoginStatus, type HarnessLoginStatusOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { linkLoginFile } from "@vortex-of-ai/ai-tide-core";
import { DSH_TARGET_ID, dshEnv, nativeDshHome } from "./shared.js";

const CREDENTIALS_FILE = ".credentials.yaml";

export async function dshLocation({ installation, harnessDir, identityProfileDir }: HarnessLocationOptions): Promise<HarnessLocation> {
  if (!installation || installation.targetId !== DSH_TARGET_ID) {
    throw invalidArgument("Expected a DeepSeek Harness (dsh) installation.");
  }
  const home = homedir();
  const nativeDir = nativeDshHome();
  harnessDir ??= identityProfileDir;
  if (harnessDir === undefined) {
    return { nativeDir, environment: { env: { HOME: home, DSH_HOME: nativeDir } } };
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
        DSH_HOME: harnessDir,
        TMPDIR: tempDir,
      },
    },
  };
}

export async function shareDshLogin({ nativeDir, harnessDir, identityProfileDir }: HarnessLoginShareOptions): Promise<void> {
  if (typeof nativeDir !== "string" || typeof harnessDir !== "string") {
    throw invalidArgument("Expected login directories.");
  }
  if (identityProfileDir === harnessDir) return;
  const target = join(harnessDir, CREDENTIALS_FILE);
  if (identityProfileDir) {
    const source = join(identityProfileDir, CREDENTIALS_FILE);
    const info = await lstat(source).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info?.isFile()) {
      throw failedPrecondition("Log in with the isolated DeepSeek Harness identity.", {
        code: "LOGIN_REQUIRED",
        loginMode: "identity",
      });
    }
    if (source !== target) await linkLoginFile(source, target);
    return;
  }
  const nativeCreds = join(nativeDir, CREDENTIALS_FILE);
  const info = await lstat(nativeCreds).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info?.isFile()) {
    throw failedPrecondition("Log in with DeepSeek Harness (dsh) before sharing credentials.", {
      code: "LOGIN_REQUIRED",
    });
  }
  await linkLoginFile(nativeCreds, target);
}

export async function dshLoginStatus({ environment }: HarnessLoginStatusOptions): Promise<HarnessLoginStatus> {
  if (!environment || typeof environment !== "object") {
    throw invalidArgument("Expected a login environment.");
  }
  const env = dshEnv(environment);
  if (env.DEEPSEEK_API_KEY?.trim()) return { state: "logged-in" };
  const root = env.DSH_HOME ?? nativeDshHome();
  const info = await stat(join(root, CREDENTIALS_FILE)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info?.isFile() && info.size > 0) return { state: "logged-in" };
  return { state: "logged-out" };
}
