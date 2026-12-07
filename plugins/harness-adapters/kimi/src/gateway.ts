import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  failedPrecondition, notSupported,
  type HarnessEnvironmentSpec, type HarnessModelEndpoint,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir } from "@vortex-of-ai/ai-tide-core";
import { gatewayBaseUrl as normalizeGatewayBaseUrl } from "@vortex-of-ai/ai-tide-core/adapter";
const PROVIDER = "shiko-gateway";

function tomlString(value: string) {
  return JSON.stringify(value);
}

function providerType(protocol: HarnessModelEndpoint["protocol"]) {
  if (protocol === "anthropic-messages") return "anthropic";
  if (protocol === "openai-chat") return "openai";
  throw notSupported(`Kimi does not support the ${protocol ?? "selected"} gateway protocol.`);
}

function gatewayBaseUrl(endpoint: HarnessModelEndpoint) {
  const value = endpoint.baseUrl.trim();
  if (!/^https?:\/\/[^/\s]+/i.test(value)) throw failedPrecondition("The gateway base URL is invalid.");
  return normalizeGatewayBaseUrl(value, endpoint.protocol !== "anthropic-messages");
}

export function kimiGatewayConfig(
  endpoint: HarnessModelEndpoint,
  requestedModel: string | undefined,
) {
  const baseUrl = gatewayBaseUrl(endpoint);
  const modelRows = endpoint.models?.length
    ? endpoint.models
    : [{ id: requestedModel ?? endpoint.defaultModelId ?? "default" }];
  const byAlias = new Map<string, string>();
  for (const row of modelRows) {
    if (row.id.trim()) byAlias.set(row.id.trim(), (row.requestModel ?? row.id).trim());
  }
  const defaultAlias = (requestedModel && byAlias.has(requestedModel) ? requestedModel : undefined)
    ?? (endpoint.defaultModelId && byAlias.has(endpoint.defaultModelId) ? endpoint.defaultModelId : undefined)
    ?? [...byAlias.keys()][0];
  if (!defaultAlias) throw failedPrecondition("The gateway did not provide a usable model.");
  const model = `${PROVIDER}/${defaultAlias}`;
  const body = [`default_model = ${tomlString(model)}`, "", `[providers."${PROVIDER}"]`, `type = ${tomlString(providerType(endpoint.protocol))}`,
    `api_key = ${tomlString(endpoint.apiKey)}`, `base_url = ${tomlString(baseUrl)}`, ""];
  for (const [alias, requestModel] of byAlias) {
    body.push(`[models.${tomlString(`${PROVIDER}/${alias}`)}]`, `provider = "${PROVIDER}"`, `model = ${tomlString(requestModel)}`,
      "max_context_size = 131072", 'capabilities = [ "tool_use" ]', `display_name = ${tomlString(alias)}`, "");
  }
  return { model, config: body.join("\n") };
}

export async function prepareKimiGatewayHome(
  endpoint: HarnessModelEndpoint,
  requestedModel: string | undefined,
  environment?: HarnessEnvironmentSpec,
) {
  const base = await ensureDir(resolve(environment?.tempDir ?? tmpdir()));
  const root = await mkdtemp(join(base, "kimi-gateway-home-"));
  try {
    const configHome = join(root, ".kimi-code");
    await mkdir(configHome, { recursive: true, mode: 0o700 });
    const generated = kimiGatewayConfig(endpoint, requestedModel);
    await writeFile(join(configHome, "config.toml"), generated.config, { mode: 0o600 });
    return {
      home: root,
      cleanup: async () => { await rm(root, { recursive: true, force: true }).catch(() => undefined); },
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
