import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256 } from "./catalog.mjs";
import { canonicalCommunityArchive } from "./community-release.mjs";

function run(program, args, options = {}) {
  return execFileSync(program, args, { encoding: "utf8", timeout: 300_000, stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
}

export function validateCommunityBuildLock(lockText) {
  // Match complete source keys and protocols. A pnpm setting such as excludeLinksFromLockfile is not a file URL.
  if (/\b(?:tarball|repo|directory|commit|path|type|file|link|workspace|git|https?):/im.test(lockText) ||
    lockText.split(/\r?\n/).some(line => /\bresolution:/.test(line) && !/\bintegrity: sha(?:256|384|512)-[A-Za-z0-9+/=]+/.test(line))) {
    throw Error("复建依赖须锁定到登记软件包及其 integrity 摘要");
  }
}

function rebuild(manifest, archive) {
  const provenance = manifest.provenance;
  const image = process.env.MARKET_COMMUNITY_BUILD_IMAGE;
  if (!image || !/^[a-z0-9._:/-]+@sha256:[0-9a-f]{64}$/.test(image)) {
    throw Error("CI 复建需要配置按摘要固定的 MARKET_COMMUNITY_BUILD_IMAGE（含 pnpm 和构建工具）");
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agora-community-rebuild-"));
  const repo = path.join(root, "source"), seed = path.join(root, "seed"), store = path.join(root, "store");
  const output = path.join(root, "output");
  try {
    for (const dir of [repo, seed, store, output]) fs.mkdirSync(dir);
    const git = (...args) => run("git", ["-C", repo, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    git("init", "-q");
    git("fetch", "--no-tags", "--depth=1", "https://github.com/" + provenance.source_repo + ".git", provenance.source_commit);
    git("checkout", "-q", "--detach", "FETCH_HEAD");
    if (git("rev-parse", "HEAD") !== provenance.source_commit) throw Error("复建源码提交与证明不一致");
    const source = fs.realpathSync(path.join(repo, provenance.source_path));
    const lockfile = path.join(source, "pnpm-lock.yaml");
    if (!source.startsWith(fs.realpathSync(repo) + path.sep) || !fs.lstatSync(lockfile).isFile()) throw Error("缺少包内普通依赖锁文件");
    const lock = fs.readFileSync(lockfile);
    if (sha256(lock) !== provenance.lockfile_sha256) throw Error("复建依赖锁摘要不一致");
    // Prefetch reads only the pinned lockfile. Source-controlled .npmrc,
    // pnpm hooks, and lifecycle scripts are unavailable to the networked step.
    const lockText = lock.toString("utf8");
    validateCommunityBuildLock(lockText);
    fs.writeFileSync(path.join(seed, "pnpm-lock.yaml"), lock);
    fs.writeFileSync(path.join(seed, "package.json"), "{}\n");
    run("docker", ["pull", image]);
    const base = ["run", "--rm", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
      "--pids-limit=128", "--memory=1g", "--cpus=2", "--user", process.getuid() + ":" + process.getgid(),
      "--tmpfs", "/tmp:rw,exec", "-e", "HOME=/tmp"];
    const mount = (from, to, writable) => ["--mount", "type=bind,src=" + fs.realpathSync(from) + ",dst=" + to + (writable ? "" : ",readonly")];
    const audit = /\bresolution:/.test(lockText) ? "; pnpm audit --audit-level=high --registry=https://registry.npmjs.org/" : "";
    run("docker", [...base, ...mount(seed, "/seed", false), ...mount(store, "/store", true), image, "sh", "-ceu",
      "mkdir /tmp/fetch; cp /seed/* /tmp/fetch/; cd /tmp/fetch; pnpm fetch --frozen-lockfile --ignore-scripts --store-dir=/store --registry=https://registry.npmjs.org/" + audit]);
    run("docker", [...base, "--network=none", ...mount(repo, "/source", false), ...mount(store, "/store", false),
      ...mount(output, "/output", true), "-e", "SOURCE_DATE_EPOCH=" + git("show", "-s", "--format=%ct"), image, "sh", "-ceu",
      'mkdir /tmp/work /tmp/store; cp -R /source/. /tmp/work/; cp -R /store/. /tmp/store/; ' +
      'cd "/tmp/work/$1"; pnpm install --offline --frozen-lockfile --ignore-scripts --store-dir=/tmp/store; ' +
      'pnpm list --json --depth=Infinity > /output/sbom.json; cd /tmp/work; export OUTPUT=/output; sh -ceu "$2"',
      "agora-rebuild", provenance.source_path, provenance.build.replace(/(^|\s)OUTPUT(?=$|\s)/g, "$1/output")]);
    const names = fs.readdirSync(output).filter(name => name.endsWith(".tar.gz"));
    if (names.length !== 1) throw Error("独立复建须得到一份归档");
    const file = path.join(output, names[0]);
    if (!fs.lstatSync(file).isFile()) throw Error("复建归档必须是普通文件");
    const rebuilt = fs.readFileSync(file);
    if (sha256(rebuilt) !== sha256(archive) &&
      !isDeepStrictEqual(canonicalCommunityArchive(rebuilt), canonicalCommunityArchive(archive))) {
      throw Error("复建归档的规范文件清单与投稿归档不匹配");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

export function verifyCommunityBuild(item) {
  const { manifest, absDir } = item;
  const provenance = manifest.provenance;
  const archive = path.join(absDir, manifest.entrypoints.plugin);
  if (provenance.build_mode === "github_attestation") {
    run("gh", ["attestation", "verify", archive, "--bundle", path.join(absDir, manifest.entrypoints.provenance),
      "--repo", provenance.source_repo, "--signer-workflow", provenance.source_repo + "/" + provenance.workflow,
      "--cert-oidc-issuer", "https://token.actions.githubusercontent.com", "--source-digest", provenance.source_commit,
      "--predicate-type", "https://slsa.dev/provenance/v1"]);
  } else {
    rebuild(manifest, fs.readFileSync(archive));
  }
}
