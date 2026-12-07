import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { HarnessAuthLogoutOptions, HarnessAuthStartOptions } from "@vortex-of-ai/ai-law-contracts";
import { ensureDir } from "@vortex-of-ai/ai-tide-core";
import { isolatedAuthDirectory } from "@vortex-of-ai/ai-tide-core/adapter";
import { openCodeLogoutMarker, withAccountAuthLock } from "./account-auth.js";

const nativeData = () => join(homedir(), ".local", "share");

export async function startOpenCodeAuth({ environment }: HarnessAuthStartOptions) {
  const account = dirname(await isolatedAuthDirectory(environment.dataDir, nativeData()));
  await withAccountAuthLock(account, () => rm(openCodeLogoutMarker(account), { force: true }));
  return { flowId: randomUUID(), kind: "terminal" as const };
}

export async function logoutOpenCode({ environment }: HarnessAuthLogoutOptions) {
  const dataDir = await isolatedAuthDirectory(environment.dataDir, nativeData());
  const account = dirname(dataDir), marker = openCodeLogoutMarker(account);
  await withAccountAuthLock(account, async () => {
    await ensureDir(dirname(marker));
    await rm(join(dataDir, "opencode", "auth.json"), { force: true });
    await writeFile(marker, "", { mode: 0o600 });
  });
  return { loggedOut: true };
}
