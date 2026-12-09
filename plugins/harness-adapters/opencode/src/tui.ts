import { resolve } from "node:path";
import { failedPrecondition, type HarnessSessionOptions, type HarnessTuiPrepareOptions,
  type HarnessTuiPreparedLaunch } from "@vortex-of-ai/ai-law-contracts";
import { prepareStandardCliTuiLaunch, resolveMcpPairs } from "@vortex-of-ai/ai-tide-core/adapter";

function configureOpenCode(options: HarnessSessionOptions, env: Record<string, string>) {
  const { configDir, dataDir, stateDir, cacheDir } = options.environment ?? {};
  for (const [key, value] of Object.entries({
    XDG_CONFIG_HOME: configDir, XDG_DATA_HOME: dataDir, XDG_STATE_HOME: stateDir, XDG_CACHE_HOME: cacheDir,
  })) {
    if (value) env[key] = resolve(value);
  }
  const content: Record<string, unknown> = {};
  const endpoint = options.modelEndpoint;
  if (endpoint) {
    const provider = endpoint.providerId?.trim() || "vortex-gateway";
    const model = options.model ?? endpoint.defaultModelId ?? endpoint.models?.[0]?.id;
    const modelIds = [...(endpoint.models ?? []).map(m => m.id), ...(model ? [model] : [])];
    content.provider = { [provider]: {
      npm: endpoint.protocol === "anthropic-messages" ? "@ai-sdk/anthropic"
        : endpoint.protocol === "openai-responses" ? "@ai-sdk/openai" : "@ai-sdk/openai-compatible",
      options: { baseURL: endpoint.baseUrl, apiKey: "{env:VORTEX_OPENCODE_MODEL_KEY}" },
      models: Object.fromEntries(modelIds.map(id => [id, { name: id }])),
    } };
    content.enabled_providers = [provider];
    if (model) content.model = provider + "/" + model;
    env.VORTEX_OPENCODE_MODEL_KEY = endpoint.apiKey;
  } else if (options.model) content.model = options.model;
  if (options.skills?.length) content.skills = { paths: [...new Set(options.skills.map(skill => resolve(skill.dirPath)))] };
  if (options.mcpServers?.length) content.mcp = Object.fromEntries(options.mcpServers.map(server => [
    server.name, server.transport === "stdio"
      ? { type: "local", command: ["/bin/sh", "-c",
        'cd "$1" || exit; shift; unset OPENCODE_CONFIG_CONTENT VORTEX_OPENCODE_MODEL_KEY OPENCODE_SERVER_USERNAME OPENCODE_SERVER_PASSWORD; exec "$@"',
        "shiko-mcp", resolve(options.cwd, server.cwd ?? "."), server.command, ...(server.args ?? [])], environment: resolveMcpPairs(server.env) }
      : { type: "remote", url: server.url, headers: resolveMcpPairs(server.headers) },
  ]));
  if (Object.keys(content).length) env.OPENCODE_CONFIG_CONTENT = JSON.stringify(content);
}

export async function prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions): Promise<HarnessTuiPreparedLaunch> {
  const { options, connection } = prepareOptions;
  const id = options.nativeSessionId;
  if (connection) {
    if (!id) throw failedPrecondition("OpenCode attach requires a native session ID.");
    const prepared = await prepareStandardCliTuiLaunch({
      prepareOptions, mode: "attach", args: ["attach", connection.url, "--session", id, "--dir", resolve(options.cwd)],
    });
    Object.assign(prepared.env, connection.env);
    return prepared;
  }
  const prepared = await prepareStandardCliTuiLaunch({ prepareOptions, args: id ? ["--session", id] : [] });
  configureOpenCode(options, prepared.env);
  return prepared;
}
