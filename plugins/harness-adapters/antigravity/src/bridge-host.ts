import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { failedPrecondition, isVortexError, timeoutError, unavailable, type HostMcpCatalog, type HostMcpSyncResult } from "@vortex-of-ai/ai-law-contracts";
import { JsonRpcPeer, LineTransport, SerialQueue, ensureDir, redactLogText, writeJsonAtomic } from "@vortex-of-ai/ai-tide-core";
import { asRecord, HOST_MCP_NAMES, type HostMcpName, type StdioMcpProxy } from "./mcp-proxy.js";
import { ANTIGRAVITY_TARGET_ID } from "./location.js";
import { adapterVersion } from "./adapter-version.js";
import { QUOTA_ERROR_TEXT_LIMIT } from "./quota.js";
import {
  desktopDeliveryTimeout, desktopDeliveryUnconfirmed, desktopDisconnected, desktopNotConnected, desktopNotSubmitted,
  desktopRefused, desktopRequestFailed, desktopTimeout,
} from "./desktop-errors.js";

const SIDECAR_ID = "shiko-antigravity-bridge";
const LIST_CHANGED = JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }) + "\n";
const bridgeMessages = new Set([
  desktopDeliveryTimeout, desktopDeliveryUnconfirmed, desktopDisconnected, desktopNotConnected, desktopNotSubmitted,
  desktopRefused, desktopRequestFailed, desktopTimeout,
]);
type SyncResult = HostMcpSyncResult & { connectedAdapterVersion?: string };

async function readOptionalJsonObject(filePath: string): Promise<Record<string, unknown>> {
  const raw = await readFile(filePath, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return "";
    throw err;
  });
  if (!raw.trim()) return {};
  return asRecord(JSON.parse(raw)) ?? {};
}

interface HostMcpChannel {
  readonly name: HostMcpName;
  readonly socketPath: string;
  readonly toolsCachePath: string;
  server?: Server;
  readonly clients: Set<Socket>;
  readonly routes: Map<string, StdioMcpProxy>;
  readonly proxies: Set<StdioMcpProxy>;
  cachedTools: unknown[];
  cacheMetadata?: Record<string, unknown>;
  authoritative?: boolean;
}

export class AntigravityBridgeHost {
  readonly bridgeSocketPath: string;
  private readonly socketDir: string;
  private bindDir?: string;
  private bridgeServer?: Server;
  private bridgePeer?: JsonRpcPeer;
  private bridgeSocket?: Socket;
  private sidecar?: { socket: Socket; version?: string };
  private upgradedSetup = false;
  private readonly mcpChannels = new Map<HostMcpName, HostMcpChannel>();
  private readonly cacheWriter = new SerialQueue();
  private readonly listeners = new Set<(result: SyncResult) => void>();
  private started?: Promise<void>;

  constructor(private readonly runtimeDir: string) {
    const socketDirName = `shiko-ag-${createHash("sha256").update(`sockets:${runtimeDir}`).digest("hex").slice(0, 12)}`;
    const preferredDir = join(runtimeDir, socketDirName);
    const useShort =
      process.platform !== "win32" && Buffer.byteLength(join(preferredDir, "m.sock")) > 96;
    this.socketDir = useShort ? join(tmpdir(), socketDirName) : preferredDir;
    this.bridgeSocketPath = join(this.socketDir, "b.sock");
    for (const name of HOST_MCP_NAMES) {
      const isGroup = name === "shiko-group-chat";
      this.mcpChannels.set(name, {
        name,
        socketPath: join(this.socketDir, isGroup ? "m.sock" : "s.sock"),
        toolsCachePath: join(
          runtimeDir,
          isGroup ? "antigravity-mcp-tools.json" : "antigravity-secretary-mcp-tools.json",
        ),
        clients: new Set(),
        routes: new Map(),
        proxies: new Set(),
        cachedTools: [],
      });
    }
  }

  get mcpSocketPath(): string {
    return this.mcpChannels.get("shiko-group-chat")!.socketPath;
  }

  mcpSocketPathFor(name: HostMcpName): string {
    return this.mcpChannels.get(name)!.socketPath;
  }

  get connected(): boolean {
    return Boolean(this.bridgePeer && !this.bridgePeer.isClosed);
  }

