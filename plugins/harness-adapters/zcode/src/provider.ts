import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  busy, failedPrecondition, invalidArgument, notSupported,
  type HarnessListModelsResult, type HarnessModelEndpoint,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, writeJsonAtomic } from "@vortex-of-ai/ai-tide-core";
import { createTuiTempDir, gatewayBaseUrl } from "@vortex-of-ai/ai-tide-core/adapter";
import { asRecord, asString } from "./shared.js";

const PROVIDER_ID = "shiko-gateway";
type CliConfig = Record<string, unknown>;
type CliConfigPatch = (config: CliConfig) => CliConfig;
const activeCliProfiles = new Set<string>();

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
  patch?: CliConfigPatch,
): Promise<{ restore: () => Promise<void> }> {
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
  return prepareZcodeCliConfig(storageDir, config => ({
    ...patch?.(config), model: { main: `${PROVIDER_ID}/${main}` }, provider,
  }));
}

export async function prepareZcodeCliConfig(storageDir: string, patch: CliConfigPatch) {
  const file = join(storageDir, "cli", "config.json");
  if (activeCliProfiles.has(storageDir)) throw busy("ZCode CLI profile is already in use.");
  activeCliProfiles.add(storageDir);
  let original: CliConfig, fields: string[];
  try {
    original = await readConfig(file);
    const changes = patch(original);
    fields = Object.keys(changes);
    await writeJsonAtomic(file, { ...original, ...changes }, { mode: 0o600 });
  } catch (error) {
    activeCliProfiles.delete(storageDir);
    throw error;
  }
  let restoring: Promise<void> | undefined;
  return {
    restore: () => restoring ??= (async () => {
      try {
        const current = await readConfig(file);
        for (const key of fields) {
          if (Object.hasOwn(original, key)) current[key] = original[key];
          else delete current[key];
        }
        await writeJsonAtomic(file, current, { mode: 0o600 });
      } finally {
        activeCliProfiles.delete(storageDir);
      }
    })(),
  };
}

export async function prepareZcodeTuiModelFile(personalFile: string, model: string, tempRoot?: string) {
  const separator = model.indexOf("/");
  if (separator <= 0 || separator === model.length - 1) throw invalidArgument("ZCode models use provider/model IDs.");
  const original = await readConfig(personalFile);
  const { dir, cleanup } = await createTuiTempDir(tempRoot ? await ensureDir(tempRoot) : undefined);
  const file = join(dir, "provider_config.json");
  try {
    const config = asRecord(original.config);
    if (config) {
      const defaultModelSelection = { providerId: model.slice(0, separator), modelId: model.slice(separator + 1) };
      await writeFile(file, JSON.stringify({ ...original, config: { ...config, defaultModelSelection } }), { mode: 0o600 });
    }
    // With no personal file the standalone CLI imports the temporary legacy model selection.
    return { file, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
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
