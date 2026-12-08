import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  CliAuthManager,
  clearIsolatedAuthArtifacts,
  ensureIsolatedAuthDir,
  hardenSecretFiles,
  parseBrowserAuthUrl,
  parseDeviceCodeOutput,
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
import { runProcess } from "@vortex-of-ai/ai-tide-core";

const OPENHANDS_AUTH_ARTIFACTS = ["auth.json", "cloud_auth.json", "token.json", "agent_settings.json"] as const;

export async function inspectOpenHandsAuthDir(persistenceDir: string): Promise<{ loggedIn: boolean; accountLabel?: string }> {
  const root = resolve(persistenceDir);
  for (const name of OPENHANDS_AUTH_ARTIFACTS) {
    const file = join(root, name);
    const info = await lstat(file).catch(() => undefined);
    if (!info?.isFile()) continue;
    try {
      const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const doc = parsed as Record<string, unknown>;
      const llm = doc.llm && typeof doc.llm === "object" ? (doc.llm as Record<string, unknown>) : undefined;
      const hasToken = Boolean(doc.access_token || doc.accessToken || doc.token || doc.api_key || llm?.api_key);
      if (!hasToken) continue;
      const label = [doc.email, doc.username, doc.user]
        .find((v): v is string => typeof v === "string" && Boolean(v.trim()));
      return { loggedIn: true, ...(label ? { accountLabel: label.trim() } : {}) };
    } catch {
      continue;
    }
  }
  return { loggedIn: false };
}

export class OpenHandsAuthController {
  private readonly manager = new CliAuthManager();

  constructor(
    private readonly targetId: string,
    private readonly nativeDir: () => string,
    private readonly buildEnv: (environment?: HarnessAuthStartOptions["environment"]) => Record<string, string>,
  ) {}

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
    if (!installation || installation.targetId !== this.targetId) {
      throw invalidArgument("Expected an OpenHands CLI installation.");
    }
    const env = this.buildEnv(environment);
    const dir = await ensureIsolatedAuthDir(env.OPENHANDS_PERSISTENCE_DIR, this.nativeDir());
    return this.manager.startProcessFlow({
      command: installation.entryPath,
      args: ["login"],
      env: withBrowserEnv({ ...env, OPENHANDS_PERSISTENCE_DIR: dir }, browserLauncherPath),
      mode: "device-code",
      parse: (output) => parseDeviceCodeOutput(output) ?? parseBrowserAuthUrl(output),
      browserLauncherPath,
      openCapturedUrl: true,
      onCompleted: () => hardenSecretFiles(dir, OPENHANDS_AUTH_ARTIFACTS),
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== this.targetId) {
      throw invalidArgument("Expected an OpenHands CLI installation.");
    }
    const env = this.buildEnv(environment);
    const dir = await ensureIsolatedAuthDir(env.OPENHANDS_PERSISTENCE_DIR, this.nativeDir());
    if (installation?.entryPath) {
      await runProcess(installation.entryPath, ["logout"], {
        env: { ...env, OPENHANDS_PERSISTENCE_DIR: dir },
        timeoutMs: 8_000,
      }).catch(() => undefined);
    }
    await clearIsolatedAuthArtifacts(dir, this.nativeDir(), OPENHANDS_AUTH_ARTIFACTS);
    return { loggedOut: true };
  }
}
