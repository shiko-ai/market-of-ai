import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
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

const CURSOR_AUTH_ARTIFACTS = [
  ".cursor/auth.json",
  ".cursor/session.json",
  ".config/cursor/auth.json",
  ".local/share/cursor-agent/auth.json",
] as const;

export async function inspectCursorAuthHome(homeDir: string): Promise<{ loggedIn: boolean; accountLabel?: string }> {
  const root = resolve(homeDir);
  for (const rel of CURSOR_AUTH_ARTIFACTS) {
    const file = join(root, rel);
    const info = await lstat(file).catch(() => undefined);
    if (!info?.isFile()) continue;
    try {
      const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const doc = parsed as Record<string, unknown>;
      const hasToken = Boolean(doc.accessToken || doc.access_token || doc.token || doc.apiKey || doc.refreshToken);
      if (!hasToken) continue;
      const label = [doc.email, doc.username, doc.user, doc.name]
        .find((v): v is string => typeof v === "string" && Boolean(v.trim()));
      return { loggedIn: true, ...(label ? { accountLabel: label.trim() } : {}) };
    } catch {
      continue;
    }
  }
  return { loggedIn: false };
}

export class CursorCliAuthController {
  private readonly manager = new CliAuthManager();

  constructor(
    private readonly targetId: string,
    private readonly nativeHome: () => string,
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
      throw invalidArgument("Expected a Cursor Agent CLI installation.");
    }
    const env = this.buildEnv(environment);
    const home = await ensureIsolatedAuthDir(env.HOME, this.nativeHome());
    return this.manager.startProcessFlow({
      command: installation.entryPath,
      args: ["login"],
      env: withBrowserEnv({ ...env, HOME: home, NO_OPEN_BROWSER: "1" }, browserLauncherPath),
      mode: "browser",
      parse: (output) => parseBrowserAuthUrl(output),
      browserLauncherPath,
      openCapturedUrl: true,
      onCompleted: () => hardenSecretFiles(home, CURSOR_AUTH_ARTIFACTS),
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== this.targetId) {
      throw invalidArgument("Expected a Cursor Agent CLI installation.");
    }
    const env = this.buildEnv(environment);
    const home = await ensureIsolatedAuthDir(env.HOME, this.nativeHome());
    if (installation?.entryPath) {
      await runProcess(installation.entryPath, ["logout"], {
        env: { ...env, HOME: home },
        timeoutMs: 8_000,
      }).catch(() => undefined);
    }
    await clearIsolatedAuthArtifacts(home, this.nativeHome(), CURSOR_AUTH_ARTIFACTS);
    return { loggedOut: true };
  }
}
