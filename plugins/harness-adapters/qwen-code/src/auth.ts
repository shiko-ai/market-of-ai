import { join } from "node:path";
import {
  CliAuthManager,
  clearIsolatedAuthArtifacts,
  ensureIsolatedAuthDir,
} from "@shiko-ai/cli-auth-core";
import {
  invalidArgument,
  type HarnessAuthCancelOptions,
  type HarnessAuthEvent,
  type HarnessAuthLogoutOptions,
  type HarnessAuthStartOptions,
  type HarnessAuthStartResult,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir } from "@vortex-of-ai/ai-tide-core";
import { stripQwenAuthSettings } from "./location.js";
import { nativeQwenHome, QWEN_CODE_TARGET_ID, qwenEnv } from "./shared.js";

const QWEN_AUTH_ARTIFACTS = [
  "subscription_credentials.json",
  "subscription_credentials.json.lock",
  "oauth_creds.json",
  "oauth_creds.json.lock",
  "google_accounts.json",
  ".env",
] as const;

export class QwenAuthController {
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

  async start({ installation, environment }: HarnessAuthStartOptions): Promise<HarnessAuthStartResult> {
    if (!installation || installation.targetId !== QWEN_CODE_TARGET_ID) {
      throw invalidArgument("Expected a Qwen Code installation.");
    }
    const env = qwenEnv(environment);
    const dir = await ensureIsolatedAuthDir(env.QWEN_HOME, nativeQwenHome());
    await ensureDir(env.HOME || join(dir, "home"));
    if (env.QWEN_RUNTIME_DIR) await ensureDir(env.QWEN_RUNTIME_DIR);
    return this.manager.startTerminalFlow({
      dir,
      nativeDir: nativeQwenHome(),
      terminalArgs: [],
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== QWEN_CODE_TARGET_ID) {
      throw invalidArgument("Expected a Qwen Code installation.");
    }
    const env = qwenEnv(environment);
    const dir = await clearIsolatedAuthArtifacts(env.QWEN_HOME, nativeQwenHome(), QWEN_AUTH_ARTIFACTS);
    await stripQwenAuthSettings(dir);
    return { loggedOut: true };
  }
}
