#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { maxPackageBytes, packageFilesHash, sha256, validVersion } from "./catalog.mjs";
import { safeSkillPath, sealedSkillPayload, v5Skill } from "./skill-v5.mjs";

export const SCHEMA_VERSION = "1.0";
export const FORMAT_ID = "agora-release-assets-v1";

const SHA40 = /^[0-9a-f]{40}$/;
const SHA64 = /^[0-9a-f]{64}$/;
const REPO_SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const GIT_MODE = /^(100644|100755|120000)$/;
const MAX_NATIVE_ENTRY_BYTES = 128 * 1024;
const NATIVE_ENTRYPOINTS = Object.freeze({
  mcp: { key: "mcp", filename: "mcp.json" },
  identity_template: { key: "identity", filename: "identity.json" },
  group_template: { key: "group", filename: "group.json" },
  secretary_template: { key: "secretary", filename: "secretary.json" },
  provider_preset: { key: "preset", filename: "preset.json" },
});
const utf8Fatal = new TextDecoder("utf-8", { fatal: true });
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const check = (ok, message) => {
  if (!ok) throw Error(message);
};

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(bytes) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function unixExternalAttr(gitMode) {
  if (gitMode === "100644") return (0o100644 << 16) >>> 0;
  if (gitMode === "100755") return (0o100755 << 16) >>> 0;
  if (gitMode === "120000") return (0o120777 << 16) >>> 0;
  throw Error("不支持的 Git 文件模式: " + gitMode);
}

/**
 * Pure-Node deterministic ZIP builder preserving exact paths, Git modes, and raw bytes.
 * Fixed DOS date 1980-01-01 (33) / time 00:00:00 (0), UTF-8 flag (0x0800), Unix attributes.
 */
export function buildDeterministicZip(entries) {
  check(Array.isArray(entries) && entries.length > 0, "ZIP 至少需要一个文件");
  check(entries.length < 0xffff, "ZIP 条目数超过 65534 上限");
  const sorted = [...entries].sort((a, b) => cmp(a.path, b.path));
  const seen = new Set();
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let totalRaw = 0;

  for (const entry of sorted) {
    check(safeSkillPath(entry.path), "ZIP 条目路径不安全: " + entry.path);
    check(!seen.has(entry.path), "ZIP 存在重复路径: " + entry.path);
    seen.add(entry.path);
    check(GIT_MODE.test(entry.mode), "ZIP 条目 Git 模式非法: " + entry.path + " (" + entry.mode + ")");
    const raw = Buffer.isBuffer(entry.bytes) ? entry.bytes : Buffer.from(entry.bytes);
    totalRaw += raw.length;
    check(totalRaw <= maxPackageBytes, "ZIP 内容超过单包字节预算");

    const nameBuf = Buffer.from(entry.path, "utf8");
    check(nameBuf.length <= 0xffff, "ZIP 文件名过长: " + entry.path);
    const checksum = crc32(raw);
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    check(raw.length < 0xffffffff && compressed.length < 0xffffffff, "不支持 ZIP64 超大条目: " + entry.path);
    check(offset < 0xffffffff, "ZIP 偏移量超过 32 位限制");

    // Local file header (30 bytes + filename)
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed to extract (2.0)
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(8, 8); // DEFLATE
    local.writeUInt16LE(0, 10); // mod time 00:00:00
    local.writeUInt16LE(33, 12); // mod date 1980-01-01
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    localParts.push(local, nameBuf, compressed);

    // Central directory header (46 bytes + filename)
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // version made by: Unix (3) + spec 2.0
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8 flag
    central.writeUInt16LE(8, 10); // DEFLATE
    central.writeUInt16LE(0, 12); // mod time
    central.writeUInt16LE(33, 14); // mod date
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk number start
    central.writeUInt16LE(0, 36); // internal file attrs
    central.writeUInt32LE(unixExternalAttr(entry.mode), 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const cdOffset = offset;
  const cdBuffer = Buffer.concat(centralParts);
  check(cdOffset < 0xffffffff && cdBuffer.length < 0xffffffff, "ZIP 中央目录超过 32 位限制");

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, cdBuffer, eocd]);
}

/**
 * Pure-Node strict ZIP auditor for Skill archives.
 * Independently parses EOCD, Central Directory, and Local File Headers, decompresses each entry,
 * and verifies exact paths, Unix Git modes, CRC-32, raw bytes, and contiguous layout (zero gaps,
 * zero trailing bytes, zero extra entries) against the pinned Git tree — without depending on the
 * local host's zlib encoder producing identical compressed bytes.
 */
