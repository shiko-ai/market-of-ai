import { stripVTControlCharacters } from "node:util";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { failedPrecondition, type HarnessAuthStartOptions, type HarnessAuthLogoutOptions } from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, runProcess } from "@vortex-of-ai/ai-tide-core";
import { AuthProcesses, isolatedAuthDirectory } from "@vortex-of-ai/ai-tide-core/adapter";
import { FILE_AUTH } from "./location.js";

export class CodexAuth extends AuthProcesses {
  async login({ installation, environment }: HarnessAuthStartOptions) {
    const home = await isolatedAuthDirectory(environment.configDir, join(homedir(), ".codex"));
    const env = buildIsolatedEnv(process.env, { HOME: homedir(), CODEX_HOME: home, TMPDIR: environment.tempDir });
    return this.start(installation.entryPath, ["-c", FILE_AUTH, "login", "--device-auth"], env, raw => {
      const output = stripVTControlCharacters(raw);
      const url = output.match(/https:\/\/[^\s<>"']+/g)?.find(value => value.includes("/device"));
      const code = /\b[A-Z0-9]{3,6}-[A-Z0-9]{3,6}\b/.exec(output)?.[0];
      return url && code ? { kind: "device-code", verificationUri: url, userCode: code } : undefined;
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions) {
    const home = await isolatedAuthDirectory(environment.configDir, join(homedir(), ".codex"));
    if (!installation) throw failedPrecondition("Codex installation is unavailable.");
    const env = buildIsolatedEnv(process.env, { HOME: homedir(), CODEX_HOME: home, TMPDIR: environment.tempDir });
    await runProcess(installation.entryPath, ["-c", FILE_AUTH, "logout"], { env });
    await Promise.all(["auth.json", "auth.lock"].map(name => rm(join(home, name), { force: true })));
    return { loggedOut: true };
  }
}
