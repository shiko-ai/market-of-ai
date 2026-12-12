import { discoverAntigravityNativeAssets } from "./native.js";
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  conflict,
  failedPrecondition,
  invalidArgument,
  notSupported,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessInstallation,
  type HarnessLocationOptions,
  type HarnessMcpServer,
  type HarnessListNativeSessionsOptions,
  type HarnessReadHistoryOptions,
  type HarnessOpenDesktopOptions,
  type HarnessOpenDesktopResult,
  type HarnessRecoverOptions,
  type HarnessRecoverResult,
  type HarnessSession,
  type HarnessSessionOptions,
  type HostMcpCatalog,
  type HostMcpSyncResult,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, isPathWithin, quitMacApp, runProcess, SerialQueue } from "@vortex-of-ai/ai-tide-core";
import { adapterMethods, serveHarnessAdapter } from "@vortex-of-ai/ai-tide-core/adapter";
import {
  ANTIGRAVITY_BUNDLE_ID,
  ANTIGRAVITY_TARGET_ID,
  antigravityLocation,
  defaultAntigravityConfigDir,
  defaultAntigravityDataDir,
  discoverAntigravityAppPaths,
  findAntigravityProjectId,
  isolatedAntigravityDataDir,
  probeAntigravityApp,
  shareAntigravityLogin,
} from "./location.js";
import { readTranscriptCwd, readTranscriptHistory, transcriptFile } from "./transcript-file.js";
import { AntigravityBridgeHost } from "./bridge-host.js";
import { isHostMcpName, StdioMcpProxy } from "./mcp-proxy.js";
import { AntigravityDesktopSession } from "./session.js";
import { adapterVersion } from "./adapter-version.js";
import { desktopNotConnected } from "./desktop-errors.js";

export { ANTIGRAVITY_TARGET_ID };

const ANTIGRAVITY_CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  detect: true,
  launch: true,
  resume: true,
  interrupt: false,
  history: true,
  mcp: false,
  skills: true,
  skillInjection: "prompt",
  modelOverride: true,
  quotaBuckets: "model-family",
  isolatedProfile: false,
  identityLogin: false,
  subscriptionOAuth: false,
  steer: true,
  openDesktop: process.platform === "darwin",
  openDesktopPlatforms: ["darwin"],
  openDesktopDirectory: false,
  recoveryActions: Object.freeze(process.platform === "darwin" ? ["reload-mcp", "reopen-desktop"] as const : ["reload-mcp"] as const),
  supportedModelProtocols: [],
});

const singleLine = (value: string) => value.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();

function mountedSkills(skills: HarnessSessionOptions["skills"], action: HarnessSessionOptions["action"]): string | undefined {
  if (!skills?.length) return;
  const lines = ["[Mounted Skills]"];
  if (action === "resume") {
    lines.push("The mounted Skills' absolute paths have been refreshed for this resumed session. Read the corresponding SKILL.md as needed.");
  }
  for (const skill of skills) {
    const name = singleLine(skill.name);
    const path = resolve(skill.entryFile || join(skill.dirPath, "SKILL.md")).replace(/[\r\n\0\u0085\u2028\u2029]+/g, " ").trim();
    const description = action === "new" && skill.description
      ? Array.from(singleLine(skill.description)).slice(0, 160).join("")
      : "";
    lines.push(`- ${name} (${path})${description ? ` — ${description}` : ""}`);
  }
  return lines.join("\n");
}

export interface AntigravityAdapterOptions {
  homeDir?: string;
  runtimeDir?: string;
  configDir?: string;
  pollIntervalMs?: number;
  steerConfirmationMs?: number;
  quitDesktopApp?: () => Promise<boolean>;
  reconnectTimeoutMs?: number;
}

export class AntigravityDesktopAdapter implements HarnessAdapter {
  readonly cliVersionRange = ">=1.0.0";
  readonly targetId = ANTIGRAVITY_TARGET_ID;
  readonly displayName = "Antigravity Desktop";
  readonly kind = "desktop" as const;
  readonly capabilities = ANTIGRAVITY_CAPABILITIES;
  readonly loginSharing = "link" as const;
  resolveLocation = (options: HarnessLocationOptions) => antigravityLocation(options, this.homeDir);
  discoverNativeAssets = () => discoverAntigravityNativeAssets(this.configDir, this.homeDir);
  shareLogin = shareAntigravityLogin;

  readonly bridge: AntigravityBridgeHost;
  private readonly homeDir?: string;
  private readonly configDir: string;
  private readonly pollIntervalMs: number;
  private readonly steerConfirmationMs?: number;
  private readonly quitDesktopApp: () => Promise<boolean>;
  private readonly reconnectTimeoutMs: number;
  private readonly setup = new SerialQueue();

