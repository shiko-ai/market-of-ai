import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { maxPackageBytes, packageFilesHash, sha256, validVersion } from "./catalog.mjs";

export const skillEntry = "payload/SKILL.md";
const sha = /^[0-9a-f]{40}$/;
const digest = /^[0-9a-f]{64}$/;
export const githubLogin = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;
export const githubId = /^[1-9][0-9]{0,19}$/;
const skillId = /^skills\/[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
const record = value => value && typeof value === "object" && !Array.isArray(value);
const check = (ok, message) => { if (!ok) throw Error(message); };

export function safeSkillPath(value) {
  return typeof value === "string" && !/[\\:\x00-\x1f\x7f]/.test(value) && value.split("/").every(part =>
    part && part !== "." && part !== ".." && part.toLowerCase() !== ".git" && part !== ".DS_Store" && !part.startsWith(".shiko-"));
}

export const skillSubtreeDigest = files => sha256(JSON.stringify(["agora-package-v1", packageFilesHash(files), []]));
export const v5Skill = manifest => manifest.type === "skill" && manifest.entrypoints?.skill === skillEntry;

function checkLinks(files) {
  const byPath = new Map(files.map(file => [file.path, file]));
  const dirs = new Set();
  for (const file of files) {
    for (let parent = path.posix.dirname(file.path); parent !== "."; parent = path.posix.dirname(parent)) dirs.add(parent);
  }
  for (const origin of files.filter(file => file.mode === "120000")) {
    let remaining = origin.path.split("/"), current = "", hops = 0;
    while (remaining.length) {
      current = path.posix.join(current, remaining.shift());
      const file = byPath.get(current);
      if (file?.mode === "120000") {
        const target = file.bytes.toString("utf8");
        check(target && !path.posix.isAbsolute(target) && !/[\\:\x00-\x1f\x7f]/.test(target), "Skill 符号链接必须位于 payload 内: " + origin.path);
        const next = path.posix.join(path.posix.dirname(current), target);
        check(safeSkillPath(next) && ++hops <= 40, "Skill 符号链接越界或循环: " + origin.path);
        remaining = [...next.split("/"), ...remaining];
        current = "";
      } else check(dirs.has(current) || (file && !remaining.length), "Skill 符号链接目标无效: " + origin.path);
    }
  }
}

export function sealedSkillPayload(manifest, files) {
  if (manifest.type !== "skill") return;
  if (!v5Skill(manifest)) {
    check(!files.some(file => file.path.startsWith("payload/")) && !manifest.upstream?.repository && !manifest.forked_from,
      "封存 Skill 必须声明 entrypoints.skill = payload/SKILL.md");
    return;
  }
  check(files.every(file => file.path === "manifest.json" || file.path === "readme.md" || file.path.startsWith("payload/")),
    "封存 Skill 的作者文件必须位于 payload/ 内");
  check(files.some(file => file.path === "readme.md" && file.mode !== "120000"), "封存 Skill 缺少根 readme.md");
  const payload = files.filter(file => file.path.startsWith("payload/")).map(file => ({ ...file, path: file.path.slice(8) }));
  check(payload.every(file => safeSkillPath(file.path) && /^(100644|100755|120000)$/.test(file.mode)), "Skill payload 含非法路径或模式");
  check(payload.some(file => file.path === "SKILL.md" && file.mode !== "120000"), "Skill payload 缺少普通文件 SKILL.md");
  checkLinks(payload);
  const owner = manifest.owner_github;
  check(owner === "official" || (typeof owner === "string" && githubLogin.test(owner) && typeof manifest.owner_github_id === "string" && githubId.test(manifest.owner_github_id)),
    "社区 Skill 必须声明 GitHub 作者与字符串 owner_github_id");
  if (manifest.upstream !== undefined) {
    const upstream = manifest.upstream;
    const match = typeof upstream?.repository === "string" && /^([^/]+)\/([a-z0-9_.-]{1,100})$/i.exec(upstream.repository);
    check(record(upstream) && match && githubLogin.test(match[1]) && ![".", ".."].includes(match[2]) &&
      (upstream.path === "" || safeSkillPath(upstream.path)) && typeof upstream.commit === "string" && sha.test(upstream.commit) &&
      typeof upstream.subtree_sha256 === "string" && digest.test(upstream.subtree_sha256), "Skill upstream 必须为 GitHub 固定提交、相对路径与子树摘要");
    check(skillSubtreeDigest(payload) === upstream.subtree_sha256, "Skill upstream.subtree_sha256 与 payload 不一致");
  }
  if (manifest.forked_from !== undefined) {
    const source = manifest.forked_from;
    check(record(source) && typeof source.id === "string" && skillId.test(source.id) && source.id !== manifest.id &&
      validVersion(source.version) && typeof source.commit === "string" && sha.test(source.commit) &&
      typeof source.owner_github === "string" && githubLogin.test(source.owner_github), "forked_from 必须保留不同资源的固定版本、提交与原作者");
  }
  return payload;
}

export function readUpstreamSkill(upstream, fixtureRepos = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-upstream-"));
  const git = (args, encoding = "utf8") => execFileSync("git", ["--no-replace-objects", ...args], {
    cwd: dir, encoding, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 90_000,
    maxBuffer: args[0] === "cat-file" && args[1] === "blob" ? maxPackageBytes : 64 * 1024 ** 2,
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const local = Object.hasOwn(fixtureRepos, upstream.repository) ? fixtureRepos[upstream.repository] : undefined;
    const origin = local ? path.resolve(local) : "https://github.com/" + upstream.repository + ".git";
    git(["init", "--bare", "--quiet", "."]);
    git(["-c", "protocol.allow=never", "-c", `protocol.${local ? "file" : "https"}.allow=always`, "-c", "http.followRedirects=false",
      "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--depth=1", "--", origin, upstream.commit]);
    check(git(["rev-parse", "FETCH_HEAD"]).trim() === upstream.commit, "作者仓返回了不同提交");
    const prefix = upstream.path ? upstream.path + "/" : "";
    return git(["--literal-pathspecs", "ls-tree", "-r", "-z", upstream.commit, "--", ...(upstream.path ? [upstream.path] : [])])
      .split("\0").filter(Boolean).map(line => {
        const tab = line.indexOf("\t"), [mode, type, object] = line.slice(0, tab).split(" ");
        const full = line.slice(tab + 1), name = full.slice(prefix.length);
        check(tab !== -1 && type === "blob" && /^(100644|100755|120000)$/.test(mode) && sha.test(object) &&
          full.startsWith(prefix) && safeSkillPath(name), "作者 Skill 路径含不支持的文件对象");
        return { path: name, mode, bytes: git(["cat-file", "blob", object], null) };
      });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
