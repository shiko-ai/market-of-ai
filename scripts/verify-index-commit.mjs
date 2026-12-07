#!/usr/bin/env node
/**
 * Independently verifies a newly generated Agora index commit (`manifest.json` & `owners.json`)
 * before attaching `market/pr-validate` to that commit SHA and fast-forwarding `main`.
 *
 * Proves:
 *   1. `index_sha` is a single-parent child of `source_sha`, and `base_sha` is an ancestor of `source_sha`.
 *   2. Only `manifest.json` and/or `owners.json` changed between `source_sha` and `index_sha`.
 *   3. `validate.mjs --all` passes on a clean checkout of `index_sha` itself.
 *   4. Two independent deterministic rebuilds from `base_sha` -> `source_sha` produce identical
 *      `manifest.json`, `owners.json`, and full Git tree OID matching `index_sha^{tree}`.
 *   5. `manifest.json` records the deterministic `head_sha` (an ancestor of `source_sha`,
 *      equal to `source_sha` for catalog commits or the prior catalog commit for docs-only catch-up)
 *      and matches `owners.json`.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED_INDEX_FILES = new Set(["manifest.json", "owners.json"]);
const SHA40 = /^[0-9a-f]{40}$/;

function check(ok, message) {
  if (!ok) throw Error(message);
}

function git(cwd, args, encoding = "utf8") {
  return execFileSync("git", ["--no-replace-objects", ...args], {
    cwd,
    encoding,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 ** 2,
  });
}

function rebuildOnce(sourceRepo, baseSha, sourceSha, workDir) {
  git(workDir, ["clone", "--quiet", "--no-local", sourceRepo, "repo"]);
  const dir = path.join(workDir, "repo");
  git(dir, ["checkout", "--quiet", "--detach", sourceSha]);
  execFileSync(
    process.execPath,
    [path.join(dir, "scripts", "build-manifest.mjs"), "--repo", dir, "--base-ref", baseSha, "--source-ref", sourceSha],
    { cwd: dir, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, stdio: ["ignore", "pipe", "pipe"] },
  );
  git(dir, ["add", "manifest.json", "owners.json"]);
  const treeSha = git(dir, ["write-tree"]).trim();
  const manifestBytes = fs.readFileSync(path.join(dir, "manifest.json"));
  const ownersBytes = fs.readFileSync(path.join(dir, "owners.json"));
  return { treeSha, manifestBytes, ownersBytes };
}

export function verifyIndexCommit({ repoRoot, baseRef, sourceRef, indexRef = "HEAD" }) {
  const root = path.resolve(repoRoot || ".");
  check(baseRef && sourceRef && indexRef, "必须提供 --base-ref、--source-ref 与 --index-ref");

  const baseSha = git(root, ["rev-parse", "--verify", baseRef + "^{commit}"]).trim();
  const sourceSha = git(root, ["rev-parse", "--verify", sourceRef + "^{commit}"]).trim();
  const indexSha = git(root, ["rev-parse", "--verify", indexRef + "^{commit}"]).trim();
  check(SHA40.test(baseSha) && SHA40.test(sourceSha) && SHA40.test(indexSha), "提交 SHA 格式非法");

  // 1. Strict lineage: base <= source, and index is a single-parent child of source.
  git(root, ["merge-base", "--is-ancestor", baseSha, sourceSha]);
  const parentLine = git(root, ["rev-list", "--parents", "-n", "1", indexSha]).trim().split(/\s+/);
  check(
    parentLine.length === 2 && parentLine[0] === indexSha && parentLine[1] === sourceSha,
    `索引提交 ${indexSha} 必须以源提交 ${sourceSha} 为唯一父提交`,
  );

  // 2. Strict file scope: ONLY manifest.json and/or owners.json may change.
  const changedFiles = git(root, ["diff", "--no-renames", "--name-only", sourceSha, indexSha])
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  check(changedFiles.length > 0, "索引提交未包含 manifest.json 或 owners.json 改动");
  const illegal = changedFiles.filter((file) => !ALLOWED_INDEX_FILES.has(file));
  check(illegal.length === 0, "索引提交包含非索引文件改动: " + illegal.join(", "));

  const committedTreeSha = git(root, ["rev-parse", indexSha + "^{tree}"]).trim();
  const committedManifestBytes = git(root, ["show", indexSha + ":manifest.json"], null);
  const committedOwnersBytes = git(root, ["show", indexSha + ":owners.json"], null);

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agora-verify-index-"));
  try {
    // 3. Validate full repository content on a clean checkout of indexSha itself.
    const validateDir = path.join(scratch, "validate");
    git(scratch, ["clone", "--quiet", "--no-local", root, validateDir]);
    git(validateDir, ["checkout", "--quiet", "--detach", indexSha]);
    execFileSync(
      process.execPath,
      [path.join(validateDir, "scripts", "validate.mjs"), "--all", "--root", validateDir],
      { cwd: validateDir, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, stdio: ["ignore", "pipe", "pipe"] },
    );

    // 4. Two independent deterministic rebuilds from baseSha -> sourceSha must yield the exact same tree & bytes as indexSha.
    const workA = path.join(scratch, "rebuild-a");
    const workB = path.join(scratch, "rebuild-b");
    fs.mkdirSync(workA);
    fs.mkdirSync(workB);
    const rebuildA = rebuildOnce(root, baseSha, sourceSha, workA);
    const rebuildB = rebuildOnce(root, baseSha, sourceSha, workB);

    check(
      rebuildA.treeSha === rebuildB.treeSha &&
        rebuildA.manifestBytes.equals(rebuildB.manifestBytes) &&
        rebuildA.ownersBytes.equals(rebuildB.ownersBytes),
      "两次独立索引重建结果不一致",
    );
    check(
      rebuildA.treeSha === committedTreeSha,
      `索引提交完整树 ${committedTreeSha} 与独立重建树 ${rebuildA.treeSha} 不一致`,
    );
    check(committedManifestBytes.equals(rebuildA.manifestBytes), "索引提交 manifest.json 与独立重建字节不一致");
    check(committedOwnersBytes.equals(rebuildA.ownersBytes), "索引提交 owners.json 与独立重建字节不一致");

    // 5. Semantic consistency checks on committed manifest.json & owners.json.
    // For docs/workflow-only catch-up commits after an unindexed catalog commit, `manifest.head_sha`
    // stays pinned to the last catalog-changing ancestor while `index_sha` has `sourceSha` as its sole parent.
    const manifest = JSON.parse(committedManifestBytes.toString("utf8"));
    const rebuiltManifest = JSON.parse(rebuildA.manifestBytes.toString("utf8"));
    const owners = JSON.parse(committedOwnersBytes.toString("utf8"));
    check(
      SHA40.test(manifest.head_sha) && manifest.head_sha === rebuiltManifest.head_sha,
      `manifest.head_sha (${manifest.head_sha}) 与独立重建结果 (${rebuiltManifest.head_sha}) 不一致`,
    );
    git(root, ["merge-base", "--is-ancestor", manifest.head_sha, sourceSha]);
    check(Number.isInteger(manifest.catalog_revision) && manifest.catalog_revision >= 1, "catalog_revision 非法");
    check(Array.isArray(manifest.items) && manifest.items.length === manifest.item_count, "items 与 item_count 不一致");
    const expectedOwners = Object.fromEntries(manifest.items.map((item) => [item.id, item.owner_github]));
    check(JSON.stringify(owners) === JSON.stringify(expectedOwners), "owners.json 与 manifest.json.items 不一致");

    return {
      ok: true,
      index_sha: indexSha,
      source_sha: sourceSha,
      base_sha: baseSha,
      manifest_head_sha: manifest.head_sha,
      tree_sha: committedTreeSha,
      catalog_revision: manifest.catalog_revision,
      item_count: manifest.item_count,
      changed_files: changedFiles,
    };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function parseCli(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) throw Error("未知位置参数: " + token);
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw Error(token + " 缺少参数值");
    opts[token.slice(2)] = value;
  }
  return opts;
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
    const opts = parseCli(process.argv.slice(2));
    const result = verifyIndexCommit({
      repoRoot: opts.repo || path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
      baseRef: opts["base-ref"],
      sourceRef: opts["source-ref"],
      indexRef: opts["index-ref"] || "HEAD",
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error("✗ " + err.message);
    process.exit(1);
  }
}
