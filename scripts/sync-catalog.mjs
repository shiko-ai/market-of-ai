import { readFile, readdir } from "node:fs/promises";
import { validateAdapterInfo } from "../plugins/channels/_shared/node_modules/@vortex-of-ai/ai-law-contracts/dist/index.js";

const directory = new URL("../plugins/harness-adapters/", import.meta.url);
const catalog = new Map();
for (const entry of await readdir(directory, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const file = new URL(entry.name + "/plugin.json", directory);
  const raw = await readFile(file, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (raw === undefined) continue;
  const manifest = JSON.parse(raw);
  if (manifest.kind !== "harness-adapter") continue;
  const { targetId, installGuide } = validateAdapterInfo(manifest.adapterInfo);
  if (!installGuide) throw new Error(manifest.id + " does not declare an installation guide");
  if (catalog.has(targetId)) throw new Error("Multiple adapter manifests declare " + targetId);
  catalog.set(targetId, manifest.id);
}
