#!/usr/bin/env node
/**
 * Cloudstone Market public release publisher & verifier.
 *
 * Bridges reviewed `manifest.json` commits to verifiable `release-assets.json`
 * (`agora-release-assets-v1`, `scope=github_release`), immutable GitHub Release
 * assets for multi-file `skill_zip` entries, and optional downstream sync/readback.
 *
 * Usage:
 *   node scripts/market-release.mjs --publish-missing
 *   node scripts/market-release.mjs --verify-only
 *   node scripts/market-release.mjs --dry-run
 *   node scripts/market-release.mjs --notify-sync --verify-origin https://hikoohq.com
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "./catalog.mjs";
import {
  buildReleaseAssetsManifest,
  makeReleaseTag,
  verifyReleaseAssetsManifest,
} from "./release-assets.mjs";

export const RECEIPTS_SCHEMA_VERSION = "1.0";

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function check(ok, message) {
  if (!ok) throw Error(message);
}

export function receiptKey(entry) {
  return `${entry.repo}|${entry.id}|${entry.version}|${entry.commit_sha}`;
}

export function loadReceiptsFile(filePath, defaultRepo = "shiko-ai/market-of-ai") {
  if (!filePath || !fs.existsSync(filePath)) {
    return { schema_version: RECEIPTS_SCHEMA_VERSION, repo: defaultRepo, receipts: [] };
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (Array.isArray(parsed)) {
    return { schema_version: RECEIPTS_SCHEMA_VERSION, repo: defaultRepo, receipts: parsed };
  }
  check(parsed && typeof parsed === "object" && Array.isArray(parsed.receipts), "release-receipts.json 格式无效：缺少 receipts 数组");
  return {
    schema_version: parsed.schema_version || RECEIPTS_SCHEMA_VERSION,
    repo: parsed.repo || defaultRepo,
    receipts: parsed.receipts,
  };
}

export function mergeReceipts(existing = [], added = []) {
  const byKey = new Map();
  for (const row of existing) {
    byKey.set(receiptKey(row), row);
  }
  for (const row of added) {
    const key = receiptKey(row);
    const prev = byKey.get(key);
    if (prev && JSON.stringify(prev) !== JSON.stringify(row)) {
      throw Error(`不可变资产回执冲突: ${key}`);
    }
    byKey.set(key, row);
  }
  return [...byKey.values()].sort(
    (a, b) => cmp(a.id, b.id) || cmp(a.version, b.version) || cmp(a.commit_sha, b.commit_sha),
  );
}

export function findMissingSkillZips(entries, receipts = []) {
  const known = new Set(receipts.map(receiptKey));
  return entries.filter((entry) => entry.kind === "skill_zip" && !known.has(receiptKey(entry)));
}

export function receiptFromGitHubRelease(repoSlug, entry, releaseJson, { allowCrossEnvBytes = false } = {}) {
  const expectedTag = makeReleaseTag(entry.id, entry.version, entry.commit_sha);
  check(releaseJson && typeof releaseJson === "object", "GitHub Release 响应为空");
  check(Number.isSafeInteger(releaseJson.id) && releaseJson.id > 0, "GitHub Release 缺少有效 id");
  check(!releaseJson.draft, `GitHub Release ${expectedTag} 仍处于 draft 状态`);
  check(
    releaseJson.immutable === true,
    `GitHub Release ${expectedTag} 未启用不可变状态 (immutable=false)；请先在仓库设置中开启 Immutable Releases`,
  );
  check(releaseJson.tag_name === expectedTag, `GitHub Release tag 不匹配: 期望 ${expectedTag}, 实际 ${releaseJson.tag_name}`);

  const assets = Array.isArray(releaseJson.assets) ? releaseJson.assets : [];
  const asset = assets.find((a) => a && a.name === entry.filename && a.state === "uploaded");
  check(asset, `GitHub Release ${expectedTag} 中未找到已上传资产 ${entry.filename}`);
  check(Number.isSafeInteger(asset.id) && asset.id > 0, `资产 ${entry.filename} 缺少有效 asset_id`);
  check(
    typeof asset.digest === "string" && /^sha256:[0-9a-f]{64}$/.test(asset.digest),
    `资产 ${entry.filename} 缺少有效 sha256 摘要: ${asset.digest}`,
  );
  const assetSha = asset.digest.slice("sha256:".length);
  if (!allowCrossEnvBytes) {
    check(asset.size === entry.size, `资产 ${entry.filename} 大小不匹配: 期望 ${entry.size}, 实际 ${asset.size}`);
    check(assetSha === entry.sha256, `资产 ${entry.filename} SHA-256 不匹配: 期望 ${entry.sha256}, 实际 ${assetSha}`);
  }

  const canonicalApiUrl = `https://api.github.com/repos/${repoSlug}/releases/assets/${asset.id}`;
  const canonicalDownloadUrl = `https://github.com/${repoSlug}/releases/download/${encodeURIComponent(expectedTag)}/${encodeURIComponent(entry.filename)}`;
  if (asset.browser_download_url) {
    check(
      asset.browser_download_url === canonicalDownloadUrl,
      `资产下载地址与预期不符: ${asset.browser_download_url}`,
    );
  }

  return {
    repo: repoSlug,
    id: entry.id,
    version: entry.version,
    commit_sha: entry.commit_sha,
    release_id: releaseJson.id,
    release_tag: expectedTag,
    release_immutable: true,
    asset_id: asset.id,
    asset_name: entry.filename,
    size: asset.size,
    sha256: assetSha,
    api_url: canonicalApiUrl,
    download_url: canonicalDownloadUrl,
  };
}

export function buildSyncPayload(manifest, triggeredAt = new Date().toISOString()) {
  return JSON.stringify({
    repo: manifest.repo,
    head_sha: manifest.head_sha,
    catalog_revision: manifest.catalog_revision,
    triggered_at: triggeredAt,
  });
}

export function signWebhookBody(secret, payload) {
  return "sha256=" + crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

function runGh(args, { allowError = false } = {}) {
  try {
    return execFileSync("gh", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    if (allowError) return null;
    const stderr = err.stderr ? String(err.stderr).trim() : err.message;
    throw Error(`gh ${args.slice(0, 3).join(" ")} 失败: ${stderr}`);
  }
}

function ensureImmutableReleasesEnabled(repoSlug) {
  const raw = runGh(["api", `repos/${repoSlug}/immutable-releases`]);
  const info = JSON.parse(raw);
  check(
    info.enabled === true,
    `仓库 ${repoSlug} 尚未开启 Immutable Releases（当前 enabled=${info.enabled}）。请先执行: gh api -X PUT repos/${repoSlug}/immutable-releases`,
  );
}

function getReleaseByTag(repoSlug, tag) {
  const raw = runGh(["api", `repos/${repoSlug}/releases/tags/${encodeURIComponent(tag)}`], { allowError: true });
  if (!raw) return null;
  return JSON.parse(raw);
}

function publishSkillZipRelease(repoSlug, entry, zipBytes) {
  const tag = makeReleaseTag(entry.id, entry.version, entry.commit_sha);
  const existing = getReleaseByTag(repoSlug, tag);
  if (existing) {
    return receiptFromGitHubRelease(repoSlug, entry, existing, { allowCrossEnvBytes: true });
  }

  ensureImmutableReleasesEnabled(repoSlug);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "market-release-zip-"));
  try {
    const zipPath = path.join(tmpDir, entry.filename);
    fs.writeFileSync(zipPath, zipBytes);

    const notes = [
      `Reviewed multi-file Skill archive for \`${entry.id}@${entry.version}\`.`,
      "",
      `- Commit: \`${entry.commit_sha}\``,
      `- Package digest: \`${entry.content_sha256}\``,
      `- Archive: \`${entry.filename}\` (${entry.size} bytes, \`sha256:${entry.sha256}\`)`,
    ].join("\n");

    // 1) Create draft release pinned to the exact reviewed commit and attach the deterministic ZIP.
    runGh([
      "release",
      "create",
      tag,
      zipPath,
      "--repo",
      repoSlug,
      "--target",
      entry.commit_sha,
      "--draft",
      "--title",
      `${entry.id}@${entry.version}`,
      "--notes",
      notes,
    ]);

    // 2) Publish the draft release so GitHub seals it as immutable.
    runGh(["release", "edit", tag, "--repo", repoSlug, "--draft=false"]);

    // 3) Re-read release metadata from GitHub API and verify immutability + asset digest.
    const published = getReleaseByTag(repoSlug, tag);
    check(published, `发布后未能读取 GitHub Release: ${tag}`);
    return receiptFromGitHubRelease(repoSlug, entry, published);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function downloadFile(url) {
  const headers = { Accept: "application/octet-stream" };
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";
  if (token && url.startsWith("https://api.github.com/")) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, { headers, redirect: "follow" });
  if (!res.ok) {
    throw Error(`下载 ${url} 失败: HTTP ${res.status}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Populate a temp verified-assets directory so release-assets.mjs can audit ZIP
 * contents even across OS/Node zlib implementations.
 */