  constructor(options: AntigravityAdapterOptions = {}) {
    this.homeDir = options.homeDir;
    const runtimeDir =
      options.runtimeDir ??
      join(this.homeDir ?? (process.env.SHIKO_HOME?.trim() || join(homedir(), ".shiko")), "runtime");
    this.bridge = new AntigravityBridgeHost(runtimeDir);
    this.configDir = options.configDir ?? defaultAntigravityConfigDir(this.homeDir);
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.steerConfirmationMs = options.steerConfirmationMs;
    this.quitDesktopApp = options.quitDesktopApp ?? (() => quitMacApp(ANTIGRAVITY_BUNDLE_ID));
    this.reconnectTimeoutMs = options.reconnectTimeoutMs ?? 5_000;
  }

  async discover(): Promise<HarnessInstallation[]> {
    const apps = await discoverAntigravityAppPaths();
    return Promise.all(apps.map((appPath) => this.probe(appPath)));
  }

  probe(entryPath: string): Promise<HarnessInstallation> {
    return probeAntigravityApp(entryPath, this.homeDir);
  }

  prepare() {
    return this.setup.run(async () => {
      await this.bridge.start();
      return this.bridge.ensureDesktopSetup(this.configDir);
    });
  }

  async syncHostMcp(catalog: HostMcpCatalog) {
    await this.prepare();
    return this.bridge.syncHostMcp(catalog);
  }

  onHostMcpChange(listener: (result: HostMcpSyncResult) => void): () => void {
    return this.bridge.onHostMcpChange(listener);
  }

  async openDesktop(options: HarnessOpenDesktopOptions): Promise<HarnessOpenDesktopResult> {
    if (!this.capabilities.openDesktop) throw notSupported("Opening Antigravity Desktop requires macOS.");
    const env = buildIsolatedEnv(process.env, { HOME: options.environment?.env?.HOME ?? homedir() });
    const result = await runProcess("/usr/bin/open", ["-a", options.installation.entryPath], { env });
    if (result.code !== 0 || result.error || result.timedOut) throw failedPrecondition("Could not open Antigravity Desktop.");
    return { opened: true };
  }

  async recover({ action, installation, cwd, environment }: HarnessRecoverOptions): Promise<HarnessRecoverResult> {
    if (!this.capabilities.recoveryActions?.includes(action)) throw notSupported("Host recovery unavailable.");
    const reopening = action === "reopen-desktop";
    if (reopening && !await this.quitDesktopApp())
      throw failedPrecondition("Antigravity Desktop did not quit.", { code: "DESKTOP_QUIT_TIMEOUT" });
    const { conflictedChannels } = await this.prepare();
    if (reopening) {
      await this.openDesktop({ installation, cwd, environment });
      const deadline = Date.now() + this.reconnectTimeoutMs;
      while (!this.bridge.aligned && Date.now() < deadline) await delay(Math.min(200, deadline - Date.now()));
    }
    if (!reopening || this.bridge.connected) await this.bridge.refreshMcpTools();
    if (reopening ? !this.bridge.aligned : !this.bridge.connected) {
      return { recovered: false, action, reason: reopening ? "BRIDGE_RECONNECT_PENDING" : "BRIDGE_DISCONNECTED",
        ...(!reopening && this.capabilities.openDesktop ? { suggestedAction: "reopen-desktop" } : {}) };
    }
    if (!reopening && conflictedChannels.size)
      return { recovered: false, action, reason: "HOST_MCP_NAME_CONFLICT" };
    return { recovered: true, action };
  }

  async loginStatus(): Promise<{ state: "logged-in" | "logged-out" | "unknown" }> {
    await this.bridge.start();
    if (!this.bridge.connected) return { state: "unknown" };
    try {
      const ping = await this.bridge.callBridge<{ ok?: boolean; hasServer?: boolean }>("bridge.ping");
      return { state: ping.ok && ping.hasServer ? "logged-in" : "unknown" };
    } catch {
      return { state: "unknown" };
    }
  }

  async readHistory(options: HarnessReadHistoryOptions) {
    const dataDir = options.environment?.env?.ANTIGRAVITY_APP_DATA_DIR || defaultAntigravityDataDir(this.homeDir);
    return readTranscriptHistory(transcriptFile(options.nativeSessionId, dataDir), options);
  }

