import { join } from "node:path";
import {
  CliAuthManager,
  clearIsolatedAuthArtifacts,
  ensureIsolatedAuthDir,
  hardenSecretFiles,
  parseBrowserAuthUrl,
  withBrowserEnv,
} from "@shiko-ai/cli-auth-core";
import {
  invalidArgument,
  type HarnessAuthCancelOptions,
  type HarnessAuthEvent,
  type HarnessAuthLogoutOptions,
  type HarnessAuthStartOptions,
  type HarnessAuthStartResult,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, runProcess } from "@vortex-of-ai/ai-tide-core";
import { nativeTraeHome, TRAE_TARGET_ID, traeEnv } from "./shared.js";

const TRAE_FILE_STORE_FLAG = 'cli_auth_credentials_store="file"';
const TRAE_AUTH_ARTIFACTS = ["cli/auth.json", "cli/auth.lock", "auth.json", "auth.lock"] as const;

export class TraeAuthController {
  private readonly manager = new CliAuthManager();

  onEvent(listener: (event: HarnessAuthEvent) => void): () => void {
    return this.manager.onEvent(listener);
  }

  cancel(options: HarnessAuthCancelOptions): Promise<{ cancelled: boolean }> {
    return this.manager.cancel(options);
  }

  dispose(): Promise<void> {
    return this.manager.dispose();
  }

  async start({ installation, environment, browserLauncherPath }: HarnessAuthStartOptions): Promise<HarnessAuthStartResult> {
    if (!installation || installation.targetId !== TRAE_TARGET_ID) {
      throw invalidArgument("Expected a Trae CLI installation.");
    }
    const env = traeEnv(environment);
    const dir = await ensureIsolatedAuthDir(env.TRAE_HOME, nativeTraeHome());
    const cliHome = join(dir, "cli");
    await ensureDir(cliHome);
    return this.manager.startProcessFlow({
      command: installation.entryPath,
      args: ["-c", TRAE_FILE_STORE_FLAG, "login"],
      env: withBrowserEnv({ ...env, TRAE_HOME: dir, TRAECLI_HOME: cliHome }, browserLauncherPath),
      mode: "browser",
      parse: (output) => parseBrowserAuthUrl(output),
      browserLauncherPath,
      openCapturedUrl: false,
      onCompleted: () => hardenSecretFiles(dir, TRAE_AUTH_ARTIFACTS),
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== TRAE_TARGET_ID) {
      throw invalidArgument("Expected a Trae CLI installation.");
    }
    const env = traeEnv(environment);
    const dir = await ensureIsolatedAuthDir(env.TRAE_HOME, nativeTraeHome());
    const cliHome = join(dir, "cli");
    if (installation?.entryPath) {
      await runProcess(installation.entryPath, ["-c", TRAE_FILE_STORE_FLAG, "logout"], {
        env: { ...env, TRAE_HOME: dir, TRAECLI_HOME: cliHome },
        timeoutMs: 8_000,
      }).catch(() => undefined);
    }
    await clearIsolatedAuthArtifacts(dir, nativeTraeHome(), TRAE_AUTH_ARTIFACTS);
    return { loggedOut: true };
  }
}
