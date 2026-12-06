import { failedPrecondition, isSecretRef, type HarnessSessionOptions } from "@vortex-of-ai/ai-law-contracts";

type ZcodeProtocolMcpServer =
  | {
    name: string;
    command: string;
    args: string[];
    env: Array<{ name: string; value: string }>;
    cwd?: string;
  }
  | {
    name: string;
    type: "http" | "sse";
    url: string;
    headers: Array<{ name: string; value: string }>;
  };

function entries(values: Record<string, unknown> | undefined, server: string, kind: "env" | "headers") {
  const result: Array<{ name: string; value: string }> = [];
  for (const [name, value] of Object.entries(values ?? {})) {
    if (isSecretRef(value)) throw failedPrecondition(`Unresolved SecretRef on ZCode MCP server "${server}".`);
    if (typeof value !== "string") throw failedPrecondition(`Invalid ${kind} value on ZCode MCP server "${server}".`);
    result.push({ name, value });
  }
  return result;
}

export function zcodeProtocolMcpServers(servers: HarnessSessionOptions["mcpServers"]): ZcodeProtocolMcpServer[] {
  const result: ZcodeProtocolMcpServer[] = [];
  for (const server of servers ?? []) {
    const name = server.name.trim();
    if (!name) continue;
    if (server.transport === "stdio") {
      result.push({
        name,
        command: server.command,
        args: server.args ?? [],
        env: entries(server.env, name, "env"),
        ...(server.cwd && { cwd: server.cwd }),
      });
    } else {
      result.push({
        name,
        type: server.transport,
        url: server.url,
        headers: entries(server.headers, name, "headers"),
      });
    }
  }
  return result;
}
