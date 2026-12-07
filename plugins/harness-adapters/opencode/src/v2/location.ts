import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { HarnessLocationOptions } from "@vortex-of-ai/ai-law-contracts";
import { runProcess } from "@vortex-of-ai/ai-tide-core";
import { openCodeEnv } from "../shared.js";
import { openCodeLocation } from "../location.js";

export function nativeOpenCodeEnv() {
  return openCodeEnv({
    homeDir: homedir(),
    configDir: process.env.XDG_CONFIG_HOME,
    dataDir: process.env.XDG_DATA_HOME,
    stateDir: process.env.XDG_STATE_HOME,
    cacheDir: process.env.XDG_CACHE_HOME,
    tempDir: process.env.TMPDIR,
  });
}

export async function openCodeV2Location(options: HarnessLocationOptions) {
  const location = await openCodeLocation(options);
  const env = nativeOpenCodeEnv();
  const result = await runProcess(options.installation.entryPath, ["debug", "paths", "data"], { env, timeoutMs: 4_000 });
  const reported = result.stdout.trim();
  const nativeDir = result.code === 0 && isAbsolute(reported) && !/[\r\n]/.test(reported)
    ? reported : join(env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "opencode");
  return {
    nativeDir,
    environment: options.harnessDir || options.identityProfileDir ? location.environment : { env },
  };
}