  async listNativeSessions(options: HarnessListNativeSessionsOptions) {
    const explicitDataDir = options.environment?.env?.ANTIGRAVITY_APP_DATA_DIR || undefined;
    const resolvedDataDir = explicitDataDir || defaultAntigravityDataDir(this.homeDir);
    const dirs = await readdir(join(resolvedDataDir, "brain"), { withFileTypes: true })
      .catch((error: NodeJS.ErrnoException) => {
        if (!explicitDataDir && error.code === "ENOENT") return [];
        throw error;
      });
    const candidates = await Promise.all(dirs.filter((entry) => entry.isDirectory()).map(async ({ name }) => {
      let file: string;
      try { file = transcriptFile(name, resolvedDataDir); } catch { return undefined; }
      const info = await lstat(file).catch(() => undefined);
      if (!info?.isFile()) return undefined;
      return { file, nativeSessionId: name, updatedAt: info.mtime.toISOString() };
    }));
    const items = [];
    for (const { file, nativeSessionId, updatedAt } of candidates.filter((item) => item !== undefined)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
      if (items.length >= (options.limit ?? 50)) break;
      const cwd = await readTranscriptCwd(file).catch(() => undefined);
      if (options.cwd && (!cwd || !isPathWithin(options.cwd, cwd))) continue;
      items.push({ targetId: this.targetId, nativeSessionId, updatedAt, cwd, sourceDir: dirname(file) });
    }
    return items;
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const nonHost = options.mcpServers?.filter(s => !isHostMcpName(s.name)) ?? [];
    if (nonHost.length) throw notSupported("Antigravity Desktop only supports Shiko host MCP servers.",
      { code: "ADAPTER_MCP_UNSUPPORTED", targetId: this.targetId, tools: nonHost.map(s => s.name) });
    const { conflictedChannels } = await this.prepare();

    if (!this.bridge.connected) {
      for (let i = 0; i < 25 && !this.bridge.connected; i++) await delay(200);
    }
    if (!this.bridge.connected) throw unavailable(desktopNotConnected);

    let conversationId: string | null = null;
    let createSpec: { projectId?: string; model?: string; title?: string } | undefined =
      options.model ? { model: options.model } : undefined;
    if (options.action === "resume") {
      if (!options.nativeSessionId?.trim()) {
        throw invalidArgument("Resuming an Antigravity Desktop session requires nativeSessionId.");
      }
      conversationId = options.nativeSessionId.trim();
      await this.bridge.callBridge("conversation.get", { conversationId });
    } else {
      const projectId = await findAntigravityProjectId(options.cwd, this.configDir);
      const title = options.title?.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
      createSpec = {
        ...createSpec,
        ...(projectId ? { projectId } : {}),
        ...(title ? { title } : {}),
      };
    }

    const hostMcp = options.mcpServers?.find(
      (s): s is Extract<HarnessMcpServer, { transport: "stdio" }> =>
        s.transport === "stdio" && isHostMcpName(s.name),
    );
    if (hostMcp && isHostMcpName(hostMcp.name) && conflictedChannels.has(hostMcp.name)) {
      throw conflict(
        `Antigravity Desktop mcp_config.json already defines a user-managed "${hostMcp.name}" MCP entry; preserved your configuration without overwriting it.`,
        { code: "HOST_MCP_NAME_CONFLICT", serverName: hostMcp.name },
      );
    }
    let mcpProxy: StdioMcpProxy | undefined;
    if (hostMcp && isHostMcpName(hostMcp.name)) {
      mcpProxy = await StdioMcpProxy.spawn(hostMcp, hostMcp.name);
      await this.bridge.trackMcpProxy(mcpProxy);
      if (conversationId) this.bridge.registerMcp(conversationId, mcpProxy);
    }

    const skillsBlock = mountedSkills(options.skills, options.action);
    const pendingSystemPrompt = options.action === "new"
      ? [options.systemPrompt?.trim(), skillsBlock].filter(Boolean).join("\n\n") || undefined
      : skillsBlock;
    return new AntigravityDesktopSession(
      this.bridge,
      conversationId,
      createSpec,
      mcpProxy,
      this.pollIntervalMs,
      pendingSystemPrompt,
      options.environment?.env?.ANTIGRAVITY_APP_DATA_DIR?.trim() || isolatedAntigravityDataDir(this.homeDir),
      undefined,
      this.steerConfirmationMs,
    );
  }

  async dispose(): Promise<void> {
    await this.setup.run(() => this.bridge.close());
  }
}

export function createAntigravityAdapter(options?: AntigravityAdapterOptions): AntigravityDesktopAdapter {
  return new AntigravityDesktopAdapter(options);
}

export const antigravityAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.antigravity",
    name: "Antigravity Desktop Adapter",
    version: adapterVersion,
    description: "Harness adapter plugin for Antigravity Desktop via official Sidecar, ConversationService, agentapi, and MCP bridge.",
    kind: "harness-adapter",
    capabilities: [
      {
        name: HARNESS_ADAPTER_CAPABILITY,
        version: 1,
        methods: [...adapterMethods, "adapter.session.fileSize"],
      },
    ],
  },
  activate(context) {
    const adapter = createAntigravityAdapter({
      homeDir: context.homeDir,
      runtimeDir: context.homeDir ? join(context.homeDir, "runtime") : undefined,
    });
    void adapter.prepare().catch((error) => context.logger.error("Could not prepare Antigravity Desktop.", { message: String(error) }));
    const instance = serveHarnessAdapter(adapter, context);
    const originalDispose = instance.dispose;
    return {
      ...instance,
      async dispose() {
        try {
          await originalDispose?.();
        } finally {
          await adapter.dispose();
        }
      },
    };
  },
};

export default antigravityAdapterPlugin;
