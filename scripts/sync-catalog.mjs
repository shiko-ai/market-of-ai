import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { isValidShikoId, MARKET_RESOURCE_KINDS, OFFICIAL_MARKET_CATEGORIES }
  from "../../vortex-of-ai/packages/ai-law-contracts/dist/index.js";
import { assertPublicMarketAsset, MARKET_CATALOG_LAYOUT, marketAssetFingerprint, readLocalMarketAsset }
  from "../../vortex-of-ai/packages/ai-scroll-spec/dist/index.js";

const { values: { write } } = parseArgs({ options: { write: { type: "boolean" } } });
const root = fileURLToPath(new URL("../", import.meta.url));
const indexFile = join(root, "catalog/index.json");
const index = JSON.parse(await readFile(indexFile, "utf8"));
const allowed = new Set(OFFICIAL_MARKET_CATEGORIES);

function validateCategories(entry) {
  if (!Array.isArray(entry.categories) || entry.categories.some((name) => !allowed.has(name))) {
    throw new Error("Unsupported market category for " + entry.id);
  }
}

if (index.specVersion !== "1") throw new Error("Unsupported market catalog version.");
for (const slot of ["channels", "harnessAdapters"]) {
  for (const entry of index[slot] ?? []) validateCategories(entry);
}
const presetDir = join(root, "provider-presets");
const presetIds = new Set((index.providerPresets ?? []).map((entry) => entry.id));
for (const name of (await readdir(presetDir)).sort()) {
  if (!name.endsWith(".json")) continue;
  const path = "provider-presets/" + name;
  const raw = JSON.parse(await readFile(join(presetDir, name), "utf8"));
  const id = raw.id ?? name.slice(0, -".json".length);
  if (presetIds.has(id)) continue;
  if (!isValidShikoId(id)) throw new Error("Invalid provider preset ID: " + path);
  validateCategories(raw);
  index.providerPresets = [...(index.providerPresets ?? []), {
    id, path, name: raw.name ?? id, description: raw.description ?? "",
    categories: raw.categories ?? [], tags: raw.tags ?? [], version: raw.version ?? "1.0.0",
  }];
  presetIds.add(id);
}
const next = { ...index, officialCategories: OFFICIAL_MARKET_CATEGORIES };
for (const kind of MARKET_RESOURCE_KINDS) {
  const { slot, dir } = MARKET_CATALOG_LAYOUT[kind];
  const seen = new Set();
  next[slot] = [];
  for (const { files: _files, ...entry } of index[slot] ?? []) {
    if (!isValidShikoId(entry.id) || seen.has(entry.id) || typeof entry.path !== "string" || !entry.path.startsWith(dir + "/")) {
      throw new Error("Invalid or duplicate market entry in " + slot + ": " + entry.id);
    }
    seen.add(entry.id);
    validateCategories(entry);
    const raw = await readLocalMarketAsset(root, kind, entry.path, entry.id);
    if (raw.id !== undefined && raw.id !== entry.id) throw new Error("Market asset ID differs from the catalog: " + entry.path);
    if (raw.categories !== undefined) validateCategories(raw);
    assertPublicMarketAsset(kind, raw);
    const version = raw.version ?? entry.version ?? "1.0.0";
    if (typeof version !== "string" || !version.trim()) throw new Error("Missing market version: " + entry.path);
    const fingerprint = marketAssetFingerprint(kind, raw);
    const files = kind === "skill" ? Object.keys(raw.files).sort() : undefined;
    next[slot].push({ ...entry, version, fingerprint, ...(files && { files }) });
  }
}
if (write) {
  await writeFile(indexFile, JSON.stringify(next, null, 2) + "\n");
} else if (!isDeepStrictEqual(index, next)) {
  throw new Error("Market catalog differs from its assets or official categories. Run node scripts/sync-catalog.mjs --write.");
}
console.log("Market catalog aligned with its assets.");