export function verifySkillZipBuffer(zipBytes, expectedPayload) {
  check(Buffer.isBuffer(zipBytes) || zipBytes instanceof Uint8Array, "待核验 ZIP 必须为字节缓冲区");
  const buf = Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes);
  check(Array.isArray(expectedPayload) && expectedPayload.length > 0, "预期 Skill 载荷不能为空");
  check(buf.length >= 22, "ZIP 文件长度不足");

  const eocdOffset = buf.length - 22;
  check(buf.readUInt32LE(eocdOffset) === 0x06054b50, "ZIP 尾部缺少标准 EOCD 或存在尾随数据");
  check(buf.readUInt16LE(eocdOffset + 4) === 0 && buf.readUInt16LE(eocdOffset + 6) === 0, "不支持多分卷 ZIP");
  const entriesDisk = buf.readUInt16LE(eocdOffset + 8);
  const entriesTotal = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const commentLen = buf.readUInt16LE(eocdOffset + 20);
  check(commentLen === 0, "ZIP 不允许包含注释或尾随数据");
  check(entriesDisk === entriesTotal && entriesTotal === expectedPayload.length, "ZIP 条目数与已审 Git 文件树不一致");
  check(cdOffset + cdSize === eocdOffset, "ZIP 中央目录偏移或长度异常");

  const sortedExpected = [...expectedPayload].sort((a, b) => cmp(a.path, b.path));
  let cdPos = cdOffset;
  let expectedLocalPos = 0;
  let totalRaw = 0;
  const seen = new Set();

  for (const expected of sortedExpected) {
    check(cdPos + 46 <= eocdOffset, "ZIP 中央目录条目被截断");
    check(buf.readUInt32LE(cdPos) === 0x02014b50, "ZIP 中央目录签名非法");
    const versionMadeBy = buf.readUInt16LE(cdPos + 4);
    const versionNeeded = buf.readUInt16LE(cdPos + 6);
    const flags = buf.readUInt16LE(cdPos + 8);
    const method = buf.readUInt16LE(cdPos + 10);
    const modTime = buf.readUInt16LE(cdPos + 12);
    const modDate = buf.readUInt16LE(cdPos + 14);
    const expectedCrc = buf.readUInt32LE(cdPos + 16);
    const compSize = buf.readUInt32LE(cdPos + 20);
    const uncompSize = buf.readUInt32LE(cdPos + 24);
    const nameLen = buf.readUInt16LE(cdPos + 28);
    const extraLen = buf.readUInt16LE(cdPos + 30);
    const fileCommentLen = buf.readUInt16LE(cdPos + 32);
    const diskStart = buf.readUInt16LE(cdPos + 34);
    const extAttr = buf.readUInt32LE(cdPos + 38);
    const localOffset = buf.readUInt32LE(cdPos + 42);

    check((versionMadeBy >>> 8) === 3, "ZIP 缺少 Unix 权限属性标记");
    check(versionNeeded <= 20, "不支持的 ZIP 解压版本: " + versionNeeded);
    check((flags & ~0x0800) === 0, "ZIP 包含不支持的标志位（加密或数据描述符）");
    check(method === 8 || method === 0, "ZIP 包含不支持的压缩方法: " + method);
    check(extraLen === 0 && fileCommentLen === 0 && diskStart === 0, "ZIP 不允许包含扩展字段、注释或分卷");
    check(cdPos + 46 + nameLen <= eocdOffset, "ZIP 中央目录文件名越界");

    const nameBuf = buf.subarray(cdPos + 46, cdPos + 46 + nameLen);
    check(safeSkillPath(expected.path), "预期 Skill 路径不安全: " + expected.path);
    const expectedNameBuf = Buffer.from(expected.path, "utf8");
    check(nameBuf.equals(expectedNameBuf), "ZIP 条目文件名原字节与已审 Git 树不一致: " + expected.path);
    check(!seen.has(expected.path), "ZIP 存在重复条目: " + expected.path);
    seen.add(expected.path);
    const entryPath = expected.path;

    const expectedExtAttr = unixExternalAttr(expected.mode);
    check(
      extAttr === expectedExtAttr,
      "ZIP 条目 Unix 模式与已审 Git 树不一致: " + entryPath + " (0o" + (extAttr >>> 16).toString(8) + ")",
    );

    check(localOffset === expectedLocalPos, "ZIP 本地文件头偏移不连续或存在隐藏间隙: " + entryPath);
    check(localOffset + 30 + nameLen + compSize <= cdOffset, "ZIP 本地文件条目越界: " + entryPath);
    check(buf.readUInt32LE(localOffset) === 0x04034b50, "ZIP 本地文件头签名非法: " + entryPath);
    check(buf.readUInt16LE(localOffset + 4) === versionNeeded, "ZIP 本地/中央目录版本不一致: " + entryPath);
    check(buf.readUInt16LE(localOffset + 6) === flags, "ZIP 本地/中央目录标志位不一致: " + entryPath);
    check(buf.readUInt16LE(localOffset + 8) === method, "ZIP 本地/中央目录压缩方法不一致: " + entryPath);
    check(
      buf.readUInt16LE(localOffset + 10) === modTime && buf.readUInt16LE(localOffset + 12) === modDate,
      "ZIP 本地/中央目录时间戳不一致: " + entryPath,
    );
    check(buf.readUInt32LE(localOffset + 14) === expectedCrc, "ZIP 本地/中央目录 CRC 不一致: " + entryPath);
    check(
      buf.readUInt32LE(localOffset + 18) === compSize && buf.readUInt32LE(localOffset + 22) === uncompSize,
      "ZIP 本地/中央目录长度不一致: " + entryPath,
    );
    check(
      buf.readUInt16LE(localOffset + 26) === nameLen && buf.readUInt16LE(localOffset + 28) === 0,
      "ZIP 本地文件头文件名或扩展字段异常: " + entryPath,
    );
    check(
      buf.subarray(localOffset + 30, localOffset + 30 + nameLen).equals(nameBuf),
      "ZIP 本地/中央目录文件名不一致: " + entryPath,
    );

    const expectedRaw = Buffer.isBuffer(expected.bytes) ? expected.bytes : Buffer.from(expected.bytes);
    check(uncompSize === expectedRaw.length, "ZIP 条目解压长度与已审 Git 树不一致: " + entryPath);
    totalRaw += uncompSize;
    check(totalRaw <= maxPackageBytes, "ZIP 解压后内容超过单包字节预算");

    const compData = buf.subarray(localOffset + 30 + nameLen, localOffset + 30 + nameLen + compSize);
    let raw;
    if (method === 0) {
      check(compSize === uncompSize, "ZIP STORE 压缩与解压长度不一致: " + entryPath);
      raw = compData;
    } else {
      const inflated = zlib.inflateRawSync(compData, { info: true, maxOutputLength: Math.max(1, uncompSize) });
      check(
        inflated.engine.bytesWritten === compSize,
        "ZIP DEFLATE 压缩流存在未消耗尾随字节: " + entryPath + " (" + inflated.engine.bytesWritten + " != " + compSize + ")",
      );
      raw = inflated.buffer;
    }
    check(raw.length === expectedRaw.length, "ZIP 实际解压字节数与头声明不符: " + entryPath);
    check(crc32(raw) === expectedCrc, "ZIP 条目 CRC-32 校验失败: " + entryPath);
    check(raw.equals(expectedRaw), "ZIP 条目内容与已审 Git 树不一致: " + entryPath);

    expectedLocalPos = localOffset + 30 + nameLen + compSize;
    cdPos += 46 + nameLen;
  }

  check(expectedLocalPos === cdOffset, "ZIP 本地文件区与中央目录之间存在未引用字节");
  check(cdPos === eocdOffset, "ZIP 中央目录末尾存在多余字节");

  return { ok: true, entryCount: sortedExpected.length, size: buf.length, sha256: sha256(buf) };
}

