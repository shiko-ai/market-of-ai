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

const GEMINI_AUTH_ARTIFACTS = [
  ".gemini/oauth_creds.json",
  ".gemini/oauth_creds.json.lock",
  ".gemini/google_accounts.json",
  ".gemini/mcp-oauth-tokens.json",
  ".gemini/.env",
] as const;

async function readJsonFile(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export async function inspectGeminiAuthHome(cliHome: string): Promise<{ loggedIn: boolean; accountLabel?: string }> {
  const geminiDir = join(resolve(cliHome), ".gemini");
  const oauth = await readJsonFile(join(geminiDir, "oauth_creds.json"));
  const accounts = await readJsonFile(join(geminiDir, "google_accounts.json"));
  const activeEmail = typeof accounts?.active === "string" && accounts.active.trim() ? accounts.active.trim() : undefined;
  const hasToken = Boolean(
    (typeof oauth?.access_token === "string" && oauth.access_token.trim()) ||
    (typeof oauth?.refresh_token === "string" && oauth.refresh_token.trim()),
  );
  if (hasToken) return { loggedIn: true, ...(activeEmail ? { accountLabel: activeEmail } : {}) };
  const oauthExists = await lstat(join(geminiDir, "oauth_creds.json")).then(s => s.isFile() && s.size > 2).catch(() => false);
  return { loggedIn: oauthExists, ...(oauthExists && activeEmail ? { accountLabel: activeEmail } : {}) };
}

export class GeminiAuthController {
  private readonly manager = new CliAuthManager();

  constructor(
    private readonly targetId: string,
    private readonly nativeCliHome: () => string,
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
      throw invalidArgument("Expected a Gemini CLI installation.");
    }
    const env = this.buildEnv(environment);
    const cliHome = await ensureIsolatedAuthDir(env.GEMINI_CLI_HOME, this.nativeCliHome());
    await ensureDir(join(cliHome, ".gemini"));
    await hardenSecretFiles(cliHome, GEMINI_AUTH_ARTIFACTS);
    return this.manager.startTerminalFlow({
      dir: cliHome,
      nativeDir: this.nativeCliHome(),
      terminalArgs: [],
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== this.targetId) {
      throw invalidArgument("Expected a Gemini CLI installation.");
    }
    const env = this.buildEnv(environment);
    await clearIsolatedAuthArtifacts(env.GEMINI_CLI_HOME, this.nativeCliHome(), GEMINI_AUTH_ARTIFACTS);
    return { loggedOut: true };
  }
}
