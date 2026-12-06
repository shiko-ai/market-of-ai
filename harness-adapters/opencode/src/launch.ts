import { createServer, type AddressInfo } from "node:net";
import { resolve } from "node:path";
import { unavailable, type HarnessSessionOptions } from "@vortex-of-ai/ai-law-contracts";
import { buildOpenCodeMcpConfig } from "./mcp-config.js";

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

  if (options.omitTools) {
    content.tools = { "*": false };
    hasContent = true;
  } else if (options.mcpServers && options.mcpServers.length > 0) {
    content.mcp = buildOpenCodeMcpConfig(options);
    hasContent = true;
  }

  return hasContent ? content : null;
}