function resolveExistingZipPath(dir, id, version, commitSha, filename) {
  if (!dir) return null;
  const nested = path.join(dir, id, version, commitSha, filename);
  const flat = path.join(dir, filename);
  const hasNested = fs.existsSync(nested);
  const hasFlat = fs.existsSync(flat);
  if (hasNested && hasFlat && path.resolve(nested) !== path.resolve(flat)) {
    const a = fs.readFileSync(nested);
    const b = fs.readFileSync(flat);
    check(a.equals(b), "assets-dir 中同时存在内容不一致的同名 ZIP 文件: " + nested + " vs " + flat);
    return nested;
  }
  if (hasNested) return nested;
  if (hasFlat) return flat;
  return null;
}

function gitRaw(repoRoot, args, encoding = "utf8") {
  return execFileSync("git", ["--no-replace-objects", ...args], {
    cwd: repoRoot,
    encoding,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: args.includes("cat-file") ? maxPackageBytes + 1024 * 1024 : 64 * 1024 ** 2,
  });
}

/**
 * Read a single package's exact file tree directly from Git objects (never `git archive`,
 * so `.gitattributes` `export-ignore` cannot omit reviewed attachments).
 */
export function readGitPackageTree(repoRoot, commitSha, itemId) {
  check(SHA40.test(commitSha), "commit_sha 必须为 40 位小写十六进制: " + commitSha);
  check(typeof itemId === "string" && itemId.split("/").length === 2 && safeSkillPath(itemId), "非法资源 ID: " + itemId);
  const verified = gitRaw(repoRoot, ["rev-parse", "--verify", commitSha + "^{commit}"]).trim();
  check(verified === commitSha, "Git 仓库中不存在指定提交: " + commitSha);

  const prefix = itemId + "/";
  const rawList = gitRaw(repoRoot, ["--literal-pathspecs", "ls-tree", "-r", "-z", commitSha, "--", itemId]);
  const files = [];
  let totalBytes = 0;

  for (const record of rawList.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    check(tab > 0, "Git ls-tree 输出格式异常");
    const [mode, type, oid] = record.slice(0, tab).split(" ");
    const fullPath = record.slice(tab + 1);
    check(fullPath.startsWith(prefix), "ls-tree 返回了包外路径: " + fullPath);
    const relPath = fullPath.slice(prefix.length);
    if (path.posix.basename(relPath) === ".DS_Store") continue;
    check(type === "blob" && GIT_MODE.test(mode) && SHA40.test(oid), "资源包包含不支持的 Git 对象: " + fullPath);
    const bytes = gitRaw(repoRoot, ["cat-file", "blob", oid], null);
    totalBytes += bytes.length;
    check(totalBytes <= maxPackageBytes, itemId + " 超过单包字节预算");
    files.push({ path: relPath, mode, bytes });
  }
  check(files.length > 0, "指定提交下找不到资源包目录: " + itemId + "@" + commitSha);
  files.sort((a, b) => cmp(a.path, b.path));
  return files;
}

export function packageContentSha256(files, dependencyLock = []) {
  return sha256(JSON.stringify(["agora-package-v1", packageFilesHash(files), dependencyLock]));
}

function checkRelativeLinks(files) {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const dirs = new Set();
  for (const f of files) {
    for (let parent = path.posix.dirname(f.path); parent !== "."; parent = path.posix.dirname(parent)) {
      dirs.add(parent);
    }
  }
  for (const origin of files.filter((f) => f.mode === "120000")) {
    let remaining = origin.path.split("/");
    let current = "";
    let hops = 0;
    while (remaining.length) {
      current = path.posix.join(current, remaining.shift());
      const file = byPath.get(current);
      if (file?.mode === "120000") {
        const target = file.bytes.toString("utf8");
        check(target && !path.posix.isAbsolute(target) && !/[\\:\x00-\x1f\x7f]/.test(target), "符号链接目标不安全: " + origin.path);
        const next = path.posix.join(path.posix.dirname(current), target);
        check(safeSkillPath(next) && ++hops <= 40, "符号链接越界或循环: " + origin.path);
        remaining = [...next.split("/"), ...remaining];
        current = "";
      } else {
        check(dirs.has(current) || (file && !remaining.length), "符号链接目标无效: " + origin.path);
      }
    }
  }
}

function extractReadmeMeta(manifest, files, itemId, repo, commitSha) {
  const name = manifest.entrypoints?.readme;
  if (name !== "readme.md" && name !== "README.md") return null;
  const f = files.find((item) => item.path === name && item.mode !== "120000");
  if (!f) return null;
  const repoPath = itemId + "/" + f.path;
  return {
    path: f.path,
    repo_path: repoPath,
    mode: f.mode,
    size: f.bytes.length,
    sha256: sha256(f.bytes),
    raw_url: rawGithubUrl(repo, commitSha, repoPath),
  };
}

export function rawGithubUrl(repo, commitSha, repoPath) {
  return `https://raw.githubusercontent.com/${repo}/${commitSha}/${repoPath.split("/").map(encodeURIComponent).join("/")}`;
}

export function makeReleaseTag(id, version, commitSha) {
  const safeId = id.replaceAll("/", "-");
  return `agora-asset-${safeId}-v${version}-${commitSha.slice(0, 12)}`;
}

