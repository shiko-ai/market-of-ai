import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isVortexError, notFound, unavailable, type HarnessEnvironmentSpec } from "@vortex-of-ai/ai-law-contracts";
import { isPathWithin, JsonRpcPeer, LineTransport, spawnOwned, stopOwned } from "@vortex-of-ai/ai-tide-core";
import { checkNativeSessionId } from "@vortex-of-ai/ai-tide-core/adapter";

export async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isDirectory() === true;
}

export async function hasTraeRollouts(home: string): Promise<boolean> {
  return await isDirectory(join(home, "sessions")) || await isDirectory(join(home, "archived_sessions"));
}

export async function traeArchiveHomes(env: Record<string, string>): Promise<string[]> {
  const home = resolve(env.TRAE_HOME || join(env.HOME || homedir(), ".trae"));
  const current = resolve(env.TRAECLI_HOME || join(home, "cli"));
  // One older adapter used TRAE_HOME itself as the CLI store. An explicit separate
  // CLI profile is its own boundary and must never enumerate the neighbouring store.
  if (current !== join(home, "cli") || !(await hasTraeRollouts(home))) return [current];
  return await hasTraeRollouts(current) ? [current, home] : [home];
}

export async function validTraeRollout(home: string, rollout?: string): Promise<string | null> {
  if (!rollout || !isAbsolute(rollout) || !(await lstat(rollout).catch(() => undefined))?.isFile()) return null;
  const source = await realpath(rollout).catch(() => undefined);
  if (!source) return null;
  for (const name of ["sessions", "archived_sessions"]) {
    const base = await realpath(join(home, name)).catch(() => undefined);
    if (base && base !== source && isPathWithin(base, source)) return source;
  }
  return null;
}

export async function findTraeRolloutFile(env: Record<string, string>, nativeSessionId: string): Promise<string | null> {
  const id = checkNativeSessionId(nativeSessionId);
  const exact = "rollout-" + id + ".jsonl", suffix = "-" + id + ".jsonl";
  async function scan(dir: string): Promise<string | null> {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        const match = await scan(path);
        if (match) return match;
      } else if (entry.isFile() && (entry.name === exact || (entry.name.startsWith("rollout-") && entry.name.endsWith(suffix)))) {
        return path;
      }
    }
    return null;
  }
  for (const home of await traeArchiveHomes(env)) {
    for (const name of ["sessions", "archived_sessions"]) {
      const dir = join(home, name);
      if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) continue;
      const file = await scan(dir);
      if (file) return file;
    }
  }
  return null;
}

interface TraeArchive {
  home: string;
  cwd: string;
  rollout?: string;
}

/** thread/read looks up the vendor's recorded cwd without loading the session into a new project. */
export async function locateTraeArchive(command: string, env: Record<string, string>, homes: string[], nativeId: string): Promise<TraeArchive> {
  const id = checkNativeSessionId(nativeId);
  for (const home of homes) {
    const child = await spawnOwned(command, ["app-server", "--listen", "stdio://"], {
      cwd: tmpdir(), env: { ...env, TRAECLI_HOME: home }, stdio: ["pipe", "pipe", "pipe"],
    });
    if (!child.stdout || !child.stdin) {
      await stopOwned(child);
      throw unavailable("Cannot read Trae app-server metadata over stdio.");
    }
    child.stderr?.resume();
    const peer = new JsonRpcPeer(new LineTransport({ input: child.stdout, output: child.stdin }), {
      includeJsonRpcHeader: false, defaultTimeoutMs: 15_000,
    });
    try {
      await peer.call("initialize", {
        clientInfo: { name: "shiko", title: "Shiko", version: "1" }, capabilities: { experimentalApi: false },
      });
      peer.notify("initialized", {});
      const { thread } = await peer.call<{ thread?: { id?: string; cwd?: string; path?: string | null } }>(
        "thread/read", { threadId: id, includeTurns: false },
      );
      if (thread?.id !== id || typeof thread.cwd !== "string" || !isAbsolute(thread.cwd)) {
        throw unavailable("Trae returned incomplete thread metadata.");
      }
      return { home, cwd: thread.cwd, rollout: thread.path ?? undefined };
    } catch (error) {
      const missing =
        (isVortexError(error) && error.code === "NOT_FOUND") ||
        (error instanceof Error && /(?:thread|resource) not (?:loaded|found)|no rollout found for thread/i.test(error.message));
      if (!missing) throw error;
    } finally {
      peer.close();
      await stopOwned(child);
    }
  }
  throw notFound("Trae session not found.", { nativeSessionId: id });
}

/** Trae persists the cwd passed to session/load. If that cwd is gone, replay a private
 * copy of just this rollout via ACP to preserve tool events, message IDs and the original index. */
export async function withTraeArchiveCopy<T>(
  archive: TraeArchive, read: (environment: HarnessEnvironmentSpec, cwd: string) => Promise<T>,
): Promise<T> {
  if (!archive.rollout || !isAbsolute(archive.rollout)) throw notFound("Trae did not return a rollout file for this session.");
  const source = await realpath(archive.rollout);
  let inside: string | undefined;
  for (const dir of ["sessions", "archived_sessions"]) {
    const base = await realpath(join(archive.home, dir)).catch(() => undefined);
    if (base && isPathWithin(base, source)) {
      inside = join(dir, relative(base, source));
      break;
    }
  }
  if (!inside) throw unavailable("Trae returned a rollout outside the selected history store.");
  const temp = await mkdtemp(join(tmpdir(), "shiko-trae-history-"));
  try {
    const homeDir = join(temp, "home");
    const configDir = join(homeDir, ".trae");
    const cliDir = join(configDir, "cli");
    const tempDir = join(temp, "tmp");
    const destination = join(cliDir, inside);
    await Promise.all([mkdir(dirname(destination), { recursive: true }), mkdir(tempDir)]);
    await copyFile(source, destination, constants.COPYFILE_FICLONE);
    return await read({ homeDir, configDir, tempDir, env: { TRAE_HOME: configDir, TRAECLI_HOME: cliDir } }, tempDir);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
