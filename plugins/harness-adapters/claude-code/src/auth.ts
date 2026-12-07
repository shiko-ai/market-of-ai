import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { failedPrecondition, type HarnessAuthStartOptions, type HarnessAuthLogoutOptions } from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, runProcess } from "@vortex-of-ai/ai-tide-core";
import { AuthProcesses, isolatedAuthDirectory } from "@vortex-of-ai/ai-tide-core/adapter";

export class ClaudeAuth extends AuthProcesses {
  async login({ installation, environment, browserLauncherPath }: HarnessAuthStartOptions) {
    const config = await isolatedAuthDirectory(environment.configDir, join(homedir(), ".claude"));
    const env = buildIsolatedEnv(process.env, {
      HOME: homedir(), CLAUDE_CONFIG_DIR: config, BROWSER: browserLauncherPath, TMPDIR: environment.tempDir,
    });
    return this.start(installation.entryPath, ["auth", "login", "--claudeai"], env);
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions) {
    const config = await isolatedAuthDirectory(environment.configDir, join(homedir(), ".claude"));
    if (!installation) throw failedPrecondition("Claude Code installation is unavailable.");
    const env = buildIsolatedEnv(process.env, { HOME: homedir(), CLAUDE_CONFIG_DIR: config, TMPDIR: environment.tempDir });
    const result = await runProcess(installation.entryPath, ["auth", "logout"], { env });
    await rm(join(config, ".credentials.json"), { force: true });
    if (result.code !== 0) throw failedPrecondition("Could not clear the isolated Claude login.", { code: "LOGOUT_FAILED" });
    return { loggedOut: true };
  }
}
