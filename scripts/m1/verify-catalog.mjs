import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeCatalog, sha256 } from "../catalog.mjs";
import { categories, git, gitJson, readSnapshot } from "../catalog-source.mjs";

const args = process.argv.slice(2);
let root = fileURLToPath(new URL("../../", import.meta.url));
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--repo") {
    assert.ok(i + 1 < args.length && !args[i + 1].startsWith("--"), "Missing value for --repo");
    root = path.resolve(args[++i]);
  } else if (args[i].startsWith("--")) {
    assert.fail("Unknown option: " + args[i]);
  } else {
    positional.push(args[i]);
  }
}
assert.ok(positional.length <= 1, "Expected at most one revision argument");
const refArg = positional[0] ?? "HEAD";

const revision = git(root, ["rev-parse", "--verify", refArg + "^{commit}"]).trim();
const index = gitJson(root, revision, "manifest.json");
const owners = gitJson(root, revision, "owners.json");
assert.ok(index, `MISSING_MANIFEST: manifest.json not found at ${revision}`);
assert.ok(owners, `MISSING_OWNERS: owners.json not found at ${revision}`);
const FROZEN_REPO = "shiko-ai/market-of-ai";
const FROZEN_MIRROR_BASE_URL = "";

assert.equal(index.repo, FROZEN_REPO);
assert.equal(index.taxonomy_sha, sha256(git(root, ["show", revision + ":taxonomy.json"], null)).slice(0, 16));
git(root, ["merge-base", "--is-ancestor", index.head_sha, revision]);

// Frozen M1 verification is determined strictly by Git history and the frozen contract,
// independent of publisher-side MIRROR_BASE_URL / MARKET_REPO environment variables.
function readFrozenSnapshot(ref, prior) {
  const snapshot = readSnapshot(root, ref, prior);
  return {
    ...snapshot,
    repo: FROZEN_REPO,
    mirror: FROZEN_MIRROR_BASE_URL,
  };
}

// Rebuild the authoritative catalog purely from Git first-parent history without trusting checked-in manifest.json.
const watchedPaths = [...categories, "taxonomy.json", "rollbacks.json"];
const hasAllExplicitSource = catalog =>
  Array.isArray(catalog?.releases) &&
  catalog.releases.length > 0 &&
  catalog.releases.every(release => Object.hasOwn(release, "source") && typeof release.source === "string");

const isLegacyPreSourceReleases = catalog =>
  Array.isArray(catalog?.releases) &&
  catalog.releases.length > 0 &&
  catalog.releases.every(release => !Object.hasOwn(release, "source"));

const canonicalCatalogBody = (catalog, normalizeLegacySource = false) => {
  const { catalog_revision, head_sha, generated_at, releases, ...rest } = catalog;
  return {
    ...rest,
    schema_version: catalog.schema_version,
    repo: catalog.repo,
    mirror_base_url: catalog.mirror_base_url,
    taxonomy_sha: catalog.taxonomy_sha,
    item_count: catalog.item_count,
    items: catalog.items,
    releases: normalizeLegacySource
      ? (releases || []).map(release => ({ ...release, source: "official" }))
      : releases,
    rollbacks: catalog.rollbacks,
  };
};

function deepEq(a, b) {
  try {
    assert.deepStrictEqual(a, b);
    return true;
  } catch {
    return false;
  }
}

