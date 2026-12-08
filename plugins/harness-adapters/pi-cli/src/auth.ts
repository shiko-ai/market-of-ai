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

const PI_AUTH_ARTIFACTS = ["auth.json", "auth.json.lock"] as const;

export async function inspectPiAuthDir(agentDir: string): Promise<{ loggedIn: boolean; accountLabel?: string }> {
  const file = join(resolve(agentDir), "auth.json");
  const info = await lstat(file).catch(() => undefined);
  if (!info?.isFile()) return { loggedIn: false };
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { loggedIn: false };
    const entries = Object.entries(parsed as Record<string, unknown>).filter(([, v]) => {
      if (typeof v === "string") return v.trim().length > 0;
      return Boolean(v && typeof v === "object" && Object.keys(v as Record<string, unknown>).length > 0);
    });
    if (!entries.length) return { loggedIn: false };
    return { loggedIn: true, accountLabel: entries.map(([k]) => k).slice(0, 3).join(", ") };
  } catch {
    return { loggedIn: false };
  }
}

export class PiAuthController {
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
      throw invalidArgument("Expected a Pi Coding Agent installation.");
    }
    const env = this.buildEnv(environment);
    const dir = await ensureIsolatedAuthDir(env.PI_CODING_AGENT_DIR, this.nativeDir());
    await hardenSecretFiles(dir, PI_AUTH_ARTIFACTS);
    return this.manager.startTerminalFlow({
      dir,
      nativeDir: this.nativeDir(),
      terminalArgs: ["--agent-dir", dir],
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== this.targetId) {
      throw invalidArgument("Expected a Pi Coding Agent installation.");
    }
    const env = this.buildEnv(environment);
    await clearIsolatedAuthArtifacts(env.PI_CODING_AGENT_DIR, this.nativeDir(), PI_AUTH_ARTIFACTS);
    return { loggedOut: true };
  }
}