function planSkillDistribution(manifest, files, itemId, repo, commitSha) {
  const entry = manifest.entrypoints?.skill;
  check(safeSkillPath(entry) && path.posix.basename(entry) === "SKILL.md", itemId + " 缺少合法 entrypoints.skill");

  let payload;
  let prefix;
  if (v5Skill(manifest)) {
    const sealed = sealedSkillPayload(manifest, files);
    prefix = "payload/";
    payload = sealed.map((f) => ({
      path: f.path,
      repo_path: itemId + "/payload/" + f.path,
      mode: f.mode,
      bytes: f.bytes,
    }));
  } else {
    prefix = entry.slice(0, entry.length - "SKILL.md".length);
    const cover = prefix === "" && typeof manifest.entrypoints?.cover === "string"
      ? manifest.entrypoints.cover.replace(/^\.\//, "")
      : "";
    payload = [];
    for (const f of files) {
      if (prefix && !f.path.startsWith(prefix)) continue;
      if (!prefix && (f.path === "manifest.json" || f.path === "readme.md" || f.path === "README.md" || (cover && f.path === cover))) {
        continue;
      }
      const rel = prefix ? f.path.slice(prefix.length) : f.path;
      check(safeSkillPath(rel) && GIT_MODE.test(f.mode), itemId + " 包含非法分发路径或模式: " + f.path);
      payload.push({
        path: rel,
        repo_path: itemId + "/" + f.path,
        mode: f.mode,
        bytes: f.bytes,
      });
    }
    check(payload.some((f) => f.path === "SKILL.md" && f.mode !== "120000"), itemId + " 缺少普通文件 SKILL.md");
    checkRelativeLinks(payload);
  }

  payload.sort((a, b) => cmp(a.path, b.path));
  const skillMain = payload.find((f) => f.path === "SKILL.md" && f.mode !== "120000");
  check(skillMain && skillMain.bytes.toString("utf8").trim().length > 0, itemId + " 的 SKILL.md 不能为空");

  return {
    kind: payload.length > 1 ? "skill_zip" : "skill_file",
    payload,
    readme: extractReadmeMeta(manifest, files, itemId, repo, commitSha),
  };
}

function planOfficialExecutable(manifest, files, release, repo) {
  const source = release.source || (manifest.owner_github === "official" ? "official" : "community");
  check(source === "official" && manifest.owner_github === "official", release.id + " 必须为官方来源");
  check(
    (manifest.type === "channel" && release.id.startsWith("channels/")) ||
      (manifest.type === "harness_adapter" && release.id.startsWith("harness-adapters/")),
    release.id + " 不是官方可执行包类型",
  );
  check(Array.isArray(release.dependency_lock) && release.dependency_lock.length === 0, release.id + " 官方可执行包要求空依赖锁");
  for (const deps of Object.values(manifest.dependencies || {})) {
    check(!Array.isArray(deps) || deps.length === 0, release.id + " 官方可执行包不得声明依赖");
  }
  const pluginPath = manifest.entrypoints?.plugin;
  check(typeof pluginPath === "string" && pluginPath.endsWith(".tar.gz"), release.id + " 缺少 .tar.gz 归档入口");

  const seen = new Set();
  const resolveRegular = (key) => {
    const rel = manifest.entrypoints?.[key];
    check(typeof rel === "string" && safeSkillPath(rel) && !seen.has(rel), release.id + " 缺少唯一入口 " + key);
    seen.add(rel);
    const file = files.find((f) => f.path === rel);
    check(file && (file.mode === "100644" || file.mode === "100755") && file.bytes.length > 0, release.id + " 的 " + key + " 必须为非空正规文件");
    const repoPath = release.id + "/" + file.path;
    return {
      path: file.path,
      repo_path: repoPath,
      mode: file.mode,
      size: file.bytes.length,
      sha256: sha256(file.bytes),
      raw_url: rawGithubUrl(repo, release.commit_sha, repoPath),
    };
  };

  return {
    archive: resolveRegular("plugin"),
    signature: resolveRegular("signature"),
    publisher_key: resolveRegular("publisher_key"),
    readme: extractReadmeMeta(manifest, files, release.id, repo, release.commit_sha),
  };
}

// A sealed assessment publishes its entrypoint and exactly the declared materials.
// Legacy scenario packages describe material files and directories under payload.
function planAssessment(manifest, files, release, repo) {
  checkRelativeLinks(files);
  check(files.length <= 256 && files.reduce((sum, file) => sum + file.bytes.length, 0) <= 4 << 20,
    release.id + " 的评测包超过整体取件预算");
  const entry = manifest.entrypoints?.[manifest.type];
  const byPath = new Map(files.map((file) => [file.path, file]));
  const names = new Set();
  const result = [];
  let total = 0;
  function include(name, declaredMaterial = false) {
    const file = byPath.get(name);
    check(safeSkillPath(name) && !names.has(name) && file && ["100644", "100755"].includes(file.mode),
      release.id + " 缺少唯一的正规评测文件 " + name);
    total += file.bytes.length;
    check(file.bytes.length > 0 && total <= (4 << 20) && result.length < 256, release.id + " 的评测文件为空或超过包预算");
    const csv = declaredMaterial && name.endsWith(".csv");
    if (/\.(json|md|txt)$/.test(name) || csv) {
      check(file.bytes.length <= MAX_NATIVE_ENTRY_BYTES, release.id + " 的评测文本超过 128 KiB");
      utf8Fatal.decode(file.bytes);
      if (csv) check(!file.bytes.includes(0), release.id + " 的 CSV 材料含空字节");
    }
    names.add(name);
    const repoPath = release.id + "/" + name;
    result.push({path: name, repo_path: repoPath, mode: file.mode, size: file.bytes.length,
      sha256: sha256(file.bytes), raw_url: rawGithubUrl(repo, release.commit_sha, repoPath)});
  }
  check(typeof entry === "string" && (manifest.type === "judge" ? entry.endsWith(".md") : entry.endsWith(".json")),
    release.id + " 的评测入口类型无效");
  include(entry);
  const text = utf8Fatal.decode(byPath.get(entry).bytes);
  check(text.trim().length > 0, release.id + " 的评测入口为空");
  if (manifest.type === "scenario") {
    const doc = JSON.parse(text);
    const legacy = doc.payload != null;
    check(doc.id === release.id && doc.version === release.version &&
      (legacy ? typeof doc.payload === "object" && !Array.isArray(doc.payload) : typeof doc.prompt === "string" && doc.prompt.trim()),
      release.id + " 的题面与发行不符");
    const materials = legacy ? doc.payload.materials ?? [] : doc.materials;
    check(Array.isArray(materials), release.id + " 的题面材料须为数组");
    if (!legacy && doc.rubric_file !== undefined) {
      check(doc.rubric_file === "rubric.md" && !materials.includes(doc.rubric_file),
        release.id + " 的采分点须独立于作答材料");
      include(doc.rubric_file);
    }
    for (const material of materials) {
      if (legacy && material?.kind === "dir") {
        const dir = material.path?.replace(/\/$/, "");
        check(safeSkillPath(dir), release.id + " 的材料目录路径无效");
        const members = files.map(f => f.path).filter(n => n.startsWith(dir + "/")).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
        check(members.length > 0, release.id + " 的材料目录为空");
        members.forEach(member => include(member));
      } else {
        const name = legacy && typeof material === "object" ? material?.path : material;
        include(name, !legacy);
      }
    }
  }
  return {kind: "assessment_package", filename: path.posix.basename(entry),
    files: result, readme: extractReadmeMeta(manifest, files, release.id, repo, release.commit_sha)};
}

function planNativeFile(manifest, files, release, repo) {
  const spec = NATIVE_ENTRYPOINTS[manifest.type];
  check(spec, release.id + " 不是受支持的原生单文件资源类型: " + manifest.type);
  const relPath = manifest.entrypoints?.[spec.key];
  check(
    typeof relPath === "string" && safeSkillPath(relPath) && path.posix.basename(relPath) === spec.filename,
    release.id + " 缺少合法原生入口 " + spec.key + " (" + spec.filename + ")",
  );
  const file = files.find((f) => f.path === relPath);
  check(file && (file.mode === "100644" || file.mode === "100755"), release.id + " 的原生入口必须为正规文件: " + relPath);
  check(file.bytes.length > 0 && file.bytes.length <= MAX_NATIVE_ENTRY_BYTES, release.id + " 原生入口文件为空或超过 128 KiB 预算");
  const text = utf8Fatal.decode(file.bytes);
  check(text.trim().length > 0, release.id + " 原生入口内容为空");
  JSON.parse(text);
  checkRelativeLinks(files);

  const repoPath = release.id + "/" + file.path;
  const digest = sha256(file.bytes);
  return {
    filename: spec.filename,
    size: file.bytes.length,
    sha256: digest,
    files: [
      {
        path: file.path,
        repo_path: repoPath,
        mode: file.mode,
        size: file.bytes.length,
        sha256: digest,
      },
    ],
    github_blob: {
      repo,
      commit_sha: release.commit_sha,
      repo_path: repoPath,
      raw_url: rawGithubUrl(repo, release.commit_sha, repoPath),
    },
    readme: extractReadmeMeta(manifest, files, release.id, repo, release.commit_sha),
  };
}

function normalizeRepoSlug(raw) {
  if (!raw) return "shiko-ai/market-of-ai";
  const cleaned = raw
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  check(REPO_SLUG.test(cleaned), "非法 GitHub 仓库名: " + raw);
  return cleaned;
}

function findReceipt(receipts, repoSlug, id, version, commitSha) {
  if (!Array.isArray(receipts) || receipts.length === 0) return null;
  const matches = receipts.filter((r) => {
    if (!r || typeof r !== "object") return false;
    if (r.id !== id || r.version !== version || r.commit_sha !== commitSha) return false;
    if (typeof r.repo !== "string") return false;
    try {
      return normalizeRepoSlug(r.repo) === repoSlug;
    } catch {
      return false;
    }
  });
  check(matches.length <= 1, "存在重复的 GitHub Release 资产回执: " + id + "@" + version + "@" + commitSha);
  return matches[0] || null;
}

/**
 * Build a verifiable asset mapping entry (and optional deterministic or audited ZIP bytes)
 * for a single sealed release from its pinned Git tree.
 */
export function buildReleaseAssetEntry({
  repoRoot,
  repo,
  release,
  receipts = null,
  scope = "local_dry_run",
  verifiedZipBytes = null,
  verifiedAssetsDir = null,
  reuseAssetsDir = null,
}) {
  check(scope === "local_dry_run" || scope === "github_release", "scope 必须为 local_dry_run 或 github_release");
  if (scope === "local_dry_run") {
    check(!Array.isArray(receipts) || receipts.length === 0, "local_dry_run 模式不接受上传回执；请改用 github_release 模式");
  }
  const repoSlug = normalizeRepoSlug(repo || release.repo || release.repo_url || "shiko-ai/market-of-ai");
  check(typeof release?.id === "string" && safeSkillPath(release.id), "release.id 非法");
  check(validVersion(release?.version), "release.version 非法: " + release?.version);
  check(SHA40.test(release?.commit_sha), "release.commit_sha 非法: " + release?.commit_sha);
  check(SHA64.test(release?.content_sha256), "release.content_sha256 非法: " + release?.content_sha256);
  const lock = Array.isArray(release.dependency_lock) ? release.dependency_lock : [];

  const files = readGitPackageTree(repoRoot, release.commit_sha, release.id);
  const manifestFile = files.find((f) => f.path === "manifest.json" && f.mode !== "120000");
  check(manifestFile, release.id + " 缺少正规文件 manifest.json");
  const manifest = JSON.parse(manifestFile.bytes.toString("utf8"));
  check(manifest.id === release.id && manifest.version === release.version, release.id + " manifest 与发行记录不匹配");

  const recomputed = packageContentSha256(files, lock);
  check(recomputed === release.content_sha256, release.id + "@" + release.version + " 的 Git 文件树或依赖锁与 content_sha256 不一致");

  const source = release.source || (manifest.owner_github === "official" ? "official" : "community");
  const base = {
    repo: repoSlug,
    id: release.id,
    type: manifest.type,
    source,
    version: release.version,
    commit_sha: release.commit_sha,
    content_sha256: recomputed,
    dependency_lock: lock,
  };

  if (manifest.type === "skill") {
    const plan = planSkillDistribution(manifest, files, release.id, repoSlug, release.commit_sha);
    const fileList = plan.payload.map((f) => ({
      path: f.path,
      repo_path: f.repo_path,
      mode: f.mode,
      size: f.bytes.length,
      sha256: sha256(f.bytes),
    }));

    if (plan.kind === "skill_zip") {
      const slug = release.id.split("/")[1];
      const filename = `${slug}-${release.version}.zip`;
      let zipBytes;
      let auditedAssetPath = null;
      if (verifiedZipBytes != null) {
        verifySkillZipBuffer(verifiedZipBytes, plan.payload);
        zipBytes = Buffer.isBuffer(verifiedZipBytes) ? verifiedZipBytes : Buffer.from(verifiedZipBytes);
      } else if (verifiedAssetsDir) {
        const existingPath = resolveExistingZipPath(verifiedAssetsDir, release.id, release.version, release.commit_sha, filename);
        check(
          existingPath,
          "在 --verified-assets-dir 中找不到已核 ZIP 文件: " + path.join(verifiedAssetsDir, release.id, release.version, release.commit_sha, filename),
        );
        const diskBytes = fs.readFileSync(existingPath);
        verifySkillZipBuffer(diskBytes, plan.payload);
        zipBytes = diskBytes;
        auditedAssetPath = existingPath;
      } else if (reuseAssetsDir) {
        const existingPath = resolveExistingZipPath(reuseAssetsDir, release.id, release.version, release.commit_sha, filename);
        if (existingPath) {
          const diskBytes = fs.readFileSync(existingPath);
          verifySkillZipBuffer(diskBytes, plan.payload);
          zipBytes = diskBytes;
          auditedAssetPath = existingPath;
        } else {
          zipBytes = buildDeterministicZip(plan.payload);
        }
      } else {
        zipBytes = buildDeterministicZip(plan.payload);
      }
      const zipSize = zipBytes.length;
      const zipSha256 = sha256(zipBytes);
      const releaseTag = makeReleaseTag(release.id, release.version, release.commit_sha);
      const canonicalDownloadUrl = `https://github.com/${repoSlug}/releases/download/${encodeURIComponent(releaseTag)}/${encodeURIComponent(filename)}`;

      let releaseId = null;
      let assetId = null;
      let releaseImmutable = false;
      let apiUrl = null;
      let downloadUrl = canonicalDownloadUrl;

      if (scope === "github_release") {
        const receipt = findReceipt(receipts, repoSlug, release.id, release.version, release.commit_sha);
        check(
          receipt,
          release.id + "@" + release.version + "@" + release.commit_sha + " 处于 github_release 模式但缺少匹配仓库与完整三元组的上传回执",
        );
        const crossEnvHint =
          verifiedZipBytes == null && !auditedAssetPath
            ? "（若 ZIP 由不同 Node/zlib 环境构建，请通过 --assets-dir 或 --verified-assets-dir 传入已核 ZIP）"
            : "";
        check(Number.isSafeInteger(receipt.release_id) && receipt.release_id > 0, "回执缺少合法正整数 release_id");
        check(Number.isSafeInteger(receipt.asset_id) && receipt.asset_id > 0, "回执缺少合法正整数 asset_id");
        check(typeof receipt.release_tag === "string" && receipt.release_tag === releaseTag, "回执缺少或匹配失败 release_tag");
        check(typeof receipt.asset_name === "string" && receipt.asset_name === filename, "回执缺少或匹配失败 asset_name");
        check(Number.isSafeInteger(receipt.size) && receipt.size === zipSize, "回执缺少或匹配失败 size" + crossEnvHint);
        check(
          typeof receipt.sha256 === "string" && SHA64.test(receipt.sha256) && receipt.sha256 === zipSha256,
          "回执缺少或匹配失败 sha256" + crossEnvHint,
        );
        check(typeof receipt.release_immutable === "boolean", "回执缺少布尔字段 release_immutable");

        releaseId = receipt.release_id;
        assetId = receipt.asset_id;
        releaseImmutable = receipt.release_immutable;
        apiUrl = `https://api.github.com/repos/${repoSlug}/releases/assets/${assetId}`;
        if (receipt.api_url !== undefined) {
          check(receipt.api_url === apiUrl, "回执 api_url 与仓库及 asset_id 推导值不一致");
        }
        if (receipt.download_url !== undefined) {
          check(receipt.download_url === canonicalDownloadUrl, "回执 download_url 与仓库、tag 及文件名推导值不一致");
        }
      } else {
        check(!Array.isArray(receipts) || receipts.length === 0, "local_dry_run 模式不接受上传回执；请改用 github_release 模式");
      }

      return {
        entry: {
          ...base,
          kind: "skill_zip",
          filename,
          media_type: "application/zip",
          size: zipSize,
          sha256: zipSha256,
          ...(plan.readme ? { readme: plan.readme } : {}),
          files: fileList,
          github_asset: {
            repo: repoSlug,
            release_tag: releaseTag,
            release_id: releaseId,
            release_immutable: releaseImmutable,
            asset_id: assetId,
            asset_name: filename,
            api_url: apiUrl,
            download_url: downloadUrl,
          },
        },
        zipBytes,
        auditedAssetPath,
      };
    }

    const single = plan.payload[0];
    return {
      entry: {
        ...base,
        kind: "skill_file",
        filename: "SKILL.md",
        media_type: "application/octet-stream",
        size: single.bytes.length,
        sha256: sha256(single.bytes),
        ...(plan.readme ? { readme: plan.readme } : {}),
        files: fileList,
        github_blob: {
          repo: repoSlug,
          commit_sha: release.commit_sha,
          repo_path: single.repo_path,
          raw_url: rawGithubUrl(repoSlug, release.commit_sha, single.repo_path),
        },
      },
      zipBytes: null,
    };
  }

  if ((manifest.type === "channel" || manifest.type === "harness_adapter") && source === "official") {
    const execPlan = planOfficialExecutable(manifest, files, release, repoSlug);
    return {
      entry: {
        ...base,
        kind: "official_executable",
        archive: execPlan.archive,
        signature: execPlan.signature,
        publisher_key: execPlan.publisher_key,
        ...(execPlan.readme ? { readme: execPlan.readme } : {}),
      },
      zipBytes: null,
    };
  }

  if (manifest.type === "scenario" || manifest.type === "judge") {
    const plan = planAssessment(manifest, files, release, repoSlug);
    return {entry: {...base, kind: plan.kind, filename: plan.filename, files: plan.files,
      ...(plan.readme ? {readme: plan.readme} : {})}, zipBytes: null};
  }

  if (Object.hasOwn(NATIVE_ENTRYPOINTS, manifest.type)) {
    const nativePlan = planNativeFile(manifest, files, release, repoSlug);
    return {
      entry: {
        ...base,
        kind: "native_file",
        filename: nativePlan.filename,
        media_type: "application/json",
        size: nativePlan.size,
        sha256: nativePlan.sha256,
        ...(nativePlan.readme ? { readme: nativePlan.readme } : {}),
        files: nativePlan.files,
        github_blob: nativePlan.github_blob,
      },
      zipBytes: null,
    };
  }

  return null;
}

export function extractReleasesFromSnapshot(snapshot) {
  if (Array.isArray(snapshot?.releases)) return snapshot.releases;
  if (snapshot?.release && typeof snapshot.release === "object") return [snapshot.release];
  if (snapshot && typeof snapshot.id === "string" && typeof snapshot.version === "string" && typeof snapshot.commit_sha === "string") {
    return [snapshot];
  }
  throw Error("快照或索引文件缺少 releases[] 或 release 对象");
}

export function buildReleaseAssetsManifest({
  repoRoot,
  snapshot,
  repo,
  itemFilter = null,
  versionFilter = null,
  commitFilter = null,
  receipts = null,
  scope = "local_dry_run",
  assetsDir = null,
  verifiedAssetsDir = null,
  generatedAt = new Date().toISOString(),
}) {
  check(scope === "local_dry_run" || scope === "github_release", "scope 必须为 local_dry_run 或 github_release");
  if (scope === "local_dry_run") {
    check(!Array.isArray(receipts) || receipts.length === 0, "local_dry_run 模式不接受上传回执；请改用 github_release 模式");
  }
  const releases = extractReleasesFromSnapshot(snapshot).filter((row) => {
    if (itemFilter && row.id !== itemFilter) return false;
    if (versionFilter && row.version !== versionFilter) return false;
    if (commitFilter && row.commit_sha !== commitFilter) return false;
    return true;
  });
  check(releases.length > 0, "未匹配到任何可生成资产映射的发行记录");

  const repoSlug = normalizeRepoSlug(repo || snapshot?.repo || releases[0]?.repo || releases[0]?.repo_url || "shiko-ai/market-of-ai");
  const entries = [];
  const writtenAssets = [];
  const auditedAssets = [];
  const zipBuffers = new Map();

  const ordered = [...releases].sort(
    (a, b) => cmp(a.id, b.id) || cmp(a.version, b.version) || cmp(a.commit_sha, b.commit_sha),
  );

  for (const row of ordered) {
    const built = buildReleaseAssetEntry({
      repoRoot,
      repo: repoSlug,
      release: row,
      receipts,
      scope,
      verifiedAssetsDir,
      reuseAssetsDir: scope === "github_release" ? assetsDir : null,
    });
    if (!built) continue;
    entries.push(built.entry);
    if (built.zipBytes) {
      zipBuffers.set(`${row.id}@${row.version}@${row.commit_sha}`, built.zipBytes);
    }
    if (built.auditedAssetPath) {
      auditedAssets.push({
        id: row.id,
        version: row.version,
        commit_sha: row.commit_sha,
        filename: built.entry.filename,
        path: built.auditedAssetPath,
        size: built.entry.size,
        sha256: built.entry.sha256,
      });
    } else if (built.zipBytes && assetsDir) {
      const targetDir = path.join(assetsDir, row.id, row.version, row.commit_sha);
      fs.mkdirSync(targetDir, { recursive: true });
      const targetFile = path.join(targetDir, built.entry.filename);
      fs.writeFileSync(targetFile, built.zipBytes);
      writtenAssets.push({
        id: row.id,
        version: row.version,
        commit_sha: row.commit_sha,
        filename: built.entry.filename,
        path: targetFile,
        size: built.entry.size,
        sha256: built.entry.sha256,
      });
    }
  }

  return {
    manifest: {
      schema_version: SCHEMA_VERSION,
      format: FORMAT_ID,
      repo: repoSlug,
      scope,
      head_sha: SHA40.test(snapshot?.head_sha || "") ? snapshot.head_sha : null,
      generated_at: generatedAt,
      entry_count: entries.length,
      entries,
    },
    writtenAssets,
    auditedAssets,
    zipBuffers,
  };
}

export function verifyReleaseAssetsManifest({
  repoRoot,
  manifest,
  assetsDir = null,
  verifiedAssetsDir = null,
  receipts = null,
}) {
  check(manifest?.schema_version === SCHEMA_VERSION && manifest?.format === FORMAT_ID, "不支持的 release-assets 协议版本");
  check(REPO_SLUG.test(manifest.repo || ""), "顶层 repo 非法");
  check(manifest.scope === "local_dry_run" || manifest.scope === "github_release", "顶层 scope 非法");
  if (manifest.scope === "local_dry_run") {
    check(!Array.isArray(receipts) || receipts.length === 0, "local_dry_run 模式不接受上传回执；请改用 github_release 模式");
  }
  check(Array.isArray(manifest.entries) && manifest.entries.length === manifest.entry_count, "entries 与 entry_count 不一致");

  const hasSkillZip = manifest.entries.some((e) => e && e.kind === "skill_zip");
  if (manifest.scope === "github_release" && hasSkillZip) {
    check(Array.isArray(receipts) && receipts.length > 0, "github_release 映射校验必须提供外部上传回执 (--receipts)");
  }

  const zipDir = verifiedAssetsDir || assetsDir;
  const verified = [];
  const seenKeys = new Set();

  for (const entry of manifest.entries) {
    check(entry?.repo === manifest.repo, "条目 repo 与顶层仓库不一致: " + entry?.id);
    const key = `${entry.id}@${entry.version}@${entry.commit_sha}`;
    check(!seenKeys.has(key), "存在重复发行映射条目: " + key);
    seenKeys.add(key);

    let diskBytes = null;
    if (entry.kind === "skill_zip" && zipDir) {
      const filePath = resolveExistingZipPath(zipDir, entry.id, entry.version, entry.commit_sha, entry.filename);
      check(
        filePath,
        "找不到待校验的 ZIP 资产文件: " + path.join(zipDir, entry.id, entry.version, entry.commit_sha, entry.filename),
      );
      diskBytes = fs.readFileSync(filePath);
      check(
        diskBytes.length === entry.size && sha256(diskBytes) === entry.sha256,
        "磁盘 ZIP 文件字节或 SHA-256 与映射不符: " + filePath,
      );
    }

    const rebuilt = buildReleaseAssetEntry({
      repoRoot,
      repo: entry.repo,
      release: {
        id: entry.id,
        version: entry.version,
        commit_sha: entry.commit_sha,
        content_sha256: entry.content_sha256,
        dependency_lock: entry.dependency_lock,
        source: entry.source,
      },
      receipts: manifest.scope === "github_release" ? receipts : null,
      scope: manifest.scope,
      verifiedZipBytes: diskBytes,
    });
    check(rebuilt && rebuilt.entry.kind === entry.kind, "条目类型与 Git 树不符: " + key);
    check(JSON.stringify(rebuilt.entry) === JSON.stringify(entry), "映射条目与从 Git 树及外部回执重建结果不一致: " + key);

    verified.push({
      key,
      kind: entry.kind,
      size: entry.size ?? entry.archive?.size ?? 0,
      sha256: entry.sha256 ?? entry.archive?.sha256 ?? "",
    });
  }
  return { ok: true, count: verified.length, verified };
}

function parseCli(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--verify") {
      opts.verify = true;
      continue;
    }
    if (!token.startsWith("--")) throw Error("未知位置参数: " + token);
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw Error(token + " 缺少参数值");
    opts[token.slice(2)] = value;
  }
  return opts;
}

