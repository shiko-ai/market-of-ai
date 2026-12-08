import { lstat, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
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
import { runProcess } from "@vortex-of-ai/ai-tide-core";

const AMP_AUTH_ARTIFACTS = [
  "amp/secrets.json",
  "amp/auth.json",
  "secrets.json",
  "auth.json",
] as const;

export async function inspectAmpDataDir(dataDir: string): Promise<{ loggedIn: boolean; accountLabel?: string }> {
  const root = resolve(dataDir);
  for (const rel of AMP_AUTH_ARTIFACTS) {
    const file = join(root, rel);
    const info = await lstat(file).catch(() => undefined);
    if (!info?.isFile()) continue;
    try {
      const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const doc = parsed as Record<string, unknown>;
      const hasSecret = Object.entries(doc).some(([k, v]) =>
        (k.startsWith("apiKey") || k === "apiKey" || k === "token" || k === "accessToken" || k === "access_token") &&
        typeof v === "string" &&
        v.trim().length > 0,
      );
      if (!hasSecret) continue;
      const label = [doc.email, doc.username, doc.user]
        .find((v): v is string => typeof v === "string" && Boolean(v.trim()));
      return { loggedIn: true, ...(label ? { accountLabel: label.trim() } : {}) };
    } catch {
      continue;
    }
  }
  return { loggedIn: false };
}

export class AmpAuthController {
  private readonly manager = new CliAuthManager();

  constructor(
    private readonly targetId: string,
    private readonly nativeDataDir: () => string,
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
      throw invalidArgument("Expected an Amp CLI installation.");
    }
    const env = this.buildEnv(environment);
    const dataDir = await ensureIsolatedAuthDir(env.XDG_DATA_HOME, this.nativeDataDir());
    return this.manager.startProcessFlow({
      command: installation.entryPath,
      args: ["login"],
      env: withBrowserEnv({ ...env, XDG_DATA_HOME: dataDir }, browserLauncherPath),
      mode: "browser",
      parse: (output) => parseBrowserAuthUrl(output),
      browserLauncherPath,
      openCapturedUrl: true,
      onCompleted: () => hardenSecretFiles(dataDir, AMP_AUTH_ARTIFACTS),
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== this.targetId) {
      throw invalidArgument("Expected an Amp CLI installation.");
    }
    const env = this.buildEnv(environment);
    const rawDataDir = env.XDG_DATA_HOME;
    const exists = rawDataDir ? Boolean(await lstat(rawDataDir).catch(() => undefined)) : false;
    if (!exists && rawDataDir) {
      await ensureIsolatedAuthDir(dirname(rawDataDir), this.nativeDataDir());
      return { loggedOut: true };
    }
    const dataDir = await ensureIsolatedAuthDir(rawDataDir, this.nativeDataDir());
    if (installation?.entryPath) {
      await runProcess(installation.entryPath, ["logout"], {
        env: { ...env, XDG_DATA_HOME: dataDir },
        timeoutMs: 8_000,
      }).catch(() => undefined);
    }
    await clearIsolatedAuthArtifacts(dataDir, this.nativeDataDir(), AMP_AUTH_ARTIFACTS);
    return { loggedOut: true };
  }
}
