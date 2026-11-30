import type { ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { failedPrecondition, isSecretRef, unavailable, type HarnessMcpServer } from "@vortex-of-ai/ai-law-contracts";
import {
  JsonRpcPeer,
  LineTransport,
  buildIsolatedEnv,
  spawnOwned,
  stopOwned,
} from "@vortex-of-ai/ai-tide-core";

export const HOST_MCP_NAMES = ["shiko-group-chat", "shiko-secretary"] as const;
export type HostMcpName = (typeof HOST_MCP_NAMES)[number];
export const isHostMcpName = (name: string): name is HostMcpName =>
  name === "shiko-group-chat" || name === "shiko-secretary";

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export class StdioMcpProxy {
  readonly serverName: HostMcpName;
  private readonly child: ChildProcess;
  private readonly peer: JsonRpcPeer;
  private initializing?: Promise<void>;
  private closed = false;

  private constructor(serverName: HostMcpName, child: ChildProcess, peer: JsonRpcPeer) {
    this.serverName = serverName;
    this.child = child;
    this.peer = peer;
  }

  static async spawn(server: Extract<HarnessMcpServer, { transport: "stdio" }>, serverName: HostMcpName): Promise<StdioMcpProxy> {
    const resolvedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(server.env ?? {})) {
      if (isSecretRef(v)) {
        throw failedPrecondition(`Unresolved SecretRef "${k}" on MCP server "${server.name}".`);
      }
      resolvedEnv[k] = v;
    }
    const child = await spawnOwned(server.command, server.args ?? [], {
      cwd: server.cwd ? resolve(server.cwd) : undefined,
      env: buildIsolatedEnv(process.env, resolvedEnv),
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (!child.stdin || !child.stdout) {
      await stopOwned(child);
      throw unavailable(`Failed to open stdio pipes for MCP server "${server.name}".`);
    }
    child.stderr?.resume();
    const peer = new JsonRpcPeer(new LineTransport({ input: child.stdout, output: child.stdin }), {
      defaultTimeoutMs: 15_000,
    });
    return new StdioMcpProxy(serverName, child, peer);
  }

  ensureInitialized(): Promise<void> {
    return (this.initializing ??= (async () => {
      await this.peer.call("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "shiko-antigravity-adapter", version: "0.1.5" },
      });
      this.peer.notify("notifications/initialized", {});
    })().catch((error) => {
      this.initializing = undefined;
      throw error;
    }));
  }

  async forward(rpc: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    if (this.closed || this.peer.isClosed) return null;
    const id = rpc.id;
    const method = typeof rpc.method === "string" ? rpc.method : "";
    const params = asRecord(rpc.params) ?? {};
    if (method === "initialize") {
      await this.ensureInitialized();
      return id === undefined
        ? null
        : {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: { listChanged: true } },
              serverInfo: { name: this.serverName, version: "0.1.0" },
            },
          };
    }
    if (method === "notifications/initialized") return null;
    if (method === "ping") return id === undefined ? null : { jsonrpc: "2.0", id, result: {} };
    if (id === undefined) return null;
    await this.ensureInitialized();
    const result = await this.peer.call(method, params);
    return { jsonrpc: "2.0", id, result };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.peer.close();
    await stopOwned(this.child);
  }
}
