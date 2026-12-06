import { readFile, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  failedPrecondition, isSecretRef,
  type HarnessMcpServer, type HarnessSessionOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, writeJsonAtomic } from "@vortex-of-ai/ai-tide-core";

type KimiMcpServer =
  | { command: string; args?: string[]; cwd?: string; env?: Record<string, string>; enabled?: boolean }
  | { url: string; headers?: Record<string, string>; transport?: "sse"; enabled?: boolean };

function configFile(profile: string) {
  return join(profile, "daimon", "runtime", "kimi-code", "home", "mcp.json");
}

async function readServers(file: string): Promise<Record<string, unknown>> {
  const raw = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw failedPrecondition("Kimi Daimon mcp.json is not valid JSON."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw failedPrecondition("Kimi Daimon mcp.json must be a JSON object.");
  const servers = (parsed as Record<string, unknown>).mcpServers;
  return servers && typeof servers === "object" && !Array.isArray(servers)
    ? { ...(servers as Record<string, unknown>) } : {};
}

function toMcp(server: HarnessMcpServer): KimiMcpServer {
  if (server.transport === "stdio") {
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(server.env ?? {})) {
      if (isSecretRef(value)) throw failedPrecondition(`Unresolved SecretRef "${name}" on Kimi MCP server "${server.name}".`);
      env[name] = value;
    }
    return {
      command: isAbsolute(server.command) ? resolve(server.command) : server.command,
      ...(server.args?.length && { args: server.args }),
      ...(server.cwd && isAbsolute(server.cwd) && { cwd: resolve(server.cwd) }),
      ...(Object.keys(env).length && { env }),
      enabled: true,
    };
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(server.headers ?? {})) {
    if (isSecretRef(value)) throw failedPrecondition(`Unresolved SecretRef header "${name}" on Kimi MCP server "${server.name}".`);
    headers[name] = value;
  }
  return {
    url: server.url,
    ...(server.transport === "sse" && { transport: "sse" as const }),
    ...(Object.keys(headers).length && { headers }),
    enabled: true,
  };
}

export async function prepareKimiDaimonMcp(
  profile: string,
  servers: HarnessSessionOptions["mcpServers"],
): Promise<{ cleanup: () => Promise<void> }> {
  if (!servers?.length) return { cleanup: async () => {} };
  const file = configFile(profile);
  const existed = await readFile(file, "utf8").then(() => true, () => false);
  const current = await readServers(file);
  const added = new Set<string>();
  for (const server of servers) {
    const name = server.name.trim();
    if (!name) continue;
    if (Object.hasOwn(current, name) && !name.startsWith("shiko-"))
      throw failedPrecondition(`Kimi Daimon already defines an MCP server named "${name}".`, { code: "MCP_NAME_CONFLICT", server: name });
    current[name] = toMcp(server);
    added.add(name);
  }
  await ensureDir(join(profile, "daimon", "runtime", "kimi-code", "home"));
  await writeJsonAtomic(file, { mcpServers: current });
  return {
    cleanup: async () => {
      if (!added.size) return;
      const next = await readServers(file);
      for (const name of added) delete next[name];
      if (!existed && !Object.keys(next).length) await rm(file, { force: true });
      else await writeJsonAtomic(file, { mcpServers: next });
    },
  };
}
