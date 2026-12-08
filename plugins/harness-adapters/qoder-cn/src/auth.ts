import { resolve } from "node:path";
import {
  CliAuthManager,
  clearIsolatedAuthArtifacts,
  ensureIsolatedAuthDir,
  hardenSecretFiles,
  parseBrowserAuthUrl,
} from "@shiko-ai/cli-auth-core";
import {
  invalidArgument,
  type HarnessAuthCancelOptions,
  type HarnessAuthEvent,
  type HarnessAuthLogoutOptions,
  type HarnessAuthStartOptions,
  type HarnessAuthStartResult,
  type HarnessLoginStatus,
} from "@vortex-of-ai/ai-law-contracts";
import { runProcess } from "@vortex-of-ai/ai-tide-core";

const QODER_AUTH_ARTIFACTS = [".auth"] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export async function queryQoderCnLoginStatus(
  entryPath: string,
  configDir: string,
  env: Record<string, string>,
): Promise<HarnessLoginStatus> {
  const result = await runProcess(resolve(entryPath), ["--config-dir", configDir, "status", "-o", "json"], {
    cwd: env.HOME,
    env,
    timeoutMs: 5_000,
  }).catch(() => undefined);
  if (!result || result.timedOut) return { state: "unknown" };
  try {
    const start = result.stdout.indexOf("{");
    const parsed = start >= 0 ? asRecord(JSON.parse(result.stdout.slice(start))) : null;
    if (!parsed) return { state: "unknown" };
    if (parsed.logged_in === true) {
      const user = asRecord(parsed.user);
      const accountLabel =
        asString(parsed.email) ??
        asString(parsed.username) ??
        asString(parsed.name) ??
        asString(user?.email) ??
        asString(user?.name) ??
        asString(parsed.principal_id);
      return { state: "logged-in", ...(accountLabel ? { accountLabel } : {}) };
    }
    if (parsed.logged_in === false) return { state: "logged-out" };
  } catch {
    return { state: "unknown" };
  }
  return { state: "unknown" };
}

export class QoderCnAuthController {
  private readonly manager = new CliAuthManager();

  constructor(
    private readonly targetId: string,
    private readonly configDirEnv: string,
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
      throw invalidArgument("Expected a Qoder CLI CN installation.");
    }
    const env = this.buildEnv(environment);
    const dir = await ensureIsolatedAuthDir(env[this.configDirEnv], this.nativeDir());
    return this.manager.startProcessFlow({
      command: resolve(installation.entryPath),
      args: ["--config-dir", dir, "login"],
      env: { ...env, [this.configDirEnv]: dir },
      mode: "browser",
      parse: (output) => parseBrowserAuthUrl(output),
      browserLauncherPath,
      openCapturedUrl: true,
      onCompleted: () => hardenSecretFiles(dir, QODER_AUTH_ARTIFACTS),
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== this.targetId) {
      throw invalidArgument("Expected a Qoder CLI CN installation.");
    }
    const env = this.buildEnv(environment);
    await clearIsolatedAuthArtifacts(env[this.configDirEnv], this.nativeDir(), QODER_AUTH_ARTIFACTS);
    return { loggedOut: true };
  }
}
