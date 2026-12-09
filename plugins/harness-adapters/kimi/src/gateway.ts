import { lstat, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  failedPrecondition, notSupported,
  type HarnessEnvironmentSpec, type HarnessModelEndpoint,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir } from "@vortex-of-ai/ai-tide-core";
import { composeTuiCleanups, gatewayBaseUrl as normalizeGatewayBaseUrl, reserveGatewayProfile } from "@vortex-of-ai/ai-tide-core/adapter";
import { kimiGatewayProfile, kimiIdentityProfile } from "./shared.js";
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
  const generated = kimiGatewayConfig(endpoint, requestedModel);
  const identity = kimiIdentityProfile(environment);
  const home = identity ? undefined : await mkdtemp(join(await ensureDir(resolve(environment?.tempDir ?? tmpdir())), "kimi-gateway-"));
  const profile = identity ? kimiGatewayProfile(identity) : join(home!, ".kimi-code");
  const configFile = join(profile, "config.toml");
  const release = await reserveGatewayProfile(profile).catch(async error => {
    if (home) await rm(home, { recursive: true, force: true });
    throw error;
  });
  let stage: string | undefined;
  let installed = false;
  let hadOriginal = false;
  const cleanup = composeTuiCleanups([async () => {
    try {
      if (home) {
        await rm(home, { recursive: true, force: true });
      } else if (stage) {
        if (installed) {
          if (hadOriginal) await rename(join(stage, "original.toml"), configFile);
          else await rm(configFile, { force: true });
        }
        await rm(stage, { recursive: true, force: true });
      }
    } finally { release(); }
  }])!;
  try {
    stage = await mkdtemp(join(profile, ".shiko-gateway-"));
    const original = await lstat(configFile).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (original) {
      if (!original.isFile()) throw failedPrecondition("Kimi gateway config.toml must be a regular file.");
      await writeFile(join(stage, "original.toml"), await readFile(configFile), { mode: original.mode & 0o777 });
      hadOriginal = true;
    }
    const candidate = join(stage, "config.toml");
    await writeFile(candidate, generated.config, { mode: 0o600 });
    await rename(candidate, configFile);
    installed = true;
    return { apply(env: Record<string, string>) {
      if (home) env.HOME = home;
      env.KIMI_SHARE_DIR = env.KIMI_CODE_HOME = profile;
      delete env.KIMI_API_KEY;
      delete env.MOONSHOT_API_KEY;
      delete env.KIMI_CODE_API_KEY;
      if (home) delete env.USERPROFILE;
    }, model: generated.model, cleanup };
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}