function isLegitimateSourceBackfill(commit, rebuilt) {
  const manifestChanged = git(root, ["diff", "--name-only", commit + "^1", commit, "--", "manifest.json"]).trim();
  if (!manifestChanged) return null;
  const parentCommit = git(root, ["rev-parse", "--verify", commit + "^1^{commit}"]).trim();
  const parentManifest = gitJson(root, parentCommit, "manifest.json");
  const commitManifest = gitJson(root, commit, "manifest.json");
  if (!parentManifest || !commitManifest) return null;
  if (!isLegacyPreSourceReleases(parentManifest) || !hasAllExplicitSource(commitManifest)) return null;
  if (parentManifest.catalog_revision !== rebuilt.catalog_revision || parentManifest.head_sha !== rebuilt.head_sha) return null;
  if (!deepEq(canonicalCatalogBody(parentManifest, true), canonicalCatalogBody(rebuilt, false))) {
    return null;
  }
  const migrated = makeCatalog(readFrozenSnapshot(parentCommit, parentManifest), parentManifest);
  if (
    migrated.catalog_revision !== rebuilt.catalog_revision + 1 ||
    migrated.head_sha !== parentCommit ||
    !deepEq(canonicalCatalogBody(migrated, false), canonicalCatalogBody(rebuilt, false))
  ) {
    return null;
  }
  if (
    commitManifest.catalog_revision !== migrated.catalog_revision ||
    commitManifest.head_sha !== migrated.head_sha ||
    !deepEq(canonicalCatalogBody(commitManifest, false), canonicalCatalogBody(migrated, false))
  ) {
    return null;
  }
  return migrated;
}

const [anchor] = git(root, ["log", "--first-parent", "--reverse", "--format=%H", revision, "--", "taxonomy.json"])
  .trim()
  .split(/\s+/)
  .filter(Boolean);
assert.ok(anchor, `MISSING_TAXONOMY_ANCHOR: cannot locate initial taxonomy.json commit before ${revision}`);
let rebuilt = makeCatalog(readFrozenSnapshot(anchor, null), null);
let sourceBackfillDone = false;
const historyCommits = git(root, ["rev-list", "--first-parent", "--reverse", anchor + ".." + revision])
  .trim()
  .split(/\s+/)
  .filter(Boolean);
for (const commit of historyCommits) {
  const changed = git(root, ["diff", "--name-only", commit + "^1", commit, "--", ...watchedPaths]).trim();
  if (!changed) {
    if (!sourceBackfillDone) {
      const migrated = isLegitimateSourceBackfill(commit, rebuilt);
      if (migrated) {
        rebuilt = migrated;
        sourceBackfillDone = true;
      } else {
        const checked = gitJson(root, commit, "manifest.json");
        if (
          checked &&
          hasAllExplicitSource(checked) &&
          checked.catalog_revision === rebuilt.catalog_revision &&
          checked.head_sha === rebuilt.head_sha &&
          deepEq(canonicalCatalogBody(checked, false), canonicalCatalogBody(rebuilt, false))
        ) {
          sourceBackfillDone = true;
        }
      }
    }
    continue;
  }
  if (commit === revision) break;
  try {
    rebuilt = makeCatalog(readFrozenSnapshot(commit, rebuilt), rebuilt);
  } catch (error) {
    if (error.code || error.status !== undefined) throw error;
  }
}
// An invalid intermediate commit may have been reverted. The requested tree must itself be valid.
rebuilt = makeCatalog(readFrozenSnapshot(revision, rebuilt), rebuilt);
// Only the frozen pre-backfill M1 index (all releases lacking explicit source) may omit release.source.
const allowLegacyPreSource = !sourceBackfillDone && isLegacyPreSourceReleases(index);
const fixedReleases = allowLegacyPreSource
  ? index.releases.map(release => ({ ...release, source: "official" }))
  : index.releases;

assert.equal(
  index.catalog_revision,
  rebuilt.catalog_revision,
  `CATALOG_REVISION_MISMATCH: expected catalog_revision ${rebuilt.catalog_revision} from Git history, got ${index.catalog_revision}. Run node scripts/build-manifest.mjs and commit.`,
);
assert.equal(
  index.head_sha,
  rebuilt.head_sha,
  `CATALOG_HEAD_SHA_MISMATCH: expected head_sha ${rebuilt.head_sha} from Git history, got ${index.head_sha}. Run node scripts/build-manifest.mjs and commit.`,
);
assert.deepEqual(
  canonicalCatalogBody(index, allowLegacyPreSource),
  canonicalCatalogBody(rebuilt, false),
  `CATALOG_OUT_OF_DATE: manifest.json at ${revision} does not match Git history (rebuilt revision #${rebuilt.catalog_revision}). Run node scripts/build-manifest.mjs and commit.`,
);

