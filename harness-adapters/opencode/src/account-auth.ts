import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, open, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { busy, DETAIL_CODES, failedPrecondition, invalidArgument } from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, KeyedSerialQueue } from "@vortex-of-ai/ai-tide-core";
import { linkLoginFile } from "@vortex-of-ai/ai-tide-core/adapter";

const accounts = new KeyedSerialQueue();
const profiles = new KeyedSerialQueue();
const lockTimeout = 15_000;
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;
const pathInfo = (path: string) => lstat(path).catch(error => {
  if (codeOf(error) !== "ENOENT") throw error;
});
const loginRequired = () => failedPrecondition("Log in with the managed OpenCode account.",
  { code: DETAIL_CODES.LOGIN_REQUIRED, loginMode: "account" });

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

export function withAccountAuthLock<T>(accountDir: string, work: () => Promise<T>): Promise<T> {
  return accounts.run(accountDir, async () => {
    const path = join(accountDir, "auth.lock"), deadline = Date.now() + lockTimeout;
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
      if (Date.now() - info.mtimeMs >= lockTimeout || deadOwner(owner)) {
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
  const source = join(accountDir, "data", "opencode", "auth.json");
  const target = join(harnessDataDir, "opencode", "auth.json");
  if (source === target) {
    if (!(await pathInfo(source))?.isFile()) throw loginRequired();
    return;
  }
  return profiles.run(harnessDataDir, () => withAccountAuthLock(accountDir, async () => {
    // A detached regular file belongs to the previously bound account, including after a rebind.
    const binding = join(dirname(target), ".shiko-auth-account");
    const bound = await readlink(binding).catch(error => {
      if (codeOf(error) !== "ENOENT") throw error;
    });
    if (settleOnly && bound !== source) return;
    const local = await pathInfo(target), shared = await pathInfo(source);
    if (settleOnly && local?.isSymbolicLink() && await readlink(target) !== source) return;
    if (shared && !shared.isFile()) throw loginRequired();
    if (local?.isFile() && (!bound || bound === source)) {
      const contents = await readCredentials(target);
      if (!shared || local.mtimeMs >= shared.mtimeMs)
        await replaceAtomically(source, temp => writeFile(temp, contents, { flag: "wx", mode: 0o600 }));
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
    if (!settleOnly || codeOf(error) !== "ENOENT" || await pathInfo(accountDir)) throw error;
  }));
}
