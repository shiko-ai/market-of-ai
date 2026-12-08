import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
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

const AGY_LOGIN_ARGS = ["acp", "--login", "--gemini-dir", ".gemini", "--app-data-dir", "antigravity-cli"] as const;
const AGY_AUTH_ARTIFACTS = [
  ".gemini/antigravity-cli",
  ".gemini/config",
  ".gemini/oauth_creds.json",
  ".gemini/google_accounts.json",
] as const;
const AUTH_FILE_HINT_RE = /(?:token|auth|cred|account|oauth|session)/i;

async function hasNonEmptyFile(path: string): Promise<boolean> {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  return Boolean(info?.isFile() && info.size > 0);
}

async function scanAuthDir(dir: string, depth = 0): Promise<boolean> {
  if (depth > 3) return false;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isFile() && AUTH_FILE_HINT_RE.test(entry.name)) {
      if (await hasNonEmptyFile(full)) return true;
    } else if (entry.isDirectory()) {
      if (await scanAuthDir(full, depth + 1)) return true;
    }
  }
  return false;
}

export async function hasIsolatedAntigravityCredentials(homeDir: string): Promise<boolean> {
  if (await hasNonEmptyFile(join(homeDir, ".gemini", "oauth_creds.json"))) return true;
  if (await hasNonEmptyFile(join(homeDir, ".gemini", "google_accounts.json"))) return true;
  if (await scanAuthDir(join(homeDir, ".gemini", "antigravity-cli"))) return true;
  if (await scanAuthDir(join(homeDir, ".gemini", "config"))) return true;
  return false;
}

export class AntigravityAuthController {
  private readonly manager = new CliAuthManager();

  constructor(
    private readonly targetId: string,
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
      throw invalidArgument("Expected an Antigravity CLI installation.");
    }
    const env = this.buildEnv(environment);
    const dir = await ensureIsolatedAuthDir(env.HOME, homedir());
    return this.manager.startTerminalFlow({
      dir,
      nativeDir: homedir(),
      terminalArgs: [...AGY_LOGIN_ARGS],
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== this.targetId) {
      throw invalidArgument("Expected an Antigravity CLI installation.");
    }
    const env = this.buildEnv(environment);
    await clearIsolatedAuthArtifacts(resolve(env.HOME), homedir(), AGY_AUTH_ARTIFACTS);
    return { loggedOut: true };
  }
}