const packages = {
  "group-templates": ["multi-line-fe-be-delivery-team", "six-line-large-scale-dev-team",
    "software-delivery-team", "product-design-trio", "research-editorial-team", "solo-assistant-studio"],
  "identity-templates": ["architect-lead", "astra", "chief-secretary", "code-reviewer",
    "deepseek-flash", "fullstack-engineer", "neon", "product-designer", "project-historian", "sol"],
  mcps: ["filesystem-readonly", "timezone-clock"],
  "provider-presets": ["anthropic", "generic-openai", "ollama", "openai", "openrouter"],
  "secretary-templates": ["executive-chief", "ops-sentinel", "research-curator", "warm-companion"],
  skills: ["xhs-copywriting-basics"],
};
const expected = Object.entries(packages).flatMap(([category, slugs]) => slugs.map(slug => category + "/" + slug)).sort();
assert.ok(Number.isInteger(index.catalog_revision) && index.catalog_revision >= 1);
assert.equal(index.item_count, expected.length);
assert.deepEqual(index.items.map(item => item.id), expected);
assert.deepEqual(index.releases.map(item => item.id), expected);
assert.deepEqual(Object.keys(owners).sort(), expected);
for (const retired of ["harness-adapters/opencode-mcp", "identity-templates/opencode-plus-base",
  "group-templates/xhs-content-team", "secretary-templates/chief-secretary-base", "provider-presets/cn-value-plus"]) {
  assert.ok(!JSON.stringify(index).includes(retired), `Retired package should not appear in catalog: ${retired}`);
}

const releases = new Map(fixedReleases.map(row => [row.id + "@" + row.version, row]));
const pins = new Map(index.items.map(row => [row.id, {
  id: row.id, version: row.version, commit_sha: row.commit_sha, content_sha256: row.content_sha256,
}]));
const loaded = new Map();
const itemById = new Map(index.items.map(item => [item.id, item]));

for (const item of index.items) {
  const { id, version, commit_sha, dependency_lock } = item;
  assert.equal(owners[id], item.owner_github);
  assert.equal(item.path, id);
  const release = releases.get(id + "@" + version);
  assert.deepEqual(release, { ...pins.get(id), path: id, dependency_lock, compat: item.compat, source: item.source });
  assert.match(commit_sha, /^[a-f\d]{40}$/);
  if (!loaded.has(commit_sha)) {
    git(root, ["merge-base", "--is-ancestor", commit_sha, index.head_sha]);
    loaded.set(commit_sha, readSnapshot(root, commit_sha));
  }
  const pkg = loaded.get(commit_sha).packages.get(id);
  assert.equal(pkg.manifest.version, version);
  assert.deepEqual(pkg.manifest.entrypoints, item.entrypoints);
  for (const file of [...new Set(["readme.md", ...Object.values(item.entrypoints)])]) {
    assert.equal(git(root, ["cat-file", "-t", `${commit_sha}:${id}/${file}`]).trim(), "blob");
  }
  const dependencyIds = new Set();
  function gather(row) {
    for (const dep of Object.values(row.dependencies).flat()) {
      if (dependencyIds.has(dep)) continue;
      dependencyIds.add(dep);
      gather(itemById.get(dep));
    }
  }
  gather(item);
  assert.deepEqual(dependency_lock, [...dependencyIds].sort().map(dep => pins.get(dep)));
  assert.equal(item.content_sha256, sha256(JSON.stringify(["agora-package-v1", pkg.filesHash, dependency_lock])));
}

console.log(JSON.stringify({
  repo: index.repo, commit: revision, catalog_revision: index.catalog_revision, head_sha: index.head_sha,
  taxonomy_sha: index.taxonomy_sha, item_count: index.item_count, packages: index.items.map(item => ({
    ...pins.get(item.id), entrypoints: item.entrypoints, dependency_lock: item.dependency_lock,
  })),
}, null, 2));
