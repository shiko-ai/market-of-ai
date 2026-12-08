import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  CliAuthManager,
  clearIsolatedAuthArtifacts,
  ensureIsolatedAuthDir,
  hardenSecretFiles,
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

export const MINIMAX_AUTH_ARTIFACTS = [
  "auth.json",
  "auth.lastgood.json",
  "local-runtime.auth.json",
  "auth",
  "cli-auth",
  "refresh",
  "credentials",
  "config.yaml",
] as const;

const MINIMAX_CREDENTIAL_FILES = [
  "auth.json",
  join("auth", "auth.json"),
  "local-runtime.auth.json",
  "auth.lastgood.json",
] as const;

const TOKEN_KEY_RE = /(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|token|secret)/i;

function hasTokenMaterial(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => hasTokenMaterial(item));
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (TOKEN_KEY_RE.test(key) && typeof entry === "string" && entry.trim().length > 0) return true;
    if (entry && typeof entry === "object" && hasTokenMaterial(entry)) return true;
  }
  return false;
}

function extractLabel(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  for (const key of ["email", "username", "account", "phone", "nickname", "name"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  for (const nestedKey of ["user", "profile", "account", "oauth"]) {
    const nested = extractLabel(obj[nestedKey]);
    if (nested) return nested;
  }
  return undefined;
}

export async function inspectMiniMaxAuthDir(dir: string): Promise<{ loggedIn: boolean; accountLabel?: string }> {
  for (const rel of MINIMAX_CREDENTIAL_FILES) {
    const file = join(dir, rel);
    const info = await stat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    if (!info?.isFile() || info.size === 0) continue;
    try {
      const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
      if (hasTokenMaterial(parsed)) {
        return { loggedIn: true, accountLabel: extractLabel(parsed) };
      }
    } catch {
      // Ignore corrupt credential files.
    }
  }
  return { loggedIn: false };
}

export class MiniMaxAuthController {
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
      throw invalidArgument("Expected a MiniMax Code installation.");
    }
    const env = this.buildEnv(environment);
    const dir = await ensureIsolatedAuthDir(env.MINIMAX_DATA_DIR, this.nativeDir());
    return this.manager.startProcessFlow({
      command: installation.entryPath,
      args: ["login", "--no-browser"],
      env: withBrowserEnv({ ...env, MINIMAX_DATA_DIR: dir, MAVIS_DATA_DIR: dir }, browserLauncherPath),
      mode: "device-code",
      parse: (output) => parseDeviceCodeOutput(output),
      onCompleted: () => hardenSecretFiles(dir, MINIMAX_AUTH_ARTIFACTS),
    });
  }

  async logout({ installation, environment }: HarnessAuthLogoutOptions): Promise<{ loggedOut: boolean }> {
    if (installation && installation.targetId !== this.targetId) {
      throw invalidArgument("Expected a MiniMax Code installation.");
    }
    const env = this.buildEnv(environment);
    const dir = await ensureIsolatedAuthDir(env.MINIMAX_DATA_DIR, this.nativeDir());
    if (installation?.entryPath) {
      await runProcess(installation.entryPath, ["logout"], {
        env: { ...env, MINIMAX_DATA_DIR: dir, MAVIS_DATA_DIR: dir },
        timeoutMs: 8_000,
      }).catch(() => undefined);
    }
    await clearIsolatedAuthArtifacts(dir, this.nativeDir(), MINIMAX_AUTH_ARTIFACTS);
    return { loggedOut: true };
  }
}
