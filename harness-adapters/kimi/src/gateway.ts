import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  failedPrecondition, notSupported,
  type HarnessEnvironmentSpec, type HarnessModelEndpoint,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir } from "@vortex-of-ai/ai-tide-core";
import { nativeKimiDir } from "./shared.js";

const PRIVATE_ENTRIES = new Set([
  "config.toml", "sessions", "session_index.jsonl", "search-index", "cache", "logs", "updates",
  "telemetry", "user-history", "workspace-trust",
]);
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
  return value.replace(/\/+$/, "");
}

function stripManagedSections(config: string) {
  return config
    .replace(/^\[providers\."shiko-gateway"\]\s*\r?\n(?:[^\[].*(?:\r?\n|$))*/gm, "")
    .replace(/^\[models\."shiko-gateway\/[^"]+"\]\s*\r?\n(?:[^\[].*(?:\r?\n|$))*/gm, "");
}

export function kimiGatewayConfig(
  endpoint: HarnessModelEndpoint,
  requestedModel: string | undefined,
  baseConfig = "",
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
  const body = [stripManagedSections(baseConfig).trim(), "", `[providers."${PROVIDER}"]`, `type = ${tomlString(providerType(endpoint.protocol))}`,
    `api_key = ${tomlString(endpoint.apiKey)}`, `base_url = ${tomlString(baseUrl)}`, ""];
  for (const [alias, requestModel] of byAlias) {
    body.push(`[models."${PROVIDER}/${alias}"]`, `provider = "${PROVIDER}"`, `model = ${tomlString(requestModel)}`,
      'capabilities = [ "tool_use" ]', `display_name = ${tomlString(alias)}`, "");
  }
  const config = body.join("\n");
  const line = `default_model = ${tomlString(`${PROVIDER}/${defaultAlias}`)}`;
  return {
    model: `${PROVIDER}/${defaultAlias}`,
    config: /^default_model\s*=.*$/m.test(config)
      ? config.replace(/^default_model\s*=.*$/m, line)
      : `${line}\n\n${config}`,
  };
}

async function linkPrivateEntries(nativeHome: string, targetHome: string) {
  let entries;
  try { entries = await readdir(nativeHome, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    if (PRIVATE_ENTRIES.has(entry.name)) continue;
    const source = join(nativeHome, entry.name), target = join(targetHome, entry.name);
    const info = await lstat(source).catch(() => undefined);
    if (!info) continue;
    await symlink(source, target, info.isDirectory() ? "dir" : "file").catch(async (error) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
  }
}

export async function prepareKimiGatewayHome(
  endpoint: HarnessModelEndpoint,
  requestedModel: string | undefined,
  environment?: HarnessEnvironmentSpec,
  nativeHome = nativeKimiDir(),
) {
  const base = await ensureDir(resolve(environment?.tempDir ?? tmpdir()));
  const root = await mkdtemp(join(base, "kimi-gateway-home-"));
  try {
    const configHome = join(root, ".kimi-code");
    await mkdir(configHome, { recursive: true, mode: 0o700 });
    await linkPrivateEntries(nativeHome, configHome);
    const baseConfig = await readFile(join(nativeHome, "config.toml"), "utf8").catch(() => "");
    const generated = kimiGatewayConfig(endpoint, requestedModel, baseConfig);
    await writeFile(join(configHome, "config.toml"), generated.config, { mode: 0o600 });
    return {
      home: root,
      model: generated.model,
      cleanup: async () => { await rm(root, { recursive: true, force: true }).catch(() => undefined); },
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
