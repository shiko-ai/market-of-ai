import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { invalidArgument, type HarnessLocation, type HarnessLocationOptions, type HarnessLoginShareOptions,
  type HarnessLoginStatus, type HarnessLoginStatusOptions } from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, findPathExecutables, runProcess } from "@vortex-of-ai/ai-tide-core";
import { commonCliExtraDirs, linkLoginFile, syncNativeExtensionLinks } from "@vortex-of-ai/ai-tide-core/adapter";
import { openCodeConfigDir } from "./native.js";
import { reconcileOpenCodeAccountAuth } from "./account-auth.js";

export const OPENCODE_TARGET_ID = "opencode-cli" as const;

export function openCodeExtraDirs(): string[] {
  return process.platform === "win32" ? [] : [join(homedir(), ".opencode", "bin"), ...commonCliExtraDirs()];
}

export async function openCodeLocation({ installation, harnessDir, identityProfileDir }: HarnessLocationOptions): Promise<HarnessLocation> {
  if (!installation || installation.targetId !== OPENCODE_TARGET_ID) throw invalidArgument("Expected an OpenCode installation.");
  const home = homedir(), nativeDir = join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode");
  harnessDir ??= identityProfileDir;
  if (harnessDir === undefined) return { nativeDir, environment: { env: { HOME: home,
    ...(process.env.XDG_CONFIG_HOME && { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }),
    ...(process.env.XDG_DATA_HOME && { XDG_DATA_HOME: process.env.XDG_DATA_HOME }) } } };
  if (typeof harnessDir !== "string" || !isAbsolute(harnessDir)) throw invalidArgument("harnessDir must be absolute.");
  if (identityProfileDir && !isAbsolute(identityProfileDir)) throw invalidArgument("Account directory must be absolute.");
  const configDir = join(harnessDir, "config"), dataDir = join(harnessDir, "data"), stateDir = join(harnessDir, "state"),
    cacheDir = join(harnessDir, "cache"), tempDir = join(harnessDir, "tmp");
  return { nativeDir, environment: { configDir, dataDir, stateDir, cacheDir, tempDir,
    ...(identityProfileDir && resolve(harnessDir) !== resolve(identityProfileDir) && { accountDir: identityProfileDir }),
    env: { HOME: home, XDG_CONFIG_HOME: configDir, XDG_DATA_HOME: dataDir,
      XDG_STATE_HOME: stateDir, XDG_CACHE_HOME: cacheDir, TMPDIR: tempDir } } };
}
export async function shareOpenCodeLogin({ nativeDir, harnessDir, identityProfileDir, nativeExtensions }: HarnessLoginShareOptions): Promise<void> {
  if (typeof nativeDir !== "string" || typeof harnessDir !== "string") throw invalidArgument("Expected login directories.");
  const target = join(harnessDir, "data", "opencode", "auth.json");
  if (identityProfileDir) {
    await reconcileOpenCodeAccountAuth(identityProfileDir, join(harnessDir, "data"));
    return;
  }
  await syncNativeExtensionLinks(openCodeConfigDir(), harnessDir, ["opencode.json", "opencode.jsonc", "plugins", "agents", "commands", "skills"],
    nativeExtensions !== false, ["config", "opencode"]);
  await linkLoginFile(join(nativeDir, "auth.json"), target);
}
export async function openCodeLoginStatus({ installation, environment }: HarnessLoginStatusOptions): Promise<HarnessLoginStatus> {
  if (!environment || typeof environment !== "object") throw invalidArgument("Expected a login environment.");
  const env = buildIsolatedEnv(process.env, environment.env);
  for (const [field, variable] of [["configDir", "XDG_CONFIG_HOME"], ["dataDir", "XDG_DATA_HOME"],
    ["stateDir", "XDG_STATE_HOME"], ["cacheDir", "XDG_CACHE_HOME"], ["tempDir", "TMPDIR"]] as const) {
    if (environment[field]) env[variable] = environment[field];
  }
  const entry = installation?.entryPath || (await findPathExecutables(["opencode"], { env, extraDirs: openCodeExtraDirs() }))[0];
  if (!entry) return { state: "unknown" };
  const result = await runProcess(entry, ["auth", "list", "--pure"], { env, timeoutMs: 4_000 });
  const count = /\b(\d+) credentials?\b/.exec((result.stdout + "\n" + result.stderr).replace(/\x1b\[[0-9;]*m/g, ""));
  return { state: result.code === 0 && count ? Number(count[1]) > 0 ? "logged-in" : "logged-out" : "unknown" };
}
