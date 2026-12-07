import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import {
  failedPrecondition,
  isSecretRef,
  unavailable,
  type HarnessMcpServer,
} from "@vortex-of-ai/ai-law-contracts";
import {
  JsonRpcPeer,
  LineTransport,
  SerialQueue,
  buildIsolatedEnv,
  ensureDir,
  spawnOwned,
  stopOwned,
  writeJsonAtomic,
} from "@vortex-of-ai/ai-tide-core";

export const GROUP_MCP_SERVER_NAME = "shiko-group-chat";
export const SECRETARY_MCP_SERVER_NAME = "shiko-secretary";
export const HOST_MCP_SERVER_NAMES = [GROUP_MCP_SERVER_NAME, SECRETARY_MCP_SERVER_NAME] as const;
export type CodexHostMcpName = (typeof HOST_MCP_SERVER_NAMES)[number];
export const isCodexHostMcpName = (name: string): name is CodexHostMcpName =>
  name === GROUP_MCP_SERVER_NAME || name === SECRETARY_MCP_SERVER_NAME;

function tomlMarkers(name: CodexHostMcpName): { begin: string; end: string; userPattern: RegExp } {
  if (name === SECRETARY_MCP_SERVER_NAME) {
    return {
      begin: "# BEGIN SHIKO-SECRETARY",
      end: "# END SHIKO-SECRETARY",
      userPattern: /^\s*\[\s*mcp_servers\s*\.\s*(?:"shiko-secretary"|'shiko-secretary'|shiko-secretary)(?:\s*\.\s*[^\]\r\n]+)?\s*\]/m,
    };
  }
  return {
    begin: "# BEGIN SHIKO-GROUP-CHAT",
    end: "# END SHIKO-GROUP-CHAT",
    userPattern: /^\s*\[\s*mcp_servers\s*\.\s*(?:"shiko-group-chat"|'shiko-group-chat'|shiko-group-chat)(?:\s*\.\s*[^\]\r\n]+)?\s*\]/m,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export class CodexStdioMcpProxy {
  readonly serverName: CodexHostMcpName;
  private readonly child: ChildProcess;
  private readonly peer: JsonRpcPeer;
  private initializing?: Promise<void>;
  private closed = false;

  private constructor(serverName: CodexHostMcpName, child: ChildProcess, peer: JsonRpcPeer) {
    this.serverName = serverName;
    this.child = child;
    this.peer = peer;
  }

  static async spawn(server: Extract<HarnessMcpServer, { transport: "stdio" }>, sessionEnv: Record<string, string> = {}): Promise<CodexStdioMcpProxy> {
    const serverName: CodexHostMcpName = isCodexHostMcpName(server.name) ? server.name : GROUP_MCP_SERVER_NAME;
    const resolvedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(server.env ?? {})) {
      if (isSecretRef(v)) {
        throw failedPrecondition(`Unresolved SecretRef "${k}" on MCP server "${server.name}".`);
      }
      if (!k.startsWith("SHIKO_SANDBOX_")) resolvedEnv[k] = v;
    }
    for (const key of ["TMPDIR", "TMP", "TEMP"]) {
      if (sessionEnv[key] !== undefined) resolvedEnv[key] = sessionEnv[key];
    }
    const launcher = sessionEnv.SHIKO_SANDBOX_EXEC;
    const args = server.args ?? [];
    const child = await spawnOwned(launcher ?? server.command, launcher ? [server.command, ...args] : args, {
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
    return new CodexStdioMcpProxy(serverName, child, peer);
  }

  ensureInitialized(): Promise<void> {
    return (this.initializing ??= (async () => {
      await this.peer.call("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "shiko-codex-adapter", version: "0.2.11" },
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

interface CodexMcpChannel {
  readonly name: CodexHostMcpName;
  readonly socketPath: string;
  readonly toolsCachePath: string;
  server?: Server;
  readonly clients: Set<Socket>;
  readonly routes: Map<string, CodexStdioMcpProxy>;
  cachedTools: unknown[];
}

export class CodexMcpHost {
  private readonly channels = new Map<CodexHostMcpName, CodexMcpChannel>();
  private readonly configWrites = new SerialQueue();
  private readonly socketDir: string;
  private bindDir?: string;
  private started?: Promise<void>;

  constructor(private readonly runtimeDir: string) {
    const preferredDir = join(runtimeDir, "codex-sockets");
    const useShort =
      process.platform !== "win32" && Buffer.byteLength(join(preferredDir, "m.sock")) > 96;
    this.socketDir = useShort
      ? join(tmpdir(), `shiko-cx.${createHash("sha256").update(runtimeDir).digest("hex").slice(0, 12)}`)
      : preferredDir;
    for (const name of HOST_MCP_SERVER_NAMES) {
      const isGroup = name === GROUP_MCP_SERVER_NAME;
      this.channels.set(name, {
        name,
        socketPath: join(this.socketDir, isGroup ? "m.sock" : "s.sock"),
        toolsCachePath: join(
          runtimeDir,
          isGroup ? "codex-mcp-tools.json" : "codex-secretary-mcp-tools.json",
        ),
        clients: new Set(),
        routes: new Map(),
        cachedTools: [],
      });
    }
  }

  get mcpSocketPath(): string {
    return this.channels.get(GROUP_MCP_SERVER_NAME)!.socketPath;
  }

  mcpSocketPathFor(name: CodexHostMcpName): string {
    return this.channels.get(name)!.socketPath;
  }

  async start(): Promise<void> {
    return (this.started ??= (async () => {
      await ensureDir(this.runtimeDir);
      const socketParent = await ensureDir(dirname(this.socketDir));
      const bindDir = await mkdtemp(join(socketParent, ".s-"));
      this.bindDir = bindDir;
      for (const channel of this.channels.values()) {
        const saved = await readFile(channel.toolsCachePath, "utf8")
          .then((raw) => asRecord(JSON.parse(raw)))
          .catch(() => null);
        if (Array.isArray(saved?.tools)) channel.cachedTools = saved.tools;
        const server = createServer((socket) => {
          channel.clients.add(socket);
          const decoder = new StringDecoder("utf8");
          let buffer = "";
          socket.on("error", () => socket.destroy());
          socket.once("close", () => channel.clients.delete(socket));
          socket.on("data", (chunk) => {
            buffer += decoder.write(chunk);
            let idx: number;
            while ((idx = buffer.indexOf("\n")) >= 0) {
              const raw = buffer.slice(0, idx).trim();
              buffer = buffer.slice(idx + 1);
              if (!raw) continue;
              void this.handleRequest(channel, raw).then((reply) => {
                if (reply && !socket.destroyed && socket.writable) {
                  socket.write(JSON.stringify(reply) + "\n");
                }
              });
            }
          });
        });

        const bindPath = join(bindDir, basename(channel.socketPath));
        channel.server = server;
        await once(server.listen(bindPath), "listening");
        await chmod(bindPath, 0o600);
      }

      // Publish only after every socket is ready. Node unlinks the private bind paths on close.
      const published = await lstat(this.socketDir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (published && !published.isSymbolicLink()) {
        throw failedPrecondition(`Socket directory path is already in use: ${this.socketDir}`);
      }
      const link = join(bindDir, "publish");
      await symlink(basename(bindDir), link, "dir");
      await rename(link, this.socketDir);
    })().catch(async (error) => {
      await this.closeServers();
      this.started = undefined;
      throw error;
    }));
  }

  ensureCodexConfig(codexHome: string, serverName: CodexHostMcpName = GROUP_MCP_SERVER_NAME): Promise<void> {
    return this.configWrites.run(() => this.writeCodexConfig(codexHome, serverName));
  }

  private async writeCodexConfig(codexHome: string, serverName: CodexHostMcpName): Promise<void> {
    const channel = this.channels.get(serverName)!;
    const markers = tomlMarkers(serverName);
    const mcpScript = fileURLToPath(new URL("./mcp-bridge.js", import.meta.url));
    const block = [
      markers.begin,
      `[mcp_servers.${JSON.stringify(serverName)}]`,
      `command = ${JSON.stringify(process.execPath)}`,
      `args = [${JSON.stringify(mcpScript)}, ${JSON.stringify(channel.socketPath)}, ${JSON.stringify(serverName)}]`,
      "",
      `[mcp_servers.${JSON.stringify(serverName)}.env]`,
      `ELECTRON_RUN_AS_NODE = "1"`,
      markers.end,
    ].join("\n");

    await ensureDir(codexHome);
    const configPath = join(codexHome, "config.toml");
    const current = await readFile(configPath, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return "";
      throw err;
    });

    const pattern = new RegExp(`${markers.begin}[\\s\\S]*?${markers.end}`, "m");
    let next: string;
    if (pattern.test(current)) {
      next = current.replace(pattern, block);
    } else if (markers.userPattern.test(current)) {
      // Respect a user-managed entry outside our managed markers.
      return;
    } else {
      const topLevel = current.split(/^\s*\[/m, 1)[0];
      if (/^\s*mcp_servers\s*=/m.test(topLevel)) {
        throw failedPrecondition("Codex config.toml defines mcp_servers as an inline table; convert it to [mcp_servers.<name>] tables first.", {
          code: "CODEX_INLINE_MCP_SERVERS_UNSUPPORTED",
        });
      }
      const sep = current.length === 0 ? "" : current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
      next = `${current}${sep}${block}\n`;
    }
    if (next === current) return;
    await writeFile(configPath, next, { mode: 0o600 });
  }

  async register(threadId: string, proxy: CodexStdioMcpProxy): Promise<void> {
    const channel = this.channels.get(proxy.serverName)!;
    const previous = channel.routes.get(threadId);
    channel.routes.set(threadId, proxy);
    if (previous && previous !== proxy) await previous.close().catch(() => {});
    if (await this.discoverTools(channel, proxy)) this.notifyToolsChanged(channel);
  }

  async refreshMcpTools(): Promise<void> {
    await Promise.all(Array.from(this.channels.values(), async (channel) => {
      const proxy = channel.routes.values().next().value;
      if (proxy) await this.discoverTools(channel, proxy, true);
      this.notifyToolsChanged(channel);
    }));
  }

  private async discoverTools(channel: CodexMcpChannel, proxy: CodexStdioMcpProxy, includeEmpty = false): Promise<boolean> {
    try {
      const reply = await proxy.forward({ jsonrpc: "2.0", id: "shiko-discover", method: "tools/list", params: {} });
      const tools = asRecord(reply?.result)?.tools;
      if (Array.isArray(tools) && (includeEmpty || tools.length > 0)) {
        const changed = JSON.stringify(channel.cachedTools) !== JSON.stringify(tools);
        channel.cachedTools = tools;
        await writeJsonAtomic(channel.toolsCachePath, { tools }, { mode: 0o600 }).catch(() => {});
        return changed;
      }
    } catch {}
    return false;
  }

  unregister(threadId: string, proxy?: CodexStdioMcpProxy): void {
    if (proxy) {
      const channel = this.channels.get(proxy.serverName);
      if (channel && channel.routes.get(threadId) === proxy) {
        channel.routes.delete(threadId);
      }
      return;
    }
    for (const channel of this.channels.values()) {
      channel.routes.delete(threadId);
    }
  }

  private notifyToolsChanged(channel: CodexMcpChannel): void {
    const line = JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }) + "\n";
    for (const client of channel.clients) {
      if (!client.destroyed && client.writable) client.write(line);
    }
  }

  private isBoundElsewhere(channel: CodexMcpChannel, threadId: string): boolean {
    for (const other of this.channels.values()) {
      if (other !== channel && other.routes.has(threadId)) return true;
    }
    return false;
  }

  private async handleRequest(channel: CodexMcpChannel, raw: string): Promise<Record<string, unknown> | null> {
    let rpc: Record<string, unknown>;
    try {
      rpc = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }
    const id = rpc.id;
    const method = typeof rpc.method === "string" ? rpc.method : "";
    const params = asRecord(rpc.params);
    const meta = asRecord(params?._meta);
    const turnMeta = asRecord(meta?.["x-codex-turn-metadata"]);
    const threadId =
      (typeof meta?.threadId === "string" ? meta.threadId : undefined) ??
      (typeof turnMeta?.thread_id === "string" ? turnMeta.thread_id : undefined) ??
      (typeof meta?.sessionId === "string" ? meta.sessionId : undefined);

    const proxy = threadId
      ? channel.routes.get(threadId)
      : method === "tools/list" || method === "initialize"
        ? channel.routes.values().next().value
        : undefined;

    if (!proxy) {
      if (id === undefined) return null;
      if (method === "initialize") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: channel.name, version: "0.1.0" },
          },
        };
      }
      if (method === "tools/list") {
        if (threadId && this.isBoundElsewhere(channel, threadId)) {
          return { jsonrpc: "2.0", id, result: { tools: [] } };
        }
        return { jsonrpc: "2.0", id, result: { tools: channel.cachedTools } };
      }
      if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "No active Shiko session is bound to this Codex thread." },
      };
    }

    try {
      const forwarded = await proxy.forward(rpc);
      if (method === "tools/list") {
        const tools = asRecord(forwarded?.result)?.tools;
        if (Array.isArray(tools) && tools.length > 0) {
          channel.cachedTools = tools;
          await writeJsonAtomic(channel.toolsCachePath, { tools }, { mode: 0o600 }).catch(() => {});
        }
      }
      return forwarded;
    } catch (error) {
      if (id === undefined) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  async close(): Promise<void> {
    await this.started?.catch(() => {});
    await this.closeServers();
  }

  private async closeServers(): Promise<void> {
    for (const channel of this.channels.values()) {
      const server = channel.server;
      channel.server = undefined;
      const closed = server?.listening ? new Promise<void>((done) => server.close(() => done())) : undefined;
      for (const client of channel.clients) client.destroy();
      channel.clients.clear();
      for (const proxy of channel.routes.values()) await proxy.close().catch(() => {});
      channel.routes.clear();
      await closed;
    }
    if (this.bindDir) {
      await rm(this.bindDir, { recursive: true, force: true }).catch(() => {});
      this.bindDir = undefined;
    }
  }
}
