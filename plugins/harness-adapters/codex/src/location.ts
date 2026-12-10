import { homedir } from "node:os";
import { accessSync, constants, statSync, type Stats } from "node:fs";
import { lstat, open, realpath, symlink } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { failedPrecondition, invalidArgument, type HarnessLocation, type HarnessLocationOptions, type HarnessLoginShareOptions,
  type HarnessLoginStatus, type HarnessLoginStatusOptions } from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, findPathExecutables, isExecutableFile, runProcess } from "@vortex-of-ai/ai-tide-core";
import { commonCliExtraDirs, linkLoginFile } from "@vortex-of-ai/ai-tide-core/adapter";
import { codexConfigDir } from "./native.js";

export const CODEX_TARGET_ID = "codex-cli" as const;

export const CODEX_APP_ENTRY_RELS = [
  "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  "Contents/Resources/codex",
] as const;

export async function discoverCodexExecutables(options: { desktopPaths?: string[] } = {}): Promise<string[]> {
  const desktopPaths = options.desktopPaths ?? (process.platform === "darwin" ? [
    join("/Applications/ChatGPT.app", CODEX_APP_ENTRY_RELS[0]),
    ...CODEX_APP_ENTRY_RELS.map(entry => join("/Applications/Codex.app", entry)),
    join(homedir(), "Applications", "ChatGPT.app", CODEX_APP_ENTRY_RELS[0]),
  ] : []);
  const extraDirs = commonCliExtraDirs();
  const candidates = [
    ...(process.platform === "win32" ? [] : (process.env.PATH ?? "").split(delimiter).filter(Boolean).map(dir => resolve(dir, "codex"))),
    ...(process.platform === "win32" ? [] : extraDirs.map(dir => resolve(dir, "codex"))),
    ...(await findPathExecutables(["codex"])),
    ...desktopPaths,
  ];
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

export function resolveCodexEntryPath(entryPath: string): string {
  const target = resolve(entryPath);
  if (target.toLowerCase().endsWith(".app")) {
    for (const rel of CODEX_APP_ENTRY_RELS) {
      const bundled = join(target, rel);
      try {
        if (!statSync(bundled).isFile()) continue;
        accessSync(bundled, constants.X_OK);
        return bundled;
      } catch { /* Try the next bundle layout. */ }
    }
  }
  return target;
}

export async function codexLocation({ installation, harnessDir, isolatedConfig, identityProfileDir, nativeExtensions }: HarnessLocationOptions): Promise<HarnessLocation> {
  if (!installation || installation.targetId !== CODEX_TARGET_ID) throw invalidArgument("Expected a Codex installation.");
  const home = homedir(), nativeDir = codexConfigDir();
  const nativeEnv = { HOME: home, ...(process.env.CODEX_HOME && { CODEX_HOME: nativeDir }),
    ...(process.env.CODEX_SQLITE_HOME && { CODEX_SQLITE_HOME: resolve(process.env.CODEX_SQLITE_HOME) }) };
  harnessDir ??= identityProfileDir;
  if (harnessDir === undefined) return { nativeDir, environment: { env: nativeEnv } };
  if (typeof harnessDir !== "string" || !isAbsolute(harnessDir)) throw invalidArgument("harnessDir must be absolute.");
  if (isolatedConfig || identityProfileDir || nativeExtensions === false) {
    return {
      nativeDir,
      environment: {
        configDir: harnessDir,
        dataDir: harnessDir,
        tempDir: join(harnessDir, "tmp"),
        ...(identityProfileDir && resolve(harnessDir) !== resolve(identityProfileDir) && { accountDir: identityProfileDir }),
        env: { HOME: home, CODEX_HOME: harnessDir, TMPDIR: join(harnessDir, "tmp") },
      },
    };
  }
  return {
    nativeDir,
    environment: {
      tempDir: join(harnessDir, "tmp"),
      env: { ...nativeEnv, TMPDIR: join(harnessDir, "tmp") },
    },
  };
}
async function present(path: string, accept: (info: Stats) => boolean = () => true): Promise<boolean> {
  try { return accept(await lstat(path)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
export const FILE_AUTH = 'cli_auth_credentials_store="file"';

export async function shareCodexLogin({ nativeDir, harnessDir, identityProfileDir }: HarnessLoginShareOptions): Promise<void> {
  if (typeof nativeDir !== "string" || typeof harnessDir !== "string") throw invalidArgument("Expected login directories.");
  if (identityProfileDir) {
    const source = join(identityProfileDir, "auth.json");
    if (!(await present(source, info => info.isFile())))
      throw failedPrecondition("Log in with the managed Codex account.", { code: "LOGIN_REQUIRED", loginMode: "account", engineName: "Codex" });
    if (resolve(identityProfileDir) === resolve(harnessDir)) return;
    const lock = join(identityProfileDir, "auth.lock");
    await (await open(lock, "a", 0o600)).close();
    await linkLoginFile(source, join(harnessDir, "auth.json"), { replaceSymlink: true });
    await linkLoginFile(lock, join(harnessDir, "auth.lock"), { replaceSymlink: true });
    return;
  }
  if (resolve(nativeDir) === resolve(harnessDir)) return;
  const auth = join(harnessDir, "auth.json"), native = join(nativeDir, "auth.json");
  // A member that logged in on its own keeps that login, and the native folder is left alone.
  if (await present(auth, (info) => !info.isSymbolicLink())) return;
  await linkLoginFile(native, auth);
  // Shared earlier but logged out natively since: login status reports it, there is no lock to share.
  if (!(await present(native))) return;
  // Share the CLI's refresh-commit lock as well as the credential document.
  const lock = join(nativeDir, "auth.lock");
  if (await present(lock)) await linkLoginFile(lock, join(harnessDir, "auth.lock"));
  else await symlink(lock, join(harnessDir, "auth.lock"), "file").catch(error => {
    if (error.code !== "EEXIST") throw error;
  });
}
export async function codexLoginStatus({ installation, environment }: HarnessLoginStatusOptions): Promise<HarnessLoginStatus> {
  if (!environment || typeof environment !== "object") throw invalidArgument("Expected a login environment.");
  const env = buildIsolatedEnv(process.env, environment.env);
  if (environment.configDir) {
    if (!(await present(environment.configDir))) return { state: "logged-out" };
    env.CODEX_HOME = environment.configDir;
  }
  const rawEntry = installation?.entryPath || (await findPathExecutables(["codex"], { env, extraDirs: commonCliExtraDirs() }))[0];
  const entry = rawEntry ? resolveCodexEntryPath(rawEntry) : undefined;
  if (!entry) return { state: "unknown" };
  const result = await runProcess(entry, [...(environment.configDir ? ["-c", FILE_AUTH] : []), "login", "status"], { env, timeoutMs: 4_000 });
  const output = result.stdout + "\n" + result.stderr;
  if (result.code === 0 && /\bLogged in\b/i.test(output)) return { state: "logged-in" };
  if (result.code === 1 && /\bNot logged in\b/i.test(output)) return { state: "logged-out" };
  return { state: "unknown" };
}
