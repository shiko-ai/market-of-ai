import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  failedPrecondition, isSecretRef,
  type HarnessMcpServer, type HarnessSessionOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, findPathExecutables, KeyedSerialQueue, writeJsonAtomic } from "@vortex-of-ai/ai-tide-core";
import { zcodeExtraDirs } from "./shared.js";

type ZcodeMcpServer =
  | {
    type: "stdio";
    command: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
    enabled: true;
    timeoutMs?: number;
  }
  | {
    type: "http" | "sse";
    url: string;
    headers?: Record<string, string>;
    enabled: true;
    timeoutMs?: number;
  };

const queues = new KeyedSerialQueue();

function configFile(storageDir: string) {
  return join(storageDir, "cli", "config.json");
}

async function readConfig(file: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw failedPrecondition("ZCode CLI config must be a JSON object.");
    return parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    if (error instanceof SyntaxError) throw failedPrecondition("ZCode CLI config is not valid JSON.");
    throw error;
  }
}

async function toZcodeMcp(server: HarnessMcpServer, env: Record<string, string>): Promise<ZcodeMcpServer> {
  if (server.transport === "stdio") {
    let command = server.command;
    if (!isAbsolute(command)) {
      const found = (await findPathExecutables([command], { env, extraDirs: zcodeExtraDirs() }))[0];
      if (!found) throw failedPrecondition(`Could not resolve MCP command "${command}" for ZCode.`);
      command = found;
    }
    const entries: Record<string, string> = {};
    for (const [name, value] of Object.entries(server.env ?? {})) {
      if (isSecretRef(value)) throw failedPrecondition(`Unresolved SecretRef "${name}" on ZCode MCP server "${server.name}".`);
      entries[name] = value;
    }
    return {
      type: "stdio",
      command: resolve(command),
      ...(server.args?.length && { args: server.args }),
      ...(server.cwd && isAbsolute(server.cwd) && { cwd: resolve(server.cwd) }),
      ...(Object.keys(entries).length && { env: entries }),
      enabled: true,
    };
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(server.headers ?? {})) {
    if (isSecretRef(value)) throw failedPrecondition(`Unresolved SecretRef header "${name}" on ZCode MCP server "${server.name}".`);
    headers[name] = value;
  }
  return {
    type: server.transport,
    url: server.url,
    ...(Object.keys(headers).length && { headers }),
    enabled: true,
  };
}

export async function prepareZcodeMcp(
  storageDir: string,
  servers: HarnessSessionOptions["mcpServers"],
  env: Record<string, string>,
): Promise<{ cleanup: () => Promise<void> }> {
  if (!servers?.length) return { cleanup: async () => {} };
  const file = configFile(storageDir);
  const queue = resolve(file);
  const added = new Set<string>();
  let hadMcp = false, hadServers = false;
  await ensureDir(dirname(file));
  await queues.run(queue, async () => {
    const config = await readConfig(file);
    const mcp = config.mcp && typeof config.mcp === "object" && !Array.isArray(config.mcp)
      ? config.mcp as Record<string, unknown> : {};
    hadMcp = Object.hasOwn(config, "mcp");
    hadServers = Boolean(mcp.servers && typeof mcp.servers === "object" && !Array.isArray(mcp.servers));
    const existing = hadServers
      ? { ...(mcp.servers as Record<string, unknown>) } : {};
    for (const server of servers) {
      const name = server.name.trim();
      if (!name) continue;
      if (Object.hasOwn(existing, name)) {
        const current = existing[name];
        const record = current && typeof current === "object" && !Array.isArray(current)
          ? current as Record<string, unknown> : {};
        const owner = record.env && typeof record.env === "object" && !Array.isArray(record.env)
          ? record.env as Record<string, unknown> : {};
        const stale = (typeof record.command === "string" && record.command.includes("host-mcp.mjs"))
          || owner.SHIKO_HOST_MCP_NAME === name;
        if (!stale)
          throw failedPrecondition(`ZCode already defines an MCP server named "${name}".`, { code: "MCP_NAME_CONFLICT", server: name });
      }
      existing[name] = await toZcodeMcp(server, env);
      added.add(name);
    }
    config.mcp = { ...mcp, servers: existing };
    await writeJsonAtomic(file, config);
  });
  return {
    cleanup: async () => {
      if (!added.size) return;
      await queues.run(queue, async () => {
        const config = await readConfig(file);
        const mcp = config.mcp && typeof config.mcp === "object" && !Array.isArray(config.mcp)
          ? config.mcp as Record<string, unknown> : {};
        const existing = mcp.servers && typeof mcp.servers === "object" && !Array.isArray(mcp.servers)
          ? { ...(mcp.servers as Record<string, unknown>) } : {};
        for (const name of added) delete existing[name];
        const nextMcp = { ...mcp };
        if (hadServers || Object.keys(existing).length) nextMcp.servers = existing;
        else delete nextMcp.servers;
        if (hadMcp || Object.keys(nextMcp).length) config.mcp = nextMcp;
        else delete config.mcp;
        await writeJsonAtomic(file, config);
      });
    },
  };
}
