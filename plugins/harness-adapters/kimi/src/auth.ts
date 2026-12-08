import {
  CliAuthManager,
  clearIsolatedAuthArtifacts,
  ensureIsolatedAuthDir,
  hardenSecretFiles,
  parseDeviceCodeOutput,
  withBrowserEnv,
} from "@shiko-ai/cli-auth-core";
import {
  failedPrecondition,
  invalidArgument,
  type HarnessAuthCancelOptions,
  type HarnessAuthEvent,
  type HarnessAuthLogoutOptions,
  type HarnessAuthStartOptions,
  type HarnessAuthStartResult,
} from "@vortex-of-ai/ai-law-contracts";
import { isKimiDaimonEntry, KIMI_TARGET_ID, kimiEnv, nativeKimiDir, resolveKimiEntryPath } from "./shared.js";

const KIMI_AUTH_ARTIFACTS = ["credentials/kimi-code.json", "credentials", "oauth", "config.toml", "region"] as const;

export class KimiAuthController {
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
    if (!installation || installation.targetId !== KIMI_TARGET_ID) {
      throw invalidArgument("Expected a Kimi installation.");
    }
    const entry = resolveKimiEntryPath(installation.entryPath);
    if (isKimiDaimonEntry(entry)) {
      throw failedPrecondition("Managed account login requires Kimi Code CLI.", { code: "LOGIN_FAILED" });
    }
    const env = kimiEnv(entry, environment);
    const dir = await ensureIsolatedAuthDir(env.KIMI_SHARE_DIR, nativeKimiDir(entry));
    return this.manager.startProcessFlow({
      command: entry,
      args: ["login"],
      env: withBrowserEnv({ ...env, KIMI_SHARE_DIR: dir, KIMI_CODE_HOME: dir }, browserLauncherPath),
      mode: "device-code",
      parse: (output) => parseDeviceCodeOutput(output),
      onCompleted: () => hardenSecretFiles(dir, KIMI_AUTH_ARTIFACTS),
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== KIMI_TARGET_ID) {
      throw invalidArgument("Expected a Kimi installation.");
    }
    const entry = installation ? resolveKimiEntryPath(installation.entryPath) : "kimi";
    if (installation && isKimiDaimonEntry(entry)) {
      throw failedPrecondition("Managed account logout requires Kimi Code CLI.", { code: "LOGIN_FAILED" });
    }
    const env = kimiEnv(entry, environment);
    await clearIsolatedAuthArtifacts(env.KIMI_SHARE_DIR, nativeKimiDir(entry), KIMI_AUTH_ARTIFACTS);
    return { loggedOut: true };
  }
}
