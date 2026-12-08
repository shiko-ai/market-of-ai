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
import { ensureDir } from "@vortex-of-ai/ai-tide-core";

const CLINE_AUTH_ARTIFACTS = [
  "data/secrets.json",
  "data/auth.json",
  "data/settings/secrets.json",
  "secrets.json",
  "auth.json",
] as const;

export async function inspectClineAuthDir(clineDir: string): Promise<{ loggedIn: boolean; accountLabel?: string }> {
  const root = resolve(clineDir);
  for (const rel of CLINE_AUTH_ARTIFACTS) {
    const file = join(root, rel);
    const info = await lstat(file).catch(() => undefined);
    if (!info?.isFile()) continue;
    try {
      const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const doc = parsed as Record<string, unknown>;
      const hasToken = Boolean(
        doc.clineAccountId || doc.clineApiKey || doc.apiKey || doc.accessToken || doc.openAiApiKey || doc.token,
      );
      if (!hasToken) continue;
      const label = [doc.email, doc.userEmail, doc.accountName, doc.username]
        .find((v): v is string => typeof v === "string" && Boolean(v.trim()));
      return { loggedIn: true, ...(label ? { accountLabel: label.trim() } : {}) };
    } catch {
      continue;
    }
  }
  return { loggedIn: false };
}

export class ClineAuthController {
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
      throw invalidArgument("Expected a Cline CLI installation.");
    }
    const env = this.buildEnv(environment);
    const dir = await ensureIsolatedAuthDir(env.CLINE_DIR, this.nativeDir());
    await ensureDir(join(dir, "data", "settings"));
    await hardenSecretFiles(dir, CLINE_AUTH_ARTIFACTS);
    return this.manager.startTerminalFlow({
      dir,
      nativeDir: this.nativeDir(),
      terminalArgs: ["auth"],
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== this.targetId) {
      throw invalidArgument("Expected a Cline CLI installation.");
    }
    const env = this.buildEnv(environment);
    await clearIsolatedAuthArtifacts(env.CLINE_DIR, this.nativeDir(), CLINE_AUTH_ARTIFACTS);
    return { loggedOut: true };
  }
}
