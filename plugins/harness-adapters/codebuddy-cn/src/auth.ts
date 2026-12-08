import { join } from "node:path";
import {
  CliAuthManager,
  clearIsolatedAuthArtifacts,
  ensureIsolatedAuthDir,
  hardenSecretFiles,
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
import { CODEBUDDY_TARGET_ID, codebuddyEnv, nativeCodebuddyConfigDir } from "./shared.js";

const CODEBUDDY_AUTH_ARTIFACTS = ["auth.info", "auth.info.lock"] as const;

export class CodebuddyCnAuthController {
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
    if (!installation || installation.targetId !== CODEBUDDY_TARGET_ID) {
      throw invalidArgument("Expected a CodeBuddy Code CN installation.");
    }
    const env = codebuddyEnv(environment);
    const dir = await ensureIsolatedAuthDir(env.CODEBUDDY_CONFIG_DIR, nativeCodebuddyConfigDir());
    const authFile = join(dir, "auth.info");
    return this.manager.startAcpAuthFlow({
      command: installation.entryPath,
      args: ["--acp"],
      env: withBrowserEnv(
        {
          ...env,
          CODEBUDDY_INTERNET_ENVIRONMENT: env.CODEBUDDY_INTERNET_ENVIRONMENT || "internal",
          CODEBUDDY_CONFIG_DIR: dir,
          CODEBUDDY_AUTH_FILE_PATH: authFile,
        },
        browserLauncherPath,
      ),
      label: "CodeBuddy Code CN",
      methodId: "internal",
      authUrlNotification: "_codebuddy.ai/authUrl",
      browserLauncherPath,
      openCapturedUrl: true,
      onCompleted: () => hardenSecretFiles(dir, CODEBUDDY_AUTH_ARTIFACTS),
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== CODEBUDDY_TARGET_ID) {
      throw invalidArgument("Expected a CodeBuddy Code CN installation.");
    }
    const env = codebuddyEnv(environment);
    await clearIsolatedAuthArtifacts(env.CODEBUDDY_CONFIG_DIR, nativeCodebuddyConfigDir(), CODEBUDDY_AUTH_ARTIFACTS);
    return { loggedOut: true };
  }
}