async function stageSkillZipAssets(dryManifest, zipBuffers, receipts) {
  const skillZips = dryManifest.entries.filter((e) => e.kind === "skill_zip");
  if (skillZips.length === 0) return null;

  const receiptByKey = new Map(receipts.map((r) => [receiptKey(r), r]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "market-release-verify-"));
  try {
    for (const entry of skillZips) {
      const receipt = receiptByKey.get(receiptKey(entry));
      check(receipt, `缺少 skill_zip 回执: ${entry.id}@${entry.version}`);
      const targetDir = path.join(dir, entry.id, entry.version, entry.commit_sha);
      fs.mkdirSync(targetDir, { recursive: true });
      const targetFile = path.join(targetDir, entry.filename);

      const localZip = zipBuffers.get(`${entry.id}@${entry.version}@${entry.commit_sha}`);
      if (localZip && localZip.length === receipt.size && sha256(localZip) === receipt.sha256) {
        fs.writeFileSync(targetFile, localZip);
      } else {
        const downloaded = await downloadFile(receipt.download_url);
        check(
          downloaded.length === receipt.size && sha256(downloaded) === receipt.sha256,
          `下载的不可变 ZIP 资产与回执不一致: ${receipt.download_url}`,
        );
        fs.writeFileSync(targetFile, downloaded);
      }
    }
    return dir;
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

export async function notifySyncWebhook(webhookUrl, webhookSecret, snapshot) {
  const payload = buildSyncPayload(snapshot);
  const sig = signWebhookBody(webhookSecret, payload);
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Market-Signature": sig,
    },
    body: payload,
  });
  const text = await res.text();
  if (!res.ok) {
    throw Error(`市场同步 webhook 失败 (HTTP ${res.status}): ${text}`);
  }
  return { status: res.status, body: text };
}

