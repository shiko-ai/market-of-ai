import type { HarnessEnvironmentSpec } from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv } from "@vortex-of-ai/ai-tide-core";

export { OPENCODE_TARGET_ID } from "./location.js";
export { MODEL_KEY_ENV } from "./launch.js";
export { asRecord, asString } from "./transcript.js";

export function openCodeEnv(environment?: HarnessEnvironmentSpec) {
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: environment?.homeDir ?? environment?.env?.HOME,
    XDG_CONFIG_HOME: environment?.configDir ?? environment?.env?.XDG_CONFIG_HOME,
    XDG_DATA_HOME: environment?.dataDir ?? environment?.env?.XDG_DATA_HOME,
    XDG_STATE_HOME: environment?.stateDir ?? environment?.env?.XDG_STATE_HOME,
    XDG_CACHE_HOME: environment?.cacheDir ?? environment?.env?.XDG_CACHE_HOME,
    TMPDIR: environment?.tempDir ?? environment?.env?.TMPDIR,
  });
}
