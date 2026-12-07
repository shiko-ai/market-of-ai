import test from "node:test";
import assert from "node:assert/strict";
import { compareVersions, makeCatalog, packageFilesHash, validVersion } from "./catalog.mjs";

function snap(pkgs, rollbackIntents = {}) {
  const packages = new Map();
  for (const [id, { manifest, files = [["readme.md", "hi"]] }] of Object.entries(pkgs)) {
    const list = [
      { path: "manifest.json", mode: "100644", bytes: Buffer.from(JSON.stringify(manifest)) },
      ...files.map(([p, text]) => ({ path: p, mode: "100644", bytes: Buffer.from(text) })),
    ];
    const hash = packageFilesHash(list);
    packages.set(id, {
      manifest,
      filesHash: hash,
      commit: () => "a".repeat(40),
      updatedAt: () => "2026-11-30T00:00:00Z",
    });
  }
  return {
    packages,
    rollbackIntents,
    taxonomySha: "0123456789abcdef",
    head: "b".repeat(40),
    time: "2026-11-30T00:00:00Z",
    repo: "shiko-ai/market-of-ai",
    mirror: "",
  };
}

test("SemVer validation and ordering", () => {
  assert.equal(validVersion("1.0.0"), true);
  assert.equal(validVersion("1.2.3-beta.1"), true);
  assert.equal(validVersion("v1.0.0"), false);
  assert.equal(compareVersions("1.0.0-beta.1", "1.0.0") < 0, true);
  assert.equal(compareVersions("1.10.0", "1.2.0") > 0, true);
});

test("immutable releases prevent overwriting published version and support declared rollback", () => {
  const baseManifest = {
    id: "identity-templates/demo",
    schema_version: "1.0",
    market_group: "people",
    type: "identity_template",
    version: "1.0.0",
    name: "Demo",
    summary: "Demo",
    license: "MIT",
    categories: ["研发"],
    owner_github: "official",
  };
  const v1 = makeCatalog(snap({ "identity-templates/demo": { manifest: baseManifest } }), null);
  assert.equal(v1.catalog_revision, 1);
  assert.equal(v1.releases.length, 1);

  assert.throws(
    () =>
      makeCatalog(
        snap({ "identity-templates/demo": { manifest: baseManifest, files: [["readme.md", "tampered"]] } }),
        v1,
      ),
    /不可覆盖/,
  );

  const v2Manifest = { ...baseManifest, version: "1.1.0" };
  const v2 = makeCatalog(
    snap({ "identity-templates/demo": { manifest: v2Manifest, files: [["readme.md", "v2"]] } }),
    v1,
  );
  assert.equal(v2.catalog_revision, 2);
  assert.equal(v2.releases.length, 2);

  const rolled = makeCatalog(
    snap(
      { "identity-templates/demo": { manifest: baseManifest } },
      { "identity-templates/demo": { from_version: "1.1.0", to_version: "1.0.0", reason: "regression" } },
    ),
    v2,
  );
  assert.equal(rolled.rollbacks.length, 1);
  assert.equal(rolled.items[0].version, "1.0.0");
});

test("community provenance stays with each release through upgrade and removal", () => {
  const id = "skills/community-notes";
  const community = { id, owner_github: "example-author", version: "1.0.0" };
  const first = makeCatalog(snap({ [id]: { manifest: community } }), null);
  assert.equal(first.releases[0].source, "community");

  // The original publisher only included source on the active item.
  const legacy = structuredClone(first);
  delete legacy.releases[0].source;
  const upgraded = makeCatalog(snap({ [id]: { manifest: { ...community, version: "1.1.0" } } }), legacy);
  const unlisted = makeCatalog(snap({}), upgraded);
  assert.deepEqual(unlisted.items, []);
  assert.deepEqual(unlisted.releases.map(r => [r.version, r.source]), [
    ["1.0.0", "community"], ["1.1.0", "community"],
  ]);
  assert.equal(unlisted.releases[0].content_sha256, first.releases[0].content_sha256);
  assert.equal(unlisted.releases[0].commit_sha, first.releases[0].commit_sha);
});
