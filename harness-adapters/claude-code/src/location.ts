import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { claudeConfigDir } from "./native.js";
import { syncNativeExtensionLinks } from "@vortex-of-ai/ai-tide-core";
import { isAbsolute, join, resolve } from "node:path";
import {
  failedPrecondition,
  invalidArgument,
  type HarnessLocation,
  type HarnessLocationOptions,
  type HarnessLoginShareOptions,
  type HarnessAuthStatusResult,
  type HarnessLoginStatusOptions,
} from "@vortex-of-ai/ai-law-contracts";
import {
  buildIsolatedEnv,
  findPathExecutables,
  isExecutableFile,
  linkLoginFile,
  runProcess,
} from "@vortex-of-ai/ai-tide-core";

export const CLAUDE_TARGET_ID = "claude-code-cli" as const;

function compareSemverDesc(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

/** Find standalone `claude` CLI plus binaries bundled inside Claude Desktop on macOS. */
export async function discoverClaudeExecutables(): Promise<string[]> {
  const home = homedir();
  const candidates: string[] = [
    ...(await findPathExecutables(["claude"])),
    join(home, ".local", "bin", "claude"),
    join(home, ".claude", "local", "claude"),
  ];

  if (process.platform === "darwin") {
    const desktopRoot = join(home, "Library", "Application Support", "Claude", "claude-code");
    const versions = await readdir(desktopRoot).catch(() => []);
    for (const ver of versions.sort(compareSemverDesc)) {
      const verDir = join(desktopRoot, ver);
      candidates.push(join(verDir, "claude.app", "Contents", "MacOS", "claude"));
      candidates.push(join(verDir, "claude"));
      const subdirs = await readdir(verDir).catch(() => []);
      for (const sub of subdirs) {
        candidates.push(join(verDir, sub, "claude.app", "Contents", "MacOS", "claude"));
        candidates.push(join(verDir, sub, "claude"));
      }
    }
  }

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const candidate of candidates) {
    if (!(await isExecutableFile(candidate))) continue;
    const canonical = await realpath(candidate).catch(() => resolve(candidate));
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    unique.push(candidate);
  }
  return unique;
}

export async function claudeLocation({ installation, harnessDir, identityProfileDir }: HarnessLocationOptions): Promise<HarnessLocation> {
  if (!installation || installation.targetId !== CLAUDE_TARGET_ID) {
    throw invalidArgument("Expected a Claude Code installation.");
  }
  const home = homedir();
  const nativeDir = claudeConfigDir();
  if (identityProfileDir) {
    if (!isAbsolute(identityProfileDir) || (harnessDir !== undefined && !isAbsolute(harnessDir)))
      throw invalidArgument("Profile directories must be absolute.");
    const tempDir = join(harnessDir ?? identityProfileDir, "tmp");
    return { nativeDir, environment: { configDir: identityProfileDir, dataDir: identityProfileDir, tempDir,
      env: { HOME: home, CLAUDE_CONFIG_DIR: identityProfileDir, TMPDIR: tempDir } } };
  }
  if (harnessDir === undefined) {
    return { nativeDir, environment: { env: { HOME: home, ...(process.env.CLAUDE_CONFIG_DIR && { CLAUDE_CONFIG_DIR: nativeDir }) } } };
  }
  if (typeof harnessDir !== "string" || !isAbsolute(harnessDir)) {
    throw invalidArgument("harnessDir must be absolute.");
  }
  return {
    nativeDir,
    environment: {
      configDir: harnessDir,
      dataDir: harnessDir,
      env: {
        HOME: home,
        CLAUDE_CONFIG_DIR: harnessDir,
      },
    },
  };
}

async function pathExists(filePath: string): Promise<boolean> {
  return lstat(filePath).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
}

const nativeExtensionsFiles = ["settings.json", "plugins", "commands", "agents", "hooks", "CLAUDE.md"];

export async function shareClaudeLogin({ nativeDir, harnessDir, identityProfileDir, nativeExtensions }: HarnessLoginShareOptions): Promise<void> {
  if (typeof nativeDir !== "string" || typeof harnessDir !== "string") {
    throw invalidArgument("Expected login directories.");
  }
  if (identityProfileDir) return;
  await syncNativeExtensionLinks(nativeDir, harnessDir, nativeExtensionsFiles, nativeExtensions !== false);
  const source = join(nativeDir, ".credentials.json"), credentials = join(harnessDir, ".credentials.json");
  if (await pathExists(source)) await linkLoginFile(source, credentials);
  if (!await pathExists(credentials) && !(nativeExtensions !== false && await pathExists(join(harnessDir, "settings.json")))) {
    throw failedPrecondition("Log in with Claude before sharing credentials.", { code: "LOGIN_REQUIRED" });
  }
}

function parseJsonObject(output: string): Record<string, unknown> | null {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(output.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function claudeLoginStatus({
  installation,
  environment,
}: HarnessLoginStatusOptions): Promise<HarnessAuthStatusResult> {
  if (!environment || typeof environment !== "object") {
    throw invalidArgument("Expected a login environment.");
  }
  const env = buildIsolatedEnv(process.env, environment.env);
  if (environment.configDir) env.CLAUDE_CONFIG_DIR = environment.configDir;
  const entry = installation?.entryPath || (await findPathExecutables(["claude"], { env }))[0];
  if (!entry) return { state: "unknown" };

  const result = await runProcess(entry, ["auth", "status", "--json"], { env, timeoutMs: 6_000 });
  const { loggedIn, email, authMethod } = parseJsonObject(`${result.stdout}\n${result.stderr}`) ?? {};
  if (typeof loggedIn !== "boolean") return { state: "unknown" };
  return {
    state: loggedIn ? "logged-in" : "logged-out",
    ...(typeof email === "string" ? { accountLabel: email } : {}),
    ...(loggedIn && authMethod === "claude.ai" ? { method: "browser" } : {}),
  };
}
