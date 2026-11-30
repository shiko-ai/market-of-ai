import { createServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { failedPrecondition, isSecretRef, unavailable, type HarnessSessionOptions } from "@vortex-of-ai/ai-law-contracts";

export const LOOPBACK_HOST = "127.0.0.1";
export const SERVER_USERNAME = "opencode";
export const MODEL_KEY_ENV = "VORTEX_OPENCODE_MODEL_KEY";

export function chooseLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", (err) => {
      server.close();
      rejectPort(unavailable(`Could not allocate loopback port: ${err.message}`));
    });
    server.listen(0, LOOPBACK_HOST, () => {
      const address = server.address() as AddressInfo | null;
      const port = address?.port;
      server.close((closeErr) => {
        if (closeErr || !port) {
          rejectPort(unavailable("Could not release allocated loopback port."));
          return;
        }
        resolvePort(port);
      });
    });
  });
}

export function buildOpenCodeConfigContent(
  options: HarnessSessionOptions,
  envOverrides: Record<string, string | undefined>,
): Record<string, unknown> | null {
  const content: Record<string, unknown> = {};
  let hasContent = false;

  if (options.modelEndpoint) {
    const providerId = options.modelEndpoint.providerId?.trim() || "vortex-gateway";
    const modelsMap: Record<string, Record<string, unknown>> = {};
    for (const model of options.modelEndpoint.models ?? []) {
      modelsMap[model.id] = { name: model.id };
    }
    const defaultModel =
      options.model ??
      options.modelEndpoint.defaultModelId ??
      options.modelEndpoint.models?.[0]?.id;
    if (defaultModel && !modelsMap[defaultModel]) {
      modelsMap[defaultModel] = { name: defaultModel };
    }
    content.provider = {
      [providerId]: {
        npm:
          options.modelEndpoint.protocol === "anthropic-messages"
            ? "@ai-sdk/anthropic"
            : options.modelEndpoint.protocol === "openai-responses"
              ? "@ai-sdk/openai"
              : "@ai-sdk/openai-compatible",
        options: {
          baseURL: options.modelEndpoint.baseUrl,
          apiKey: `{env:${MODEL_KEY_ENV}}`,
        },
        models: modelsMap,
      },
    };
    content.enabled_providers = [providerId];
    if (defaultModel) content.model = `${providerId}/${defaultModel}`;
    envOverrides[MODEL_KEY_ENV] = options.modelEndpoint.apiKey;
    hasContent = true;
  } else if (options.model) {
    content.model = options.model;
    hasContent = true;
  }

  if (options.skills && options.skills.length > 0) {
    const paths = Array.from(new Set(options.skills.map((skill) => resolve(skill.dirPath))));
    content.skills = { paths };
    hasContent = true;
  }

  if (options.mcpServers && options.mcpServers.length > 0) {
    const mcp: Record<string, Record<string, unknown>> = {};
    for (const server of options.mcpServers) {
      if (server.transport === "stdio") {
        let environment: Record<string, string> | undefined;
        if (server.env) {
          environment = {};
          for (const [k, v] of Object.entries(server.env)) {
            if (isSecretRef(v)) {
              throw failedPrecondition(`Unresolved SecretRef "${k}" on OpenCode MCP server "${server.name}".`);
            }
            environment[k] = v;
          }
        }
        // Every local tool must drop the parent config containing other tools' credentials.
        const ownKeys = Object.keys(environment ?? {});
        const command = [process.execPath, fileURLToPath(new URL("./mcp-stdio.js", import.meta.url)),
          server.cwd ?? options.cwd, JSON.stringify(ownKeys), server.command, ...(server.args ?? [])];
        if (process.versions.electron) environment = { ...environment, ELECTRON_RUN_AS_NODE: "1" };
        mcp[server.name] = {
          type: "local", command,
          ...(environment ? { environment } : {}),
        };
      } else {
        let headers: Record<string, string> | undefined;
        if (server.headers) {
          headers = {};
          for (const [k, v] of Object.entries(server.headers)) {
            if (isSecretRef(v)) {
              throw failedPrecondition(`Unresolved SecretRef header "${k}" on OpenCode MCP server "${server.name}".`);
            }
            headers[k] = v;
          }
        }
        mcp[server.name] = {
          type: "remote",
          url: server.url,
          ...(headers ? { headers } : {}),
        };
      }
    }
    content.mcp = mcp;
    hasContent = true;
  }

  return hasContent ? content : null;
}
