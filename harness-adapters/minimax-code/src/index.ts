import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  failedPrecondition,
  isVortexError,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessHistoryResult,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessListNativeSessionsOptions,
  type HarnessNativeSessionSummary,
  type HarnessReadHistoryOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, ensureDir, findPathExecutables, isExecutableFile, runProcess } from "@vortex-of-ai/ai-tide-core";
import {
  AcpReplayCollector, AcpStdioSession, adapterMethods, buildAcpMcpServers, captureAcpCommands,
  classifyAcpError, commonCliExtraDirs, connectAcpStdio, extractAcpUsageUpdate, isConfiguredAcpMcpPermission,
  listAcpNativeSessions, readAcpHistory, serveHarnessAdapter, type AcpUsageUpdate,
} from "@vortex-of-ai/ai-tide-core/adapter";

export const MINIMAX_CODE_TARGET_ID = "minimax-code-cli" as const;

const DISPLAY_NAME = "MiniMax Code";
const NATIVE_DIR = join(homedir(), ".minimax-code");
const BINARIES = ["mcode"];
const CLI_VERSION_RANGE = ">=0.1.0";
const ACP_ARGS = ["acp"];
const AUTH_ENV = "MINIMAX_API_KEY";

const CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  history: true,
  mcp: true,
  skills: false,
  modelOverride: true,
  isolatedProfile: false,
  identityLogin: false,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: [],
});

export function parseMiniMaxCodeVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|trae|kimi|zcode|GitHub Copilot CLI)\b/i.test(output)) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedMiniMaxCodeVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 1);
}

type MiniMaxConfigOption = { id: string; currentValue?: string; options?: Array<{ value: string; name: string }> };
type MiniMaxAcpSession = { sessionId?: string; configOptions?: MiniMaxConfigOption[] };

function selectMiniMaxModel(target: string, option?: MiniMaxConfigOption): string {
  const candidates = option?.options ?? [];
  const slashAt = target.indexOf("/");
  const variants = target.startsWith("m:") ? candidates.filter(({ value }) => value === target)
    : slashAt > 0
      ? candidates.filter(({ value }) => value.startsWith(`m:${encodeURIComponent(target.slice(0, slashAt))}:${encodeURIComponent(target.slice(slashAt + 1))}:`))
      : candidates.filter(({ value, name }) => name === target || value.split(":")[2] === encodeURIComponent(target));
  const models = new Set(variants.map(({ value }) => value.split(":").slice(0, 3).join(":")));
  if (models.size !== 1) throw failedPrecondition("Choose an available, unambiguous MiniMax Code model.");
  return variants.find(({ value }) => value === option?.currentValue)?.value
    ?? variants.find(({ value }) => value.endsWith(":u"))?.value ?? variants[0].value;
}

