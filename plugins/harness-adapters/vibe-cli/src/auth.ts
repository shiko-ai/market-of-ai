import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  CliAuthManager,
  clearIsolatedAuthArtifacts,
  ensureIsolatedAuthDir,
  hardenSecretFiles,
} from "@shiko-ai/cli-auth-core";
import {
  invalidArgument,
  type HarnessAuthCancelOptions,
  type HarnessAuthEvent,
  type HarnessAuthLogoutOptions,
  type HarnessAuthStartOptions,
  type HarnessAuthStartResult,
} from "@vortex-of-ai/ai-law-contracts";

const VIBE_AUTH_ARTIFACTS = [".env", "auth.json", "credentials.json", "tokens.json"] as const;

export async function inspectVibeAuthDir(vibeHome: string): Promise<{ loggedIn: boolean; accountLabel?: string }> {
  const root = resolve(vibeHome);
  const envFile = join(root, ".env");
  const envText = await readFile(envFile, "utf8").catch(() => "");
  if (/^\s*MISTRAL_API_KEY\s*=\s*\S+/m.test(envText)) {
    return { loggedIn: true };
  }
  for (const name of ["auth.json", "credentials.json", "tokens.json"]) {
    const file = join(root, name);
    const info = await lstat(file).catch(() => undefined);
    if (!info?.isFile()) continue;
    try {
      const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const doc = parsed as Record<string, unknown>;
      if (!doc.access_token && !doc.accessToken && !doc.api_key && !doc.token) continue;
      const label = [doc.email, doc.user, doc.username]
        .find((v): v is string => typeof v === "string" && Boolean(v.trim()));
      return { loggedIn: true, ...(label ? { accountLabel: label.trim() } : {}) };
    } catch {
      continue;
    }
  }
  return { loggedIn: false };
}

export class VibeAuthController {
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

  async start({ installation, environment }: HarnessAuthStartOptions): Promise<HarnessAuthStartResult> {
    if (!installation || installation.targetId !== this.targetId) {
      throw invalidArgument("Expected a Mistral Vibe CLI installation.");
    }
    const env = this.buildEnv(environment);
    const dir = await ensureIsolatedAuthDir(env.VIBE_HOME, this.nativeDir());
    await hardenSecretFiles(dir, VIBE_AUTH_ARTIFACTS);
    return this.manager.startTerminalFlow({
      dir,
      nativeDir: this.nativeDir(),
      terminalArgs: ["--setup"],
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== this.targetId) {
      throw invalidArgument("Expected a Mistral Vibe CLI installation.");
    }
    const env = this.buildEnv(environment);
    await clearIsolatedAuthArtifacts(env.VIBE_HOME, this.nativeDir(), VIBE_AUTH_ARTIFACTS);
    return { loggedOut: true };
  }
}
