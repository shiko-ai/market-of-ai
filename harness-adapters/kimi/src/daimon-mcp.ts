import { readFile, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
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

async function readConfig(file: string): Promise<Record<string, unknown> | undefined> {
  const raw = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw failedPrecondition("Kimi Daimon mcp.json is not valid JSON."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw failedPrecondition("Kimi Daimon mcp.json must be a JSON object.");
  return parsed as Record<string, unknown>;
}

function readServers(config: Record<string, unknown>): Record<string, unknown> {
  const servers = config.mcpServers;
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
  const previous = await readConfig(file);
  const current = readServers(previous ?? {});
  const originalServers = { ...current };
  const added = new Map<string, KimiMcpServer>();
  for (const server of servers) {
    const name = server.name.trim();
    if (!name) continue;
    if (Object.hasOwn(current, name) && !name.startsWith("shiko-"))
      throw failedPrecondition(`Kimi Daimon already defines an MCP server named "${name}".`, { code: "MCP_NAME_CONFLICT", server: name });
    const entry = toMcp(server);
    current[name] = entry;
    added.set(name, entry);
  }
  await ensureDir(join(profile, "daimon", "runtime", "kimi-code", "home"));
  if (added.size) await writeJsonAtomic(file, { ...previous, mcpServers: current });
  return {
    cleanup: async () => {
      if (!added.size) return;
      const config = await readConfig(file);
      if (!config) return;
      const next = readServers(config);
      for (const [name, entry] of added) {
        if (!isDeepStrictEqual(next[name], entry)) continue;
        if (Object.hasOwn(originalServers, name)) next[name] = originalServers[name];
        else delete next[name];
      }
      if (Object.keys(next).length || (previous && Object.hasOwn(previous, "mcpServers"))) config.mcpServers = next;
      else delete config.mcpServers;
      if (!previous && !Object.keys(config).length) await rm(file, { force: true });
      else await writeJsonAtomic(file, config);
    },
  };
}
