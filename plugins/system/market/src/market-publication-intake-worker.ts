// The worker creates the cache directory and mutates only single components of a verified cwd.
export const publicationIntakeWorker = String.raw`
"use strict";
const { constants, closeSync, fstatSync, ftruncateSync, lstatSync, mkdtempSync, openSync,
  readdirSync, rmdirSync, unlinkSync, writeFileSync } = require("node:fs");
const { basename, dirname, join } = require("node:path");

if (!process.send || !process.getuid || !constants.O_DIRECTORY ||
    !constants.O_NOFOLLOW || !constants.O_NONBLOCK) process.exit(1);
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const noFollowWrite = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const fstat = fd => fstatSync(fd, { bigint: true });
const lstat = name => lstatSync(name, { bigint: true });
const invalid = () => new Error("市场草稿缓存目录或文件已变动，已停止操作。");
const normalize = path => process.platform === "darwin" ? path.normalize("NFC") : path;
function cwd() {
  process.chdir(".");
  return normalize(process.cwd());
}

const handles = [];
function pin(name, flags, mode) {
  const fd = openSync(name, flags, mode);
  handles.push(fd);
  return fd;
}
function close() {
  while (handles.length) closeSync(handles.pop());
}

let root, requestFile;
function verifyDirectory() {
  const current = lstat(".");
  if (!same(current, fstat(root.fd)) || !same(current, root.identity) || !same(lstat(".."), root.parent) ||
      cwd() !== normalize(root.directory) || current.uid !== BigInt(process.getuid()) ||
      (current.mode & 0o7777n) !== 0o700n) throw invalid();
}
function verifyDescriptor(file, size) {
  const current = fstat(file.fd);
  if (!current.isFile() || current.size !== size || !same(current, file.identity)) throw invalid();
  return current;
}
function verifyName(file, current) {
  if (current.nlink !== 1n || !same(lstat(file.name), current)) throw invalid();
}
function prepare(spec, payload) {
  const parent = fstat(pin(".", directoryFlags));
  if (!same(parent, spec.parent) || cwd() !== normalize(spec.intake)) throw invalid();
  const name = mkdtempSync("publication-");
  const fd = pin(name, directoryFlags);
  const identity = fstat(fd);
  if (!same(lstat(name), identity) || identity.nlink !== 2n) throw invalid();
  process.chdir(name);
  root = { directory: join(spec.intake, name), fd, identity, parent };
  verifyDirectory();
  if (readdirSync(".").length) throw invalid();
  if (payload !== undefined) {
    const name = "request.json";
    const fd = pin(name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    requestFile = { name, fd, identity: fstat(fd), size: BigInt(payload.length) };
    verifyDirectory();
    verifyName(requestFile, verifyDescriptor(requestFile, 0n));
    writeFileSync(fd, payload);
    verifyDirectory();
    verifyName(requestFile, verifyDescriptor(requestFile, requestFile.size));
  }
  return { name, dev: identity.dev, ino: identity.ino };
}
function cleanup(responseIdentity) {
  const savedDirectory = { path: ".", kind: "directory", state: "unconfirmed" };
  const response = { name: "response.json", identity: responseIdentity, size: responseIdentity.size };
  const files = (requestFile ? [requestFile, response] : [response]).map(file => ({
    ...file, record: { path: file.name, kind: "file", state: "unconfirmed", truncated: false, verifiedZero: false },
  }));
  const remaining = new Map(files.map(file => [file.name, file.record]));
  const extra = [];
  let cleaned = false;
  let step = "核对临时目录";
  let reason = "本次请求、响应均已验零，缓存文件和临时目录已移除。";

  function verifyContents() {
    savedDirectory.state = "unconfirmed";
    verifyDirectory();
    savedDirectory.state = "retained";
    const names = readdirSync(".");
    const unmatched = names.filter(name => !remaining.has(name));
    for (const [name, record] of remaining) {
      if (!names.includes(name)) record.state = "unconfirmed";
    }
    extra.push(...unmatched.map(path => ({ path, kind: "unknown", state: "retained" })));
    if (unmatched.length || names.length !== remaining.size) throw invalid();
  }
  function verifyOwnedFile(file, size = file.size, verifyZero = false) {
    file.record.state = "unconfirmed";
    if (verifyZero) file.record.verifiedZero = false;
    const current = verifyDescriptor(file, size);
    if (verifyZero) file.record.verifiedZero = true;
    verifyName(file, current);
    file.record.state = "retained";
  }

  try {
    verifyContents();
    for (const file of files) {
      step = "核对 " + file.name;
      if (file.fd === undefined) file.fd = pin(file.name, noFollowWrite);
      verifyOwnedFile(file);
    }
    for (const file of files) {
      step = "清空并验零 " + file.name;
      verifyContents();
      verifyOwnedFile(file);
      ftruncateSync(file.fd, 0);
      file.record.truncated = true;
      verifyOwnedFile(file, 0n, true);
    }
    step = "逐件验零后复核";
    verifyContents();
    for (const file of files) verifyOwnedFile(file, 0n, true);
    for (const file of files) {
      step = "移除 " + file.name;
      verifyContents();
      verifyOwnedFile(file, 0n, true);
      unlinkSync(file.name);
      // The name has been removed. Its former location is unconfirmed until the fd proves the unlink.
      file.record.state = "unconfirmed";
      file.record.verifiedZero = false;
      const removed = verifyDescriptor(file, 0n);
      file.record.verifiedZero = true;
      if (removed.nlink !== 0n) throw invalid();
      remaining.delete(file.name);
    }
    step = "移除本次临时目录";
    verifyContents();
    savedDirectory.state = "unconfirmed";
    process.chdir("..");
    if (!same(lstat("."), root.parent) || cwd() !== normalize(dirname(root.directory))) throw invalid();
    const leaf = basename(root.directory);
    const current = fstat(root.fd);
    if (!same(current, root.identity) || current.nlink !== 2n || !same(lstat(leaf), current)) throw invalid();
    savedDirectory.state = "retained";
    rmdirSync(leaf);
    cleaned = true;
  } catch (error) {
    reason = step + "时停止（" + (error.code ?? error.message) + "）。";
  }
  return { truncated: files.some(file => file.record.truncated), verifiedZero: files.every(file => file.record.verifiedZero),
    cleaned, retained: cleaned ? [] : [savedDirectory, ...remaining.values(), ...extra], reason };
}
function finish(type, message, outcome) {
  try {
    process.send({ type, message, ...(outcome && { outcome }) }, () => {
      if (process.connected) process.disconnect();
    });
  } finally {
    close();
  }
}

process.on("message", message => {
  try {
    if (message.type === "prepare" && !root) {
      const temp = prepare(message.root, message.payload);
      process.send({ type: "prepared", temp });
    } else if (message.type === "clean" && root) {
      const outcome = cleanup(message.response);
      finish(outcome.cleaned ? "cleaned" : "error", outcome.cleaned ? undefined : invalid().message, outcome);
    }
  } catch (error) {
    finish("error", error.code ? "无法核验市场草稿缓存（" + error.code + "），操作已停止。" : error.message);
  }
});
process.on("disconnect", close);
process.send({ type: "ready" });
`;
