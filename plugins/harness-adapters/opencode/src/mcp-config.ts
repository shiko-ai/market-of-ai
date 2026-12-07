import { fileURLToPath } from "node:url";
import { failedPrecondition, isSecretRef, type HarnessSessionOptions } from "@vortex-of-ai/ai-law-contracts";

export function buildOpenCodeMcpConfig(options: HarnessSessionOptions): Record<string, Record<string, unknown>> {
  const mcp: Record<string, Record<string, unknown>> = {};
  for (const server of options.mcpServers ?? []) {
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
  return mcp;
}