export async function verifyPublicReadback(origin, releaseAssetsManifest) {
  const base = origin.trim().replace(/\/+$/, "");
  const taxRes = await fetch(`${base}/api/market/taxonomy`, { headers: { Accept: "application/json" } });
  const taxText = await taxRes.text();
  check(taxRes.ok, `回读 /api/market/taxonomy 失败: HTTP ${taxRes.status} ${taxText}`);
  const taxJson = JSON.parse(taxText);
  check(taxJson.catalog_ready === true, `/api/market/taxonomy 返回 catalog_ready=${taxJson.catalog_ready}`);

  const checked = [];
  const sampleSingle = releaseAssetsManifest.entries.find((e) => e.kind === "native_file" || e.kind === "skill_file");
  const sampleZip = releaseAssetsManifest.entries.find((e) => e.kind === "skill_zip");
  for (const sample of [sampleSingle, sampleZip].filter(Boolean)) {
    const query = new URLSearchParams({
      id: sample.id,
      commit: sample.commit_sha,
      version: sample.version,
    });
    const res = await fetch(`${base}/api/market/download?${query.toString()}`);
    check(res.ok, `回读下载 ${sample.id}@${sample.version} 失败: HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const digest = sha256(bytes);
    check(
      bytes.length === sample.size && digest === sample.sha256,
      `回读下载 ${sample.id}@${sample.version} 校验失败: size=${bytes.length}/${sample.size}, sha256=${digest}/${sample.sha256}`,
    );
    checked.push({ id: sample.id, version: sample.version, kind: sample.kind, size: bytes.length, sha256: digest });
  }
  return { ok: true, origin: base, catalog_ready: true, checked };
}

function parseCli(argv) {
  const opts = {};
  const flags = new Set(["publish-missing", "dry-run", "notify-sync", "verify-only"]);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) throw Error("未知位置参数: " + token);
    const key = token.slice(2);
    if (flags.has(key)) {
      opts[key] = true;
      continue;
    }
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw Error(token + " 缺少参数值");
    opts[key] = value;
  }
  return opts;
}

async function main() {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const opts = parseCli(process.argv.slice(2));
  const repoRoot = path.resolve(opts.repo || defaultRoot);
  const snapshotPath = path.resolve(opts.snapshot || path.join(repoRoot, "manifest.json"));
  const receiptsPath = path.resolve(opts.receipts || path.join(repoRoot, "release-receipts.json"));
  const outPath = path.resolve(opts.out || path.join(repoRoot, "release-assets.json"));

  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
  const repoSlug = opts["repo-slug"] || snapshot.repo || "shiko-ai/market-of-ai";

  // 1) Dry-run scan from pinned Git trees to discover all entries & deterministic skill ZIPs.
  const dry = buildReleaseAssetsManifest({
    repoRoot,
    snapshot,
    repo: repoSlug,
    scope: "local_dry_run",
  });

  const receiptsDoc = loadReceiptsFile(receiptsPath, repoSlug);

  if (opts["verify-only"]) {
    check(fs.existsSync(outPath), `找不到待校验的发行映射文件: ${outPath}`);
    const existingManifest = JSON.parse(fs.readFileSync(outPath, "utf8"));
    const verifiedDir = await stageSkillZipAssets(existingManifest, dry.zipBuffers, receiptsDoc.receipts);
    try {
      const verifyResult = verifyReleaseAssetsManifest({
        repoRoot,
        manifest: existingManifest,
        receipts: receiptsDoc.receipts,
        verifiedAssetsDir: verifiedDir,
      });
      check(
        existingManifest.entry_count === dry.manifest.entry_count,
        `release-assets.json 条目数 (${existingManifest.entry_count}) 与 manifest.json (${dry.manifest.entry_count}) 不一致`,
      );
      console.log(
        JSON.stringify(
          {
            ok: true,
            mode: "verify_only",
            repo: existingManifest.repo,
            count: verifyResult.count,
          },
          null,
          2,
        ),
      );
    } finally {
      if (verifiedDir) fs.rmSync(verifiedDir, { recursive: true, force: true });
    }
    return;
  }

  const missing = findMissingSkillZips(dry.manifest.entries, receiptsDoc.receipts);

  const publishedNow = [];
  if (missing.length > 0) {
    if (opts["dry-run"]) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            dry_run: true,
            repo: repoSlug,
            entry_count: dry.manifest.entry_count,
            missing_skill_zips: missing.map((e) => ({
              id: e.id,
              version: e.version,
              commit_sha: e.commit_sha,
              release_tag: makeReleaseTag(e.id, e.version, e.commit_sha),
              filename: e.filename,
              size: e.size,
              sha256: e.sha256,
            })),
          },
          null,
          2,
        ),
      );
      return;
    }
    if (!opts["publish-missing"]) {
      const list = missing.map((e) => `${e.id}@${e.version}@${e.commit_sha.slice(0, 12)}`).join(", ");
      throw Error(`以下多文件 Skill 缺少不可变 GitHub Release 回执，请传入 --publish-missing 发布: ${list}`);
    }
    for (const entry of missing) {
      const zipBytes = dry.zipBuffers.get(`${entry.id}@${entry.version}@${entry.commit_sha}`);
      check(zipBytes, `缺少 ${entry.id}@${entry.version} 的 ZIP 字节`);
      const receipt = publishSkillZipRelease(repoSlug, entry, zipBytes);
      publishedNow.push(receipt);
    }
  }

  const mergedReceipts = mergeReceipts(receiptsDoc.receipts, publishedNow);
  if (publishedNow.length > 0 || !fs.existsSync(receiptsPath)) {
    const nextReceiptsDoc = {
      schema_version: RECEIPTS_SCHEMA_VERSION,
      repo: repoSlug,
      receipts: mergedReceipts,
    };
    fs.writeFileSync(receiptsPath, JSON.stringify(nextReceiptsDoc, null, 2) + "\n");
  }

  // 2) Stage & audit all skill_zip assets, then build & verify release-assets.json.
  const verifiedDir = await stageSkillZipAssets(dry.manifest, dry.zipBuffers, mergedReceipts);
  let builtManifest;
  let verifyResult;
  try {
    const built = buildReleaseAssetsManifest({
      repoRoot,
      snapshot,
      repo: repoSlug,
      receipts: mergedReceipts,
      scope: "github_release",
      verifiedAssetsDir: verifiedDir,
    });
    builtManifest = built.manifest;

    // Keep generated_at stable when entries + head_sha + repo did not change.
    if (fs.existsSync(outPath)) {
      try {
        const prev = JSON.parse(fs.readFileSync(outPath, "utf8"));
        if (
          prev.repo === builtManifest.repo &&
          prev.head_sha === builtManifest.head_sha &&
          prev.entry_count === builtManifest.entry_count &&
          JSON.stringify(prev.entries) === JSON.stringify(builtManifest.entries) &&
          typeof prev.generated_at === "string"
        ) {
          builtManifest.generated_at = prev.generated_at;
        }
      } catch {
        // Ignore malformed previous file and overwrite cleanly.
      }
    }

    verifyResult = verifyReleaseAssetsManifest({
      repoRoot,
      manifest: builtManifest,
      receipts: mergedReceipts,
      verifiedAssetsDir: verifiedDir,
    });

    if (!opts["dry-run"]) {
      fs.writeFileSync(outPath, JSON.stringify(builtManifest, null, 2) + "\n");
    }
  } finally {
    if (verifiedDir) fs.rmSync(verifiedDir, { recursive: true, force: true });
  }

  // 3) Optional downstream sync + public readback verification.
  let syncResult = null;
  const webhookUrl = opts["webhook-url"] || process.env.BACKEND_SYNC_WEBHOOK_URL || "";
  const webhookSecret = opts["webhook-secret"] || process.env.BACKEND_SYNC_WEBHOOK_SECRET || "";
  if ((opts["notify-sync"] || opts["webhook-url"]) && !opts["dry-run"]) {
    check(webhookUrl && webhookSecret, "启用 --notify-sync 需提供 BACKEND_SYNC_WEBHOOK_URL 与 BACKEND_SYNC_WEBHOOK_SECRET");
    syncResult = await notifySyncWebhook(webhookUrl, webhookSecret, snapshot);
  }

  let readbackResult = null;
  const verifyOrigin = opts["verify-origin"] || process.env.MARKET_VERIFY_ORIGIN || "";
  if (verifyOrigin && !opts["dry-run"]) {
    readbackResult = await verifyPublicReadback(verifyOrigin, builtManifest);
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        dry_run: Boolean(opts["dry-run"]),
        repo: repoSlug,
        entry_count: builtManifest.entry_count,
        verified_count: verifyResult.count,
        published_releases: publishedNow.map((r) => ({ id: r.id, version: r.version, tag: r.release_tag, asset_id: r.asset_id })),
        sync: syncResult,
        readback: readbackResult,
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
  main().catch((err) => {
    console.error("✗ " + err.message);
    process.exit(1);
  });
}
