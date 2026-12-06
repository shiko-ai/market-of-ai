import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  failedPrecondition, notSupported,
  type HarnessModelEndpoint, type HarnessSessionOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, writeJsonAtomic } from "@vortex-of-ai/ai-tide-core";
import { asRecord, asString } from "./shared.js";

const PROVIDER_ID = "shiko-gateway";

function kind(protocol: HarnessModelEndpoint["protocol"]) {
  if (protocol === "anthropic-messages") return "anthropic";
  if (protocol === "openai-chat") return "openai";
  throw notSupported(`ZCode does not support the ${protocol ?? "selected"} gateway protocol.`);
}

function modelRows(endpoint: HarnessModelEndpoint, requested: string | undefined) {
  const rows = endpoint.models?.length ? endpoint.models : [{ id: requested ?? endpoint.defaultModelId ?? "default" }];
  const models = new Map<string, string>();
  for (const row of rows) {
    const id = row.id.trim();
    if (id) models.set(id, (row.requestModel ?? id).trim());
  }
  const main = (requested && models.has(requested) ? requested : undefined)
    ?? (endpoint.defaultModelId && models.has(endpoint.defaultModelId) ? endpoint.defaultModelId : undefined)
    ?? [...models.keys()][0];
  if (!main) throw failedPrecondition("The gateway did not provide a usable model.");
  return { models, main };
}

async function readConfig(file: string) {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw failedPrecondition("ZCode CLI config must be a JSON object.");
    return parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    if (error instanceof SyntaxError) throw failedPrecondition("ZCode CLI config is not valid JSON.");
    throw error;
  }
}

export async function prepareZcodeGatewayConfig(
  storageDir: string,
  endpoint: HarnessModelEndpoint,
  requestedModel: string | undefined,
  options: HarnessSessionOptions,
): Promise<{ model: string; restore: () => Promise<void> }> {
  const file = join(storageDir, "cli", "config.json");
  await ensureDir(join(storageDir, "cli"));
  const previous = await readConfig(file);
  const { models, main } = modelRows(endpoint, requestedModel);
  const provider = {
    "shiko-gateway": {
      name: "Shiko Gateway",
      kind: kind(endpoint.protocol),
      options: { baseURL: endpoint.baseUrl, apiKey: endpoint.apiKey, apiKeyRequired: true },
      enabled: true,
      models: Object.fromEntries([...models.keys()].map(id => [id, { name: id }])),
    },
  };
  const next = {
    ...previous,
    model: { ...(previous.model && typeof previous.model === "object" && !Array.isArray(previous.model)
      ? previous.model as Record<string, unknown> : {}), main: `${PROVIDER_ID}/${main}` },
    provider: { ...(previous.provider && typeof previous.provider === "object" && !Array.isArray(previous.provider)
      ? previous.provider as Record<string, unknown> : {}), ...provider },
  };
  await writeJsonAtomic(file, next);
  return {
    model: `${PROVIDER_ID}/${main}`,
    restore: async () => {
      const current = await readConfig(file);
      const providerTable = current.provider && typeof current.provider === "object" && !Array.isArray(current.provider)
        ? { ...(current.provider as Record<string, unknown>) } : {};
      delete providerTable[PROVIDER_ID];
      if (previous.provider !== undefined) current.provider = previous.provider;
      else if (Object.keys(providerTable).length) current.provider = providerTable;
      else delete current.provider;
      if (previous.model !== undefined) current.model = previous.model;
      else if (current.model && typeof current.model === "object" && !Array.isArray(current.model)) {
        const modelTable = { ...(current.model as Record<string, unknown>) };
        delete modelTable.main;
        if (Object.keys(modelTable).length) current.model = modelTable;
        else delete current.model;
      }
      await writeJsonAtomic(file, current);
    },
  };
}


export async function seedZcodeCliConfig(storageDir: string, sourceDirs: string[]): Promise<void> {
  const file = join(storageDir, "cli", "config.json");
  const config = await readConfig(file);
  const providerTable = asRecord(config.provider) ?? {};
  const currentModel = asRecord(config.model);
  const currentMain = asString(currentModel?.main);
  const currentProvider = currentMain?.split("/")[0];
  if (currentMain && currentProvider && asRecord(providerTable[currentProvider])) return;
  for (const source of [...new Set(sourceDirs)]) {
    const desktop = await readConfig(join(source, "v2", "config.json")).catch(() => ({}) as Record<string, unknown>);
    const providers = asRecord(desktop.provider);
    if (!providers) continue;
    const valid: Record<string, unknown> = {};
    for (const [id, raw] of Object.entries(providers)) {
      const entry = asRecord(raw);
      if (!entry || entry.enabled === false) continue;
      const options = asRecord(entry.options);
      if (!asString(options?.apiKey)) continue;
      valid[id] = entry;
    }
    const chosen = Object.entries(valid).find(([, entry]) => {
      const models = asRecord(asRecord(entry)?.models);
      return models && Object.keys(models).length > 0;
    });
    if (!chosen) continue;
    const [id, entry] = chosen;
    const modelId = Object.keys(asRecord(asRecord(entry)?.models) ?? {})[0];
    config.model = { ...(currentModel ?? {}), main: `${id}/${modelId}` };
    config.provider = { ...providerTable, ...valid };
    await ensureDir(join(storageDir, "cli"));
    await writeJsonAtomic(file, config);
    return;
  }
}
