import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  buildSyncPayload,
  findMissingSkillZips,
  loadReceiptsFile,
  mergeReceipts,
  notifySyncWebhook,
  receiptFromGitHubRelease,
  signWebhookBody,
  verifyPublicReadback,
} from "./market-release.mjs";
import { sha256 } from "./catalog.mjs";

const COMMIT = "59c1361e6ed0245fec866e44f4b84469de01c1a9";
const ZIP_SHA = "4e803d1e6286a6ab0f64255bacef5c506adf699f1832569fe8e7aa29e080ed4b";
const SAMPLE_ENTRY = {
  repo: "shiko-ai/market-of-ai",
  id: "skills/first-batch-notes",
  version: "1.0.0",
  commit_sha: COMMIT,
  kind: "skill_zip",
  filename: "first-batch-notes-1.0.0.zip",
  size: 482,
  sha256: ZIP_SHA,
};

test("findMissingSkillZips detects only unreceipted skill_zip entries", () => {
  const nativeEntry = {
    repo: "shiko-ai/market-of-ai",
    id: "mcps/github",
    version: "1.0.0",
    commit_sha: COMMIT,
    kind: "native_file",
  };
  assert.deepEqual(findMissingSkillZips([nativeEntry, SAMPLE_ENTRY], []), [SAMPLE_ENTRY]);
  assert.deepEqual(
    findMissingSkillZips([nativeEntry, SAMPLE_ENTRY], [
      {
        repo: SAMPLE_ENTRY.repo,
        id: SAMPLE_ENTRY.id,
        version: SAMPLE_ENTRY.version,
        commit_sha: SAMPLE_ENTRY.commit_sha,
      },
    ]),
    [],
  );
});

test("receiptFromGitHubRelease enforces immutability, non-draft, tag, size, and sha256", () => {
  const tag = "agora-asset-skills-first-batch-notes-v1.0.0-59c1361e6ed0";
  const goodRelease = {
    id: 12345,
    draft: false,
    immutable: true,
    tag_name: tag,
    assets: [
      {
        id: 67890,
        name: SAMPLE_ENTRY.filename,
        size: SAMPLE_ENTRY.size,
        digest: `sha256:${ZIP_SHA}`,
        state: "uploaded",
        browser_download_url: `https://github.com/shiko-ai/market-of-ai/releases/download/${tag}/${SAMPLE_ENTRY.filename}`,
      },
    ],
  };

  const receipt = receiptFromGitHubRelease("shiko-ai/market-of-ai", SAMPLE_ENTRY, goodRelease);
  assert.equal(receipt.release_id, 12345);
  assert.equal(receipt.asset_id, 67890);
  assert.equal(receipt.release_immutable, true);
  assert.equal(receipt.sha256, ZIP_SHA);

  assert.throws(
    () => receiptFromGitHubRelease("shiko-ai/market-of-ai", SAMPLE_ENTRY, { ...goodRelease, immutable: false }),
    /immutable=false/,
  );
  assert.throws(
    () => receiptFromGitHubRelease("shiko-ai/market-of-ai", SAMPLE_ENTRY, { ...goodRelease, draft: true }),
    /draft/,
  );
  assert.throws(
    () =>
      receiptFromGitHubRelease("shiko-ai/market-of-ai", SAMPLE_ENTRY, {
        ...goodRelease,
        assets: [{ ...goodRelease.assets[0], size: 999 }],
      }),
    /大小不匹配/,
  );
});

test("mergeReceipts deduplicates idempotently and rejects conflicting immutable receipts", () => {
  const r1 = {
    repo: "shiko-ai/market-of-ai",
    id: "skills/b",
    version: "1.0.0",
    commit_sha: COMMIT,
    asset_id: 2,
  };
  const r2 = {
    repo: "shiko-ai/market-of-ai",
    id: "skills/a",
    version: "1.0.0",
    commit_sha: COMMIT,
    asset_id: 1,
  };
  const merged = mergeReceipts([r1], [r2, r1]);
  assert.deepEqual(
    merged.map((r) => r.id),
    ["skills/a", "skills/b"],
  );
  assert.throws(() => mergeReceipts([r1], [{ ...r1, asset_id: 999 }]), /回执冲突/);
});

test("loadReceiptsFile handles missing file and structured JSON", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "market-release-test-"));
  try {
    const missing = loadReceiptsFile(path.join(tmpDir, "missing.json"), "shiko-ai/market-of-ai");
    assert.deepEqual(missing.receipts, []);

    const file = path.join(tmpDir, "release-receipts.json");
    fs.writeFileSync(file, JSON.stringify({ schema_version: "1.0", repo: "shiko-ai/market-of-ai", receipts: [SAMPLE_ENTRY] }));
    const loaded = loadReceiptsFile(file);
    assert.equal(loaded.receipts.length, 1);
    assert.equal(loaded.receipts[0].id, SAMPLE_ENTRY.id);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("notifySyncWebhook and verifyPublicReadback verify HMAC signature and asset digests", async () => {
  const secret = "test-webhook-secret";
  const singleBody = Buffer.from('{"hello":"world"}\n');
  const zipBody = Buffer.from("PK\x05\x06" + "\0".repeat(18));
  let receivedSig = "";
  let receivedBody = "";

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/api/internal/market/sync") {
      receivedSig = req.headers["x-market-signature"] || "";
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        receivedBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ synced_items: 2 }));
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/market/taxonomy") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ catalog_ready: true }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/market/download") {
      const id = url.searchParams.get("id");
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(id === "skills/first-batch-notes" ? zipBody : singleBody);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const origin = `http://127.0.0.1:${port}`;
    const snapshot = { repo: "shiko-ai/market-of-ai", head_sha: COMMIT, catalog_revision: 1 };

    const syncRes = await notifySyncWebhook(`${origin}/api/internal/market/sync`, secret, snapshot);
    assert.equal(syncRes.status, 200);
    assert.equal(receivedSig, signWebhookBody(secret, receivedBody));
    assert.equal(JSON.parse(receivedBody).repo, "shiko-ai/market-of-ai");

    const samplePayload = buildSyncPayload(snapshot, "2026-12-07T00:00:00.000Z");
    assert.equal(JSON.parse(samplePayload).catalog_revision, 1);

    const readback = await verifyPublicReadback(origin, {
      entries: [
        {
          id: "mcps/github",
          version: "1.0.0",
          commit_sha: COMMIT,
          kind: "native_file",
          size: singleBody.length,
          sha256: sha256(singleBody),
        },
        {
          id: "skills/first-batch-notes",
          version: "1.0.0",
          commit_sha: COMMIT,
          kind: "skill_zip",
          size: zipBody.length,
          sha256: sha256(zipBody),
        },
      ],
    });
    assert.equal(readback.ok, true);
    assert.equal(readback.checked.length, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