  get aligned(): boolean {
    return this.connected && this.sidecar?.socket === this.bridgeSocket && this.sidecar?.version === adapterVersion;
  }

  onHostMcpChange(listener: (result: SyncResult) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private syncResult(updatedChannels: HostMcpName[] = []): SyncResult {
    const connectedAdapterVersion = this.sidecar?.version;
    const hostReloadRequired = this.sidecar ? connectedAdapterVersion !== adapterVersion : this.upgradedSetup;
    return {
      targetId: ANTIGRAVITY_TARGET_ID, adapterVersion, updatedChannels, hostReloadRequired,
      ...(connectedAdapterVersion && { connectedAdapterVersion }),
      ...(hostReloadRequired && { reason: "BRIDGE_VERSION_MISMATCH", suggestedAction: "reopen-desktop" }),
      cachedCounts: Object.fromEntries([...this.mcpChannels].map(([name, channel]) => [name, channel.cachedTools.length])),
    };
  }

  syncHostMcp(catalog: HostMcpCatalog): Promise<SyncResult> {
    return this.cacheWriter.run(async () => {
      const updated: HostMcpName[] = [];
      for (const [name, channel] of this.mcpChannels) {
        const source = catalog.channels[name];
        if (!source) continue;
        const metadata = {
          specVersion: "1", providerPluginId: catalog.providerPluginId, providerVersion: catalog.providerVersion,
          adapterVersion, toolsFingerprint: source.fingerprint,
        };
        if (Object.entries(metadata).some(([key, value]) => channel.cacheMetadata?.[key] !== value) ||
            !isDeepStrictEqual(channel.cachedTools, source.tools)) {
          await writeJsonAtomic(channel.toolsCachePath, { ...metadata, updatedAt: new Date().toISOString(), tools: source.tools });
          channel.cachedTools = source.tools;
          channel.cacheMetadata = metadata;
          updated.push(name);
          this.notifyToolsChanged(channel);
        }
        channel.authoritative = true;
      }
      return this.syncResult(updated);
    });
  }

  async start(): Promise<void> {
    return (this.started ??= (async () => {
      const socketParent = await ensureDir(dirname(this.socketDir));
      await ensureDir(this.runtimeDir);
      const bindDir = await mkdtemp(join(socketParent, ".s-"));
      this.bindDir = bindDir;

      const bridgeServer = createServer((socket) => {
        this.bridgeSocket?.destroy();
        this.bridgeSocket = socket;
        const transport = new LineTransport({ input: socket, output: socket, onClose: () => socket.destroy() });
        const peer = new JsonRpcPeer(transport, { defaultTimeoutMs: 30_000 });
        this.bridgePeer = peer;
        peer.onNotification("bridge.hello", ({ adapterVersion: version }) => {
          if (this.bridgePeer !== peer) return;
          this.sidecar = { socket, version: typeof version === "string" ? version : undefined };
          const result = this.syncResult();
          for (const listener of this.listeners) listener(result);
        });
        socket.on("error", () => socket.destroy());
        socket.once("close", () => {
          if (this.bridgePeer === peer) {
            this.bridgePeer = undefined;
            this.bridgeSocket = undefined;
          }
        });
      });

      const bridgeBindPath = join(bindDir, basename(this.bridgeSocketPath));
      this.bridgeServer = bridgeServer;
      await once(bridgeServer.listen(bridgeBindPath), "listening");
      await chmod(bridgeBindPath, 0o600);

      for (const channel of this.mcpChannels.values()) {
        const savedTools = await readOptionalJsonObject(channel.toolsCachePath).catch(() => ({} as Record<string, unknown>));
        if (Array.isArray(savedTools.tools)) {
          channel.cachedTools = savedTools.tools;
          channel.cacheMetadata = savedTools;
        }

        const mcpServer = createServer((socket) => {
          channel.clients.add(socket);
          const decoder = new StringDecoder("utf8");
          let buffer = "";
          socket.on("error", () => socket.destroy());
          socket.once("close", () => channel.clients.delete(socket));
          if (channel.cacheMetadata?.toolsFingerprint) socket.write(LIST_CHANGED);
          socket.on("data", (chunk) => {
            buffer += decoder.write(chunk);
            let idx: number;
            while ((idx = buffer.indexOf("\n")) >= 0) {
              const raw = buffer.slice(0, idx).trim();
              buffer = buffer.slice(idx + 1);
              if (!raw) continue;
              void this.handleMcpRequest(channel, raw).then((reply) => {
                if (reply && !socket.destroyed && socket.writable) {
                  socket.write(JSON.stringify(reply) + "\n");
                }
              });
            }
          });
        });

        const bindPath = join(bindDir, basename(channel.socketPath));
        channel.server = mcpServer;
        await once(mcpServer.listen(bindPath), "listening");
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

  private async writeJsonIfChanged(filePath: string, data: Record<string, unknown>, mode: number): Promise<void> {
    const next = JSON.stringify(data, null, 2) + "\n";
    const current = await readFile(filePath, "utf8").catch(() => "");
    if (current === next) return;
    await writeJsonAtomic(filePath, data, { mode });
  }

  private isShikoManagedMcpEntry(entry: unknown, mcpScript: string, channel: HostMcpChannel): boolean {
    const rec = asRecord(entry);
    if (!rec || !Array.isArray(rec.args) || typeof rec.args[0] !== "string") return false;
    const scriptArg = rec.args[0];
    const socketArg = typeof rec.args[1] === "string" ? rec.args[1] : "";
    const env = asRecord(rec.env);
    const hasCustomEnv = env !== null && Object.keys(env).some((k) => k !== "ELECTRON_RUN_AS_NODE");
    if (hasCustomEnv) return false;
    if (scriptArg === mcpScript && (!socketArg || socketArg === channel.socketPath)) return true;
    const isShikoBridgeName = /(?:^|[/\\])mcp-bridge\.js$/.test(scriptArg);
    const isShikoSocket =
      socketArg === channel.socketPath ||
      /(?:^|[/\\])(?:antigravity-(?:secretary-)?mcp\.sock|shiko-ag-[0-9a-f]{12}[/\\][ms]\.sock)$/.test(socketArg);
    return isShikoBridgeName && isShikoSocket;
  }

  private isBoundElsewhere(channel: HostMcpChannel, convId: string): boolean {
    for (const other of this.mcpChannels.values()) {
      if (other !== channel && other.routes.has(convId)) return true;
    }
    return false;
  }

  async ensureDesktopSetup(configDir: string): Promise<{ conflictedChannels: Set<HostMcpName> }> {
    const sidecarScript = fileURLToPath(new URL("./sidecar-bridge.js", import.meta.url));
    const mcpScript = fileURLToPath(new URL("./mcp-bridge.js", import.meta.url));
    const isElectron = Boolean(process.versions.electron);

    // 1. Register documented Antigravity Sidecar (use /usr/bin/env ELECTRON_RUN_AS_NODE=1 when hosted inside Electron)
    const sidecarFile = join(configDir, "sidecars", SIDECAR_ID, "sidecar.json");
    const sidecarCmd = isElectron && process.platform !== "win32"
      ? { command: "/usr/bin/env", args: ["ELECTRON_RUN_AS_NODE=1", process.execPath, sidecarScript, this.bridgeSocketPath] }
      : { command: process.execPath, args: [sidecarScript, this.bridgeSocketPath] };
    const priorSidecar = await readOptionalJsonObject(sidecarFile);
    if (Array.isArray(priorSidecar.args) &&
        priorSidecar.args.some((arg) => typeof arg === "string" && basename(arg) === "sidecar-bridge.js" && arg !== sidecarScript))
      this.upgradedSetup = true;
    await this.writeJsonIfChanged(
      sidecarFile,
      {
        ...sidecarCmd,
        restart_policy: "always",
        display_name: "Shiko Antigravity Bridge",
        description: "Bridges Shiko Harness Adapter requests to local Antigravity ConversationService and agentapi.",
      },
      0o644,
    );

    // 2. Enable sidecar in config.json without clobbering user settings
    const configPath = join(configDir, "config.json");
    const cfg = await readOptionalJsonObject(configPath);
    const sidecars = asRecord(cfg.sidecars) ?? {};
    const current = asRecord(sidecars[SIDECAR_ID]) ?? {};
    if (current.enabled !== true) {
      sidecars[SIDECAR_ID] = { ...current, enabled: true, schemaVersion: 1 };
      await writeJsonAtomic(configPath, { ...cfg, sidecars }, { mode: 0o600 });
    }

    // 3. Merge stdio MCP bridge entries for official host MCP channels without touching user servers or loosening file mode
    const mcpConfigPath = join(configDir, "mcp_config.json");
    const existingMode = await stat(mcpConfigPath).then((st) => st.mode & 0o777, () => 0o600);
    const mcpDoc = await readOptionalJsonObject(mcpConfigPath);
    const servers = asRecord(mcpDoc.mcpServers) ?? {};
    const conflictedChannels = new Set<HostMcpName>();
    for (const channel of this.mcpChannels.values()) {
      if (
        Object.prototype.hasOwnProperty.call(servers, channel.name) &&
        !this.isShikoManagedMcpEntry(servers[channel.name], mcpScript, channel)
      ) {
        conflictedChannels.add(channel.name);
        continue;
      }
      const previous = asRecord(servers[channel.name]);
      if (Array.isArray(previous?.args) && previous.args[0] !== mcpScript) this.upgradedSetup = true;
      servers[channel.name] = {
        command: process.execPath,
        args: [mcpScript, channel.socketPath, channel.name],
        env: { ELECTRON_RUN_AS_NODE: "1" },
      };
    }
    await this.writeJsonIfChanged(mcpConfigPath, { ...mcpDoc, mcpServers: servers }, existingMode);
    return { conflictedChannels };
  }

  async trackMcpProxy(proxy: StdioMcpProxy): Promise<void> {
    const channel = this.mcpChannels.get(proxy.serverName)!;
    channel.proxies.add(proxy);
    if (await this.discoverTools(channel, proxy)) this.notifyToolsChanged(channel);
  }

  async refreshMcpTools(): Promise<void> {
    await Promise.all(Array.from(this.mcpChannels.values(), async (channel) => {
      const proxy = channel.routes.values().next().value ?? channel.proxies.values().next().value;
      if (proxy) await this.discoverTools(channel, proxy, true);
      this.notifyToolsChanged(channel);
    }));
  }

  private async discoverTools(channel: HostMcpChannel, proxy: StdioMcpProxy, includeEmpty = false): Promise<boolean> {
    if (channel.authoritative) return false;
    try {
      const reply = await proxy.forward({ jsonrpc: "2.0", id: "shiko-discover", method: "tools/list", params: {} });
      const tools = asRecord(reply?.result)?.tools;
      if (Array.isArray(tools) && (includeEmpty || tools.length > 0)) return this.cacheProxyTools(channel, tools);
    } catch {}
    return false;
  }

  private cacheProxyTools(channel: HostMcpChannel, tools: unknown[]): Promise<boolean> {
    return this.cacheWriter.run(async () => {
      if (channel.authoritative || isDeepStrictEqual(channel.cachedTools, tools)) return false;
      channel.cachedTools = tools;
      channel.cacheMetadata = undefined;
      await this.writeJsonIfChanged(channel.toolsCachePath, { tools }, 0o600).catch(() => {});
      return true;
    });
  }

  untrackMcpProxy(proxy: StdioMcpProxy): void {
    this.mcpChannels.get(proxy.serverName)?.proxies.delete(proxy);
  }

  private notifyToolsChanged(channel: HostMcpChannel): void {
    for (const client of channel.clients) {
      if (!client.destroyed && client.writable) client.write(LIST_CHANGED);
    }
  }

  registerMcp(conversationId: string, proxy: StdioMcpProxy): void {
    const channel = this.mcpChannels.get(proxy.serverName)!;
    channel.routes.set(conversationId, proxy);
    channel.proxies.add(proxy);
  }

  unregisterMcp(conversationId: string, serverName?: HostMcpName): void {
    if (serverName) {
      this.mcpChannels.get(serverName)?.routes.delete(conversationId);
      return;
    }
    for (const channel of this.mcpChannels.values()) {
      channel.routes.delete(conversationId);
    }
  }

  async callBridge<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    const peer = this.bridgePeer;
    const sending = method === "conversation.create" || method === "conversation.send";
    if (!peer || peer.isClosed) {
      throw unavailable(desktopNotConnected, sending ? { code: "NOT_SENT" } : undefined);
    }
    try {
      return await peer.call<T>(method, params, timeoutMs);
    } catch (error) {
      const failure = isVortexError(error) ? error : undefined;
      if (failure?.code === "TIMEOUT") throw timeoutError(desktopTimeout);
      const message = failure?.code === "UNAVAILABLE" && bridgeMessages.has(failure.message) ? failure.message : undefined;
      // Older sidecars included the HTTP status in the error prefix before the response body.
      const oldStatus = /^ConversationService\/(?:CreateConversation|GetConversation) failed \(HTTP ([1-5]\d{2})\)/.exec(failure?.message ?? "");
      const status = failure?.details?.status ?? Number(oldStatus?.[1]);
      const hasStatus = typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599;
      if (!message && !hasStatus && peer.isClosed) throw unavailable(desktopDisconnected);
      const code = failure?.details?.code;
      const notSent = sending && code === "NOT_SENT" &&
        (message === desktopNotConnected || message === desktopNotSubmitted || message === desktopRefused || status === 429);
      const retryAfter = status === 429 && typeof failure?.details?.retryAfter === "string"
        ? redactLogText(failure.details.retryAfter.slice(0, 128)) : undefined;
      const quotaBody = status === 429 && typeof failure?.details?.quotaBody === "string"
        ? redactLogText(failure.details.quotaBody.slice(0, QUOTA_ERROR_TEXT_LIMIT)) : undefined;
      const details = {
        ...(hasStatus && { status }),
        ...(retryAfter && { retryAfter }),
        ...(quotaBody && { quotaBody }),
        ...(notSent ? { code: "NOT_SENT" } : message === desktopRefused && code === "ECONNREFUSED" ? { code } : {}),
      };
      throw unavailable(message ?? desktopRequestFailed, Object.keys(details).length ? details : undefined);
    }
  }

  private async handleMcpRequest(channel: HostMcpChannel, raw: string): Promise<Record<string, unknown> | null> {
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
    const convId =
      (typeof meta?.["antigravity.google/conversation_id"] === "string"
        ? meta["antigravity.google/conversation_id"]
        : undefined) ??
      (typeof meta?.["antigravity.google/root_conversation_id"] === "string"
        ? meta["antigravity.google/root_conversation_id"]
        : undefined);

    const proxy = convId
      ? channel.routes.get(convId)
      : method === "tools/list" || method === "initialize"
        ? (method === "tools/list" && channel.authoritative ? undefined :
          (channel.routes.values().next().value ?? channel.proxies.values().next().value))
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
        if (convId && this.isBoundElsewhere(channel, convId)) {
          return { jsonrpc: "2.0", id, result: { tools: [] } };
        }
        return { jsonrpc: "2.0", id, result: { tools: channel.cachedTools } };
      }
      if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "No active Shiko session is bound to this Antigravity conversation." },
      };
    }

    try {
      const forwarded = await proxy.forward(rpc);
      if (method === "tools/list") {
        const tools = asRecord(forwarded?.result)?.tools;
        if (Array.isArray(tools) && tools.length > 0) {
          await this.cacheProxyTools(channel, tools);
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
    const bridgeServer = this.bridgeServer;
    this.bridgeServer = undefined;
    const bridgeClosed = bridgeServer?.listening
      ? new Promise<void>((done) => bridgeServer.close(() => done()))
      : undefined;
    this.bridgeSocket?.destroy();
    for (const channel of this.mcpChannels.values()) {
      const server = channel.server;
      channel.server = undefined;
      const closed = server?.listening ? new Promise<void>((done) => server.close(() => done())) : undefined;
      for (const client of channel.clients) client.destroy();
      channel.clients.clear();
      for (const proxy of channel.proxies) await proxy.close().catch(() => {});
      channel.proxies.clear();
      channel.routes.clear();
      await closed;
    }
    await bridgeClosed;
    if (this.bindDir) {
      await rm(this.bindDir, { recursive: true, force: true }).catch(() => {});
      this.bindDir = undefined;
    }
  }
}
