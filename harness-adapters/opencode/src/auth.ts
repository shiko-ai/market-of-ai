import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HarnessAuthLogoutOptions, HarnessAuthStartOptions } from "@vortex-of-ai/ai-law-contracts";
import { isolatedAuthDirectory } from "@vortex-of-ai/ai-tide-core/adapter";

const nativeData = () => join(homedir(), ".local", "share");

export async function startOpenCodeAuth({ environment }: HarnessAuthStartOptions) {
  await isolatedAuthDirectory(environment.dataDir, nativeData());
  return { flowId: randomUUID(), kind: "terminal" as const };
}

export async function logoutOpenCode({ environment }: HarnessAuthLogoutOptions) {
  const dataDir = await isolatedAuthDirectory(environment.dataDir, nativeData());
  await rm(join(dataDir, "opencode", "auth.json"), { force: true });
  return { loggedOut: true };
}
