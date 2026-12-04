import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, open, readFile, readlink, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { busy, DETAIL_CODES, failedPrecondition, invalidArgument } from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, KeyedSerialQueue } from "@vortex-of-ai/ai-tide-core";
import { linkLoginFile } from "@vortex-of-ai/ai-tide-core/adapter";

const accounts = new KeyedSerialQueue();
const profiles = new KeyedSerialQueue();
const lockTimeout = 15_000;
const canonicalPath = (path: string) => realpath(path).catch(() => resolve(path));
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;
const pathInfo = (path: string) => lstat(path).catch(error => {
  if (codeOf(error) !== "ENOENT") throw error;
});
const loginRequired = () => failedPrecondition("Log in with the managed OpenCode account.",
  { code: DETAIL_CODES.LOGIN_REQUIRED, loginMode: "account" });
export const openCodeLogoutMarker = (accountDir: string) => join(accountDir, "data", "opencode", ".shiko-logged-out");

async function removeLock(path: string, owner: Stats) {
  const current = await pathInfo(path);
  if (current?.ino === owner.ino && current.dev === owner.dev) await rm(path, { force: true });
}

function deadOwner(value: string) {
  const pid = Number(value);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); }
  catch (error) { return codeOf(error) === "ESRCH"; }
  return false;
}

export async function withAccountAuthLock<T>(accountDir: string, work: () => Promise<T>): Promise<T> {
  const account = await canonicalPath(accountDir);
  return accounts.run(account, async () => {
    const path = join(account, "auth.lock"), deadline = Date.now() + lockTimeout;
    for (let backoff = 25; ; backoff = Math.min(backoff * 2, 200)) {
      const lock = await open(path, "wx", 0o600).catch(error => {
        if (codeOf(error) !== "EEXIST") throw error;
      });
      if (lock) {
        const owner = await lock.stat();
        try {
          await lock.writeFile(String(process.pid), "utf8");
          return await work();
        } finally {
          try { await lock.close(); }
          finally { await removeLock(path, owner); }
        }
      }
      const info = await pathInfo(path);
      if (!info) continue;
      if (!info.isFile()) throw invalidArgument("Expected a regular OpenCode account lock.");
      const owner = await readFile(path, "utf8").catch(error => {
        if (codeOf(error) !== "ENOENT") throw error;
        return "";
      });
      if (deadOwner(owner) || (!owner.trim() && Date.now() - info.mtimeMs >= lockTimeout)) {
        await removeLock(path, info);
        continue;
      }
      if (Date.now() >= deadline) throw busy("OpenCode account credentials are busy.");
      await delay(backoff);
    }
  });
}

async function replaceAtomically(path: string, create: (temp: string) => Promise<void>) {
  const parent = await ensureDir(dirname(path)), temp = join(parent, "." + randomUUID() + ".tmp");
  try {
    await create(temp);
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function readCredentials(path: string) {
  const contents = await readFile(path, "utf8");
  try {
    const data: unknown = JSON.parse(contents);
    if (data && typeof data === "object" && !Array.isArray(data)) return contents;
  } catch {}
  throw invalidArgument("Expected a valid OpenCode credentials object.");
}

export async function reconcileOpenCodeAccountAuth(accountDir: string, harnessDataDir: string, settleOnly = false) {
  if (!isAbsolute(accountDir) || !isAbsolute(harnessDataDir)) throw invalidArgument("Expected absolute OpenCode account paths.");
  const [account, data] = await Promise.all([canonicalPath(accountDir), canonicalPath(harnessDataDir)]);
  const source = join(account, "data", "opencode", "auth.json");
  const target = join(data, "opencode", "auth.json");
  if (resolve(source) === resolve(target)) {
    if (!(await pathInfo(source))?.isFile()) throw loginRequired();
    return;
  }
  return profiles.run(data, () => withAccountAuthLock(account, async () => {
    // A detached regular file belongs to the previously bound account, including after a rebind.
    const binding = join(dirname(target), ".shiko-auth-account");
    const bound = await readlink(binding).catch(error => {
      if (codeOf(error) !== "ENOENT") throw error;
    });
    const canonicalSource = await realpath(source).catch(() => source);
    if (settleOnly && bound !== canonicalSource) return;
    const local = await pathInfo(target), shared = await pathInfo(source);
    if (settleOnly && local?.isSymbolicLink() && await readlink(target) !== canonicalSource) return;
    const markerPath = openCodeLogoutMarker(account), marker = await pathInfo(markerPath);
    if (marker) {
      if (shared?.isFile() && shared.mtimeMs >= marker.mtimeMs) {
        await rm(markerPath, { force: true });
      } else {
        if (local?.isFile()) await rm(target, { force: true });
        if (settleOnly) return;
        throw loginRequired();
      }
    }
    if (shared && !shared.isFile()) throw loginRequired();
    if (local?.isFile() && (!bound || bound === canonicalSource)) {
      const contents = await readCredentials(target);
      if (!shared || local.mtimeMs >= shared.mtimeMs)
        await replaceAtomically(source, async temp => {
          await writeFile(temp, contents, { flag: "wx", mode: 0o600 });
          await utimes(temp, local.atime, local.mtime);
        });
    }
    if (local?.isFile()) {
      if (!(await pathInfo(source))?.isFile()) throw loginRequired();
      const canonical = await realpath(source);
      await replaceAtomically(target, temp => symlink(canonical, temp));
    } else {
      if (!shared) throw loginRequired();
      await linkLoginFile(source, target, { replaceSymlink: true });
    }
    await linkLoginFile(source, binding, { replaceSymlink: true });
  }).catch(async error => {
    // An unbound account can be removed while an already open session closes.
    if (!settleOnly || codeOf(error) !== "ENOENT" || await pathInfo(account)) throw error;
  }));
}
