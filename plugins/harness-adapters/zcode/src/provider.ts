import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  busy, failedPrecondition, notSupported,
  type HarnessListModelsResult, type HarnessModelEndpoint,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, writeJsonAtomic } from "@vortex-of-ai/ai-tide-core";
import { gatewayBaseUrl } from "@vortex-of-ai/ai-tide-core/adapter";
import { asRecord, asString } from "./shared.js";

const PROVIDER_ID = "shiko-gateway";
const activeGatewayProfiles = new Set<string>();

function kind(protocol: HarnessModelEndpoint["protocol"]) {
  if (protocol === "anthropic-messages") return "anthropic";
  if (protocol === "openai-responses") return "openai";
  if (protocol === "openai-chat") return "openai-compatible";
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

export async function listZcodeModels(storageDir: string): Promise<HarnessListModelsResult["models"]> {
  const [desktop, cli] = await Promise.all([
    readConfig(join(storageDir, "v2", "config.json")),
    readConfig(join(storageDir, "cli", "config.json")),
  ]);
  const providers = { ...asRecord(desktop.provider), ...asRecord(cli.provider) };
  return Object.entries(providers).flatMap(([providerId, value]) => {
    const provider = asRecord(value);
    if (providerId === PROVIDER_ID || provider?.enabled === false) return [];
    return Object.entries(asRecord(provider?.models) ?? {}).flatMap(([modelId, modelValue]) => {
      const model = asRecord(modelValue);
      if (!providerId || !modelId || !model || model.enabled === false) return [];
      const label = asString(model.name);
      const variants = asRecord(asRecord(model.reasoning)?.variants);
      return [{ id: `${providerId}/${modelId}`, providerId, ...(label && { label }),
        ...(variants && { reasoningEfforts: Object.keys(variants).filter(value => value.trim()) }) }];
    });
  });
}

export async function prepareZcodeGatewayConfig(
  storageDir: string,
  endpoint: HarnessModelEndpoint,
  requestedModel: string | undefined,
): Promise<{ restore: () => Promise<void> }> {
  const file = join(storageDir, "cli", "config.json");
  const { models, main } = modelRows(endpoint, requestedModel);
  const provider = {
    [PROVIDER_ID]: {
      name: "Shiko Gateway",
      kind: kind(endpoint.protocol),
      options: {
        baseURL: gatewayBaseUrl(endpoint.baseUrl, true),
        apiKey: endpoint.apiKey,
        apiKeyRequired: true,
      },
      enabled: true,
      models: Object.fromEntries([...models.keys()].map(id => [id, {
        name: id,
        reasoning: { variants: { off: {}, low: {}, high: {}, max: {} } },
      }])),
    },
  };
  if (activeGatewayProfiles.has(storageDir)) throw busy("ZCode gateway profile is already in use.");
  activeGatewayProfiles.add(storageDir);
  try {
    await ensureDir(join(storageDir, "cli"));
    const config = await readConfig(file);
    await writeJsonAtomic(file, { ...config, model: { main: `${PROVIDER_ID}/${main}` }, provider }, { mode: 0o600 });
  } catch (error) {
    activeGatewayProfiles.delete(storageDir);
    throw error;
  }
  let restoring: Promise<void> | undefined;
  return {
    restore: () => restoring ??= (async () => {
      try {
        const current = await readConfig(file);
        delete current.provider;
        delete current.model;
        await writeJsonAtomic(file, current, { mode: 0o600 });
      } finally {
        activeGatewayProfiles.delete(storageDir);
      }
    })(),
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
    await writeJsonAtomic(file, config, { mode: 0o600 });
    return;
  }
}