export class MiniMaxCodeAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = MINIMAX_CODE_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  async resolveLocation() {
    return { nativeDir: NATIVE_DIR, environment: { homeDir: homedir(), env: { HOME: homedir() } } };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ environment }: { environment?: { env?: Record<string, string> } }) {
    return { state: environment?.env?.[AUTH_ENV]?.trim() ? "logged-in" as const : "unknown" as const };
  }

  async discover(): Promise<HarnessInstallation[]> {
    const executables = await findPathExecutables(BINARIES, { extraDirs: commonCliExtraDirs() });
    return Promise.all(executables.map((entryPath) => this.probe(entryPath)));
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolve(entryPath);
    const base = { targetId: this.targetId, displayName: this.displayName, kind: this.kind, entryPath: target };
    if (!(await isExecutableFile(target))) return { ...base, version: null, available: false, reason: "ENTRY_NOT_EXECUTABLE" };
    const result = await runProcess(target, ["--version"], { timeoutMs: 4_000 });
    const version = result.code === 0 ? parseMiniMaxCodeVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return { ...base, version: null, available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED" };
    }
    return { ...base, version, available: isSupportedMiniMaxCodeVersion(version),
      ...(!isSupportedMiniMaxCodeVersion(version) ? { reason: "Supported CLI versions: " + this.cliVersionRange } : {}) };
  }

  async listModels({ entryPath, environment, timeoutMs = 5_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const env = buildIsolatedEnv(process.env, { HOME: environment?.homeDir ?? homedir(), ...environment?.env });
    const result = await runProcess(resolve(entryPath), ["provider", "list", "--json"], { cwd: env.HOME, env, timeoutMs });
    if (result.code !== 0 || result.timedOut) throw unavailable("MiniMax Code could not list models.");
    let providers: Array<{ providerId?: unknown; enabled?: unknown;
      models?: Array<{ modelId?: unknown; displayName?: unknown; enabled?: unknown }> }> | undefined;
    try { providers = JSON.parse(result.stdout)?.providers; }
    catch { throw unavailable("MiniMax Code returned an invalid provider catalog."); }
    const models = (Array.isArray(providers) ? providers : []).flatMap(provider => {
      const providerId = provider?.providerId;
      if (typeof providerId !== "string" || !providerId.trim() || provider.enabled === false || !Array.isArray(provider.models)) return [];
      return provider.models.flatMap(row => {
        const modelId = row?.modelId;
        if (typeof modelId !== "string" || !modelId.trim() || row.enabled === false) return [];
        const label = typeof row.displayName === "string" ? row.displayName.trim() : "";
        return [{ id: `${providerId}/${modelId}`, providerId, ...(label && { label }) }];
      });
    });
    return { models, source: "cli" };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    for (const dir of new Set([options.environment?.homeDir, options.environment?.configDir,
      options.environment?.dataDir, options.environment?.tempDir])) {
      if (dir) await ensureDir(dir);
    }
    const args = [...ACP_ARGS];
    const env = buildIsolatedEnv(process.env, { HOME: options.environment?.homeDir ?? homedir(), ...options.environment?.env });
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const connection = await connectAcpStdio(plan, { label: this.displayName, timeoutMs: options.timeoutMs ?? 20_000 });
    const { peer, agentCapabilities } = connection;
    const commands = captureAcpCommands(peer);
    try {
      const configured = new Set((options.mcpServers ?? []).map((server) => server.name).filter(Boolean));
      const mcpServers = await buildAcpMcpServers(options.mcpServers, {
        label: this.displayName, cwd: plan.cwd, env: plan.env, extraDirs: commonCliExtraDirs(), agentCapabilities,
      });
      const params: Record<string, unknown> = { cwd: plan.cwd, mcpServers };
      const caps = agentCapabilities.sessionCapabilities as { additionalDirectories?: object; systemPrompt?: object } | undefined;
      if (caps?.additionalDirectories && options.extraDirs?.length) params.additionalDirectories = options.extraDirs.map(dir => resolve(dir));
      if (caps?.systemPrompt && options.systemPrompt?.trim()) {
        params.systemPrompt = { mode: "append", content: [{ type: "text", text: options.systemPrompt.trim() }] };
      }
      const requestedId = options.action === "resume" ? options.nativeSessionId?.trim() : undefined;
      const replay = new AcpReplayCollector();
      let initialUsage: AcpUsageUpdate | undefined;
      let attached: MiniMaxAcpSession;
      if (requestedId) {
        const offReplay = peer.onNotification("session/update", ({ sessionId, update }) => {
          if (sessionId !== requestedId || !update || typeof update !== "object") return;
          const event = update as Record<string, unknown>;
          if (event.sessionUpdate === "usage_update") {
            const usage = extractAcpUsageUpdate(event);
            if (usage) initialUsage = { ...initialUsage, ...usage };
          } else replay.update(event);
        });
        const primary = agentCapabilities.loadSession === true ? "session/load" : "session/resume";
        const fallback = primary === "session/load" ? "session/resume" : "session/load";
        const resume = { ...params, sessionId: requestedId };
        try {
          attached = await peer.call<MiniMaxAcpSession>(primary, resume).catch(error => {
            if (isVortexError(error) && error.code === "NOT_SUPPORTED") return peer.call<MiniMaxAcpSession>(fallback, resume);
            throw error;
          });
        } finally { offReplay(); }
      } else {
        attached = await peer.call<MiniMaxAcpSession>("session/new", params);
      }
      const nativeSessionId = requestedId ?? attached?.sessionId;
      if (!attached || !nativeSessionId) throw unavailable("MiniMax Code did not return an ACP session ID.");

      const model = options.model?.trim();
      let configOptions = attached.configOptions ?? [];
      const findOption = (configId: string) => configOptions.find(option => option.id === configId);
      const setOption = async (configId: string, value: string) => {
        if (findOption(configId)?.currentValue === value) return false;
        const updated = await peer.call<MiniMaxAcpSession>("session/set_config_option", { sessionId: nativeSessionId, configId, value });
        if (updated?.configOptions) configOptions = updated.configOptions;
        if (findOption(configId)?.currentValue !== value)
          throw failedPrecondition(`MiniMax Code did not apply the requested ${configId} setting.`);
        return true;
      };
      if (model && await setOption("model", selectMiniMaxModel(model, findOption("model")))) initialUsage = undefined;
      const effort = options.reasoningEffort?.trim();
      if (effort && effort !== "default") await setOption("thinkingEffort", effort);
      return new AcpStdioSession({
        label: this.displayName, targetId: this.targetId, connection, nativeSessionId, configOptions,
        initialTranscript: replay.finish(), initialUsage, initialCommands: commands.read(nativeSessionId, attached),
        approvePermissionOnce: params => isConfiguredAcpMcpPermission(params, configured),
      });
    } catch (error) {
      await connection.stop();
      throw classifyAcpError(error, { label: this.displayName, usingGateway: false });
    } finally {
      commands.dispose();
    }
  }

  async readHistory(options: HarnessReadHistoryOptions): Promise<HarnessHistoryResult> {
    const plan = await this.prepareLaunch({ entryPath: options.entryPath, cwd: options.cwd ?? homedir(),
      action: "resume", environment: options.environment });
    return readAcpHistory(plan, { ...options, label: this.displayName });
  }

  async listNativeSessions(options: HarnessListNativeSessionsOptions): Promise<HarnessNativeSessionSummary[]> {
    const plan = await this.prepareLaunch({ entryPath: options.entryPath, cwd: options.cwd ?? homedir(),
      action: "new", environment: options.environment });
    return listAcpNativeSessions(plan, { ...options, label: this.displayName, targetId: this.targetId, filterCwdLocally: true });
  }
}

export function createMiniMaxCodeAdapter(): MiniMaxCodeAdapter {
  return new MiniMaxCodeAdapter();
}

export const miniMaxCodeAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.minimax-code",
    name: "MiniMax Code Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for MiniMax Code CLI via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.models.list"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createMiniMaxCodeAdapter(), context);
  },
};

export default miniMaxCodeAdapterPlugin;