function main() {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const opts = parseCli(process.argv.slice(2));
  const repoRoot = path.resolve(opts.repo || defaultRoot);
  const assetsDir = opts["assets-dir"] ? path.resolve(opts["assets-dir"]) : null;
  const verifiedAssetsDir = opts["verified-assets-dir"] ? path.resolve(opts["verified-assets-dir"]) : null;

  if (opts.verify) {
    check(opts.in, "--verify 模式必须指定 --in <release-assets.json>");
    const manifest = JSON.parse(fs.readFileSync(path.resolve(opts.in), "utf8"));
    const verifyReceipts = opts.receipts ? JSON.parse(fs.readFileSync(path.resolve(opts.receipts), "utf8")) : null;
    const result = verifyReleaseAssetsManifest({
      repoRoot,
      manifest,
      assetsDir,
      verifiedAssetsDir,
      receipts: Array.isArray(verifyReceipts) ? verifyReceipts : verifyReceipts?.receipts || null,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const snapshotPath = path.resolve(opts.snapshot || path.join(repoRoot, "manifest.json"));
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
  const receipts = opts.receipts ? JSON.parse(fs.readFileSync(path.resolve(opts.receipts), "utf8")) : null;
  const { manifest, writtenAssets, auditedAssets, zipBuffers } = buildReleaseAssetsManifest({
    repoRoot,
    snapshot,
    repo: opts["repo-slug"] || null,
    itemFilter: opts.item || null,
    versionFilter: opts.version || null,
    commitFilter: opts.commit || null,
    receipts: Array.isArray(receipts) ? receipts : receipts?.receipts || null,
    scope: opts.scope || "local_dry_run",
    assetsDir,
    verifiedAssetsDir,
  });

  if (opts.out) {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + "\n");
  }
  if (opts["zip-out"]) {
    const zipEntries = manifest.entries.filter((e) => e.kind === "skill_zip");
    check(zipEntries.length === 1, "--zip-out 仅适用于单条 skill_zip 生成");
    const e = zipEntries[0];
    const zipBytes = zipBuffers.get(`${e.id}@${e.version}@${e.commit_sha}`);
    check(zipBytes, "缺少待输出的 ZIP 字节");
    const zipOut = path.resolve(opts["zip-out"]);
    fs.mkdirSync(path.dirname(zipOut), { recursive: true });
    fs.writeFileSync(zipOut, zipBytes);
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        scope: manifest.scope,
        entry_count: manifest.entry_count,
        written_assets: writtenAssets,
        audited_assets: auditedAssets,
      },
      null,
      2,
    ),
  );
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error("✗ " + err.message);
    process.exit(1);
  }
}
