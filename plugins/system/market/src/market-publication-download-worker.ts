// The signed plugin contains one backend bundle. Keep the worker program inside it so
// the child can start from the signed bytes without loading a file from the chosen folder.
export const publicationDownloadWorker = String.raw`
"use strict";
const { constants, closeSync, fchmodSync, fstatSync, ftruncateSync, lstatSync, mkdirSync,
  openSync, readdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

if (!process.send || !process.getuid || !constants.O_DIRECTORY || !constants.O_NOFOLLOW) process.exit(1);
const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const same = (left, right) => left.dev === right.dev && left.ino === right.ino;
const unsafe = () => new Error("所选目录或其子目录已变动，已停止保存。");
const stat = name => lstatSync(name, { bigint: true });
const fstat = fd => fstatSync(fd, { bigint: true });
function directoryIdentity(name) {
  const fd = openSync(name, dirFlags);
  try { return fstatSync(fd, { bigint: true }); } finally { closeSync(fd); }
}
function components(path) {
  const names = path.split("/");
  if (names.some(name => !name || name === "." || name === ".." || /[\\:\x00]/.test(name))) throw unsafe();
  return names;
}
function location() {
  process.chdir(".");
  const cwd = process.cwd();
  return process.platform === "darwin" ? cwd.normalize("NFC") : cwd;
}
function rootPath(path) { return process.platform === "darwin" ? path.normalize("NFC") : path; }

function transaction(root, tree) {
  const stack = [{ path: "", identity: root.identity }];
  const directories = new Map();
  const created = [];
  const handles = [];
  const retained = [{ path: ".", kind: "directory", state: "unconfirmed" }];
  const placement = rootPath(root.directory);

  function check() {
    const here = stack.at(-1);
    const parent = stack.at(-2)?.identity ?? root.parent;
    if (!same(directoryIdentity("."), here.identity) || !same(directoryIdentity(".."), parent)) throw unsafe();
    if (location() !== join(placement, rootPath(here.path))) throw unsafe();
  }

  function moveTo(names) {
    check();
    for (let i = stack.length - 1; i > 0; i--) {
      process.chdir("..");
      stack.pop();
      check();
    }
    for (const name of names) {
      const prefix = stack.at(-1).path;
      const path = prefix ? prefix + "/" + name : name;
      const identity = directories.get(path);
      if (!identity || !same(directoryIdentity(name), identity)) throw unsafe();
      process.chdir(name);
      stack.push({ path, identity });
      check();
    }
  }

  function verifyEntry(entry, nlink) {
    const current = fstat(entry.fd);
    if (!same(current, entry.identity) || !same(stat(entry.name), current) ||
        (nlink !== undefined && current.nlink !== nlink)) throw unsafe();
  }

  return {
    write() {
      check();
      if (readdirSync(".").length) throw new Error("所选目录非空，请选择空目录以免覆盖现有文件。");
      for (const path of tree.directories) {
        const parents = components(path);
        const name = parents.pop();
        moveTo(parents);
        mkdirSync(name, { mode: 0o700 });
        retained.push({ path, kind: "directory", state: "unconfirmed" });
        const fd = openSync(name, dirFlags);
        handles.push(fd);
        const identity = fstat(fd);
        if (!identity.isDirectory() || identity.uid !== BigInt(process.getuid()) ||
            (identity.mode & 0o7777n) !== 0o700n || identity.nlink !== 2n) throw unsafe();
        const entry = { name, parents, fd, identity, isDirectory: true };
        check();
        verifyEntry(entry, 2n);
        process.chdir(name);
        stack.push({ path, identity });
        check();
        if (readdirSync(".").length) throw unsafe();
        created.push(entry);
        directories.set(path, identity);
      }
      for (const file of tree.files) {
        const parents = components(file.path);
        const name = parents.pop();
        moveTo(parents);
        const fd = openSync(name, fileFlags, 0o600);
        handles.push(fd);
        const item = { path: file.path, kind: "file", state: "unconfirmed", truncated: false, verifiedZero: false };
        retained.push(item);
        const entry = { name, parents, fd, item, identity: undefined, isDirectory: false };
        created.push(entry);
        entry.identity = fstat(fd);
        check();
        verifyEntry(entry, 1n);
        writeFileSync(fd, file.bytes);
        check();
        verifyEntry(entry, 1n);
        fchmodSync(fd, file.mode);
      }
      moveTo([]);
    },
    commit() {
      for (const entry of created) {
        moveTo(entry.parents);
        verifyEntry(entry, entry.isDirectory ? undefined : 1n);
      }
      moveTo([]);
    },
    rollback() {
      const files = created.filter(entry => !entry.isDirectory);
      let reason = files.length ? "本次打开的文件已验零，原导出路径记录保留。" : "在写入草稿文件前停止，保留目录记录。";
      for (const { fd, identity, item } of files) {
        try {
          const before = fstat(fd);
          if (!identity || !before.isFile() || !same(before, identity)) throw new Error("文件句柄身份无法核验");
          ftruncateSync(fd, 0);
          item.truncated = true;
          const after = fstat(fd);
          if (!after.isFile() || !same(after, identity) || after.size !== 0n) throw new Error("截断后无法验零");
          item.verifiedZero = true;
        } catch (error) {
          reason = item.path + " 撤回停止（" + (error.code ?? error.message) + "），后续文件的数据状态未确认。";
          break;
        }
      }
      return { truncated: files.some(entry => entry.item.truncated), verifiedZero: files.every(entry => entry.item.verifiedZero),
        cleaned: false, retained, reason };
    },
    close() {
      for (const fd of handles) closeSync(fd);
    },
  };
}

let current, decisionTimer;
let phase = "ready";
function complete(type, message, outcome) {
  clearTimeout(decisionTimer);
  phase = "finished";
  try {
    if (process.connected) process.send({ type, message, ...(outcome && { outcome }) }, () => {
      if (process.connected) process.disconnect();
    });
  } finally {
    current?.close();
    current = undefined;
  }
}
function formatDraftWriteError(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  if (code === "EACCES" || code === "EPERM") {
    return "草稿文件没能保存，Shiko 没有所选文件夹的写入权限。请换一个有权限的空文件夹再试。";
  }
  if (code === "ENOSPC") {
    return "草稿文件没能保存，当前磁盘空间不足。请清理出一些空间后再试。";
  }
  if (code === "ENOENT") {
    return "草稿文件没能保存，所选文件夹不存在或已被移除。请重新选择一个空文件夹再试。";
  }
  if (code === "EROFS") {
    return "草稿文件没能保存，所选目录处于只读状态。请换一个可写文件夹再试。";
  }
  if (code === "EEXIST") {
    return "草稿文件没能保存，目标目录里已有同名文件。请换一个空文件夹再试。";
  }
  const msg = typeof error?.message === "string" ? error.message.trim() : "";
  if (msg && /[\\u4e00-\\u9fff]/.test(msg)) return msg;
  return "草稿文件没能保存，请确认所选文件夹可写入后再试。";
}
function fail(error) {
  if (phase === "finished") return;
  const outcome = current?.rollback();
  complete("error", formatDraftWriteError(error), outcome);
}
process.on("message", request => {
  try {
    if (phase === "ready" && request.type === "prepare") {
      current = transaction(request.root, request.tree);
      current.write();
      phase = "prepared";
      decisionTimer = setTimeout(() => fail(new Error("等待确认保存超时。")), 30000);
      process.send({ type: "prepared" }, error => { if (error) fail(error); });
    } else if (phase === "prepared" && request.type === "commit") {
      current.commit();
      complete("committed");
    } else if (phase === "prepared" && request.type === "rollback") {
      complete("rolledBack", undefined, current.rollback());
    }
  } catch (error) {
    fail(error);
  }
});
process.on("disconnect", () => {
  clearTimeout(decisionTimer);
  if (phase !== "finished") {
    try {
      current?.rollback();
    } catch {
      // The parent reports an unconfirmed outcome when IPC has already closed.
    } finally {
      current?.close();
      current = undefined;
    }
  }
});
process.send({ type: "ready" });
`;
