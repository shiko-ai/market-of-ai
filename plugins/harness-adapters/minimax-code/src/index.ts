import { lstat, open, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { createRequire } from "node:module";
import { findMiniMaxSessionFile, readUsage } from "./usage.js";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  notSupported,
  failedPrecondition,
  isVortexError,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessHistoryResult,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessLocationOptions,
  type GatewayProtocol,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessListNativeSessionsOptions,
  type HarnessLoginStatus,
  type HarnessEnvironmentSpec,
  type HarnessNativeSessionSummary,
  type HarnessReadHistoryOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTuiPrepareOptions,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, ensureDir, findPathExecutables, isExecutableFile, runProcess, writeJsonAtomic } from "@vortex-of-ai/ai-tide-core";
import {
  discoverStandardNativeAssets, gatewayBaseUrl, mountHarnessSkills, reserveGatewayProfile,
  AcpReplayCollector, AcpStdioSession, adapterMethods, buildAcpMcpServers, captureAcpCommands,
  classifyAcpError, commonCliExtraDirs, connectAcpStdio, extractAcpUsageUpdate, isConfiguredAcpMcpPermission,
  listAcpNativeSessions, readAcpHistory, serveHarnessAdapter, type AcpUsageUpdate,
  composeTuiCleanups, prepareStandardCliTuiLaunch,
} from "@vortex-of-ai/ai-tide-core/adapter";
import { inspectMiniMaxAuthDir, MiniMaxAuthController } from "./auth.js";

export const MINIMAX_CODE_TARGET_ID = "minimax-code-cli" as const;

const DISPLAY_NAME = "MiniMax Code";
const NATIVE_DIR = join(homedir(), ".minimax");
const SHIKO_PROFILE = "shiko-profile";
const PROFILE_ENV = "MINIMAX_DATA_DIR";
const BINARIES = ["mcode"];
const CLI_VERSION_RANGE = ">=0.1.0";
const ACP_ARGS = ["acp"];
const AUTH_ENV = "MINIMAX_API_KEY";

const CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  openTui: true,
  tuiResume: true,
  releaseTier: "ga",
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  history: true,
  mcp: true,
  skills: true,
  skillInjection: "native-directory",
  modelOverride: true,
  isolatedProfile: true,
  identityLogin: true,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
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
  const modernBase = (value: string) => value.split("#")[0];
  const legacyBase = (value: string) => value.split(":").slice(0, 3).join(":");
  const variants = target.startsWith("m:")
    ? candidates.filter(({ value }) => value === target)
    : slashAt > 0
      ? candidates.filter(({ value }) =>
          value === target ||
          value.startsWith(`${target}#`) ||
          value.startsWith(`m:${encodeURIComponent(target.slice(0, slashAt))}:${encodeURIComponent(target.slice(slashAt + 1))}:`),
        )
      : candidates.filter(({ value, name }) =>
          name === target ||
          value === target ||
          modernBase(value).endsWith(`/${target}`) ||
          value.split(":")[2] === encodeURIComponent(target),
        );
  const models = new Set(variants.map(({ value }) => (value.startsWith("m:") ? legacyBase(value) : modernBase(value))));
  if (models.size !== 1) throw failedPrecondition("Choose an available, unambiguous MiniMax Code model.");
  return variants.find(({ value }) => value === option?.currentValue)?.value
    ?? variants.find(({ value }) => value === target)?.value
    ?? variants.find(({ value }) => value.endsWith(":u"))?.value
    ?? variants[0].value;
}

const GATEWAY_PROVIDER = "shiko";
const gatewayApi: Record<GatewayProtocol, string> = {
  "openai-chat": "openai-completions", "openai-responses": "openai-responses", "anthropic-messages": "anthropic-messages",
};

async function secureConfig(config: string) {
  const info = await lstat(config).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid()))
    throw failedPrecondition("MiniMax gateway config must be an owned local file.");
  const file = await open(config, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat();
    if (opened.dev !== info.dev || opened.ino !== info.ino) throw failedPrecondition("MiniMax gateway config changed.");
    await file.chmod(0o600);
  } finally {
    await file.close();
  }
}

async function configureGateway(dir: string, endpoint: NonNullable<HarnessSessionOptions["modelEndpoint"]>, model: string) {
  const config = join(dir, "config.yaml");
  await secureConfig(config);
  const protocol = endpoint.protocol ?? "openai-chat";
  const normalized = gatewayBaseUrl(endpoint.baseUrl, protocol !== "anthropic-messages");
  // mcode strips a terminal /v1 before appending /v1/messages. Keep the group ID
  // out of that suffix check; the HTTP URL parser then removes the dot segment.
  const baseURL = protocol === "anthropic-messages" && new URL(normalized).pathname === "/g/v1"
    ? normalized.replace(/(?=[?#]|$)/, "/.") : normalized;
  const target = `custom_provider:${GATEWAY_PROVIDER}/${model}`;
  // JSON is valid YAML. Seed the native provider before mcode starts so the credential is never in argv.
  await writeJsonAtomic(config, {
    defaultModel: target,
    dataContribution: { enabled: false },
    custom_provider: {
      [GATEWAY_PROVIDER]: {
        name: "Shiko Gateway", kind: "custom", enabled: true, api: gatewayApi[protocol],
        options: { baseURL, authMode: "api-key", apiKey: endpoint.apiKey },
        models: { [model]: { name: model, reasoning: true } },
      },
    },
  }, { mode: 0o600 });
}

function nativeProfileDir() {
  return resolve(process.env[PROFILE_ENV]?.trim() || NATIVE_DIR);
}

function profileEnv(environment?: HarnessSessionOptions["environment"], gateway?: boolean) {
  const home = environment?.env?.HOME ?? environment?.homeDir ?? homedir();
  const nativeDir = nativeProfileDir();
  let profileDir = resolve(environment?.env?.[PROFILE_ENV] || environment?.configDir || environment?.dataDir ||
    (home === homedir() ? nativeDir : join(home, ".minimax")));
  if (gateway && basename(profileDir) !== SHIKO_PROFILE) profileDir = join(profileDir, SHIKO_PROFILE);
  return buildIsolatedEnv(process.env, {
    ...environment?.env, HOME: home, [PROFILE_ENV]: profileDir, MAVIS_DATA_DIR: profileDir,
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

async function prepareSessionResources(options: HarnessSessionOptions, env: Record<string, string>) {
  const endpoint = options.modelEndpoint;
  const profile = env[PROFILE_ENV];
  const release = endpoint ? await reserveGatewayProfile(profile) : undefined;
  const cleanups: (() => Promise<void>)[] = [];
  const cleanup = composeTuiCleanups([async () => {
    try { await composeTuiCleanups(cleanups)?.(); } finally { release?.(); }
  }])!;
  try {
    if (endpoint) {
      const model = options.model?.trim() || endpoint.defaultModelId?.trim() || endpoint.models?.[0]?.id?.trim();
      if (!model) throw failedPrecondition("Select a MiniMax gateway model.");
      await configureGateway(profile, endpoint, model);
      cleanups.push(() => rm(join(profile, "config.yaml"), { force: true }));
    }
    if (options.skills?.length) cleanups.push(await mountHarnessSkills(join(profile, "skills"), options.skills));
    return release || cleanups.length ? cleanup : undefined;
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}

export class MiniMaxCodeAdapter implements HarnessAdapter {
  private readonly auth = new MiniMaxAuthController(MINIMAX_CODE_TARGET_ID, nativeProfileDir, (environment) => profileEnv(environment));
  authStart = (options: Parameters<MiniMaxAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<MiniMaxAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<MiniMaxAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<MiniMaxAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  readUsage(options?: Parameters<typeof readUsage>[2]) {
    return readUsage(this.targetId, nativeProfileDir(), options);
  }
  discoverNativeAssets() {
    const nativeDir = nativeProfileDir();
    return discoverStandardNativeAssets({
      skillDirs: [join(nativeDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(nativeDir, "mcp.json")],
      pluginDirs: [join(nativeDir, "plugins")],
    });
  }
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = MINIMAX_CODE_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  async resolveLocation({ harnessDir, identityProfileDir, isolatedConfig }: HarnessLocationOptions) {
    const nativeDir = nativeProfileDir();
    const base = identityProfileDir ?? harnessDir ?? nativeDir;
    const configDir = isolatedConfig ? join(base, SHIKO_PROFILE) : base;
    const isolated = Boolean(identityProfileDir || harnessDir);
    const tempDir = isolated ? join(base, "tmp") : undefined;
    return {
      nativeDir,
      environment: {
        homeDir: homedir(),
        configDir,
        ...(isolated ? { dataDir: configDir, tempDir } : {}),
        env: { HOME: homedir(), [PROFILE_ENV]: configDir, MAVIS_DATA_DIR: configDir, ...(tempDir ? { TMPDIR: tempDir } : {}) },
      },
    };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (environment?.env?.[AUTH_ENV]?.trim()) return { state: "logged-in" };
    const explicitDir = environment?.env?.[PROFILE_ENV] ?? environment?.configDir ?? environment?.dataDir;
    if (!explicitDir) return { state: "unknown" };
    const inspected = await inspectMiniMaxAuthDir(resolve(explicitDir));
    if (inspected.loggedIn) {
      return { state: "logged-in", ...(inspected.accountLabel ? { accountLabel: inspected.accountLabel } : {}) };
    }
    return { state: "logged-out" };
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
    if (!isSupportedMiniMaxCodeVersion(version)) {
      return { ...base, configDir: nativeProfileDir(), version, available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange };
    }
    const acp = await runProcess(target, ["acp", "--help"], { timeoutMs: 4_000 });
    const acpText = `${acp.stdout}\n${acp.stderr}`;
    if (acp.timedOut) return { ...base, configDir: nativeProfileDir(), version, available: false, reason: "ACP_PROBE_TIMEOUT" };
    if (acp.code !== 0 || !/\b(?:acp|Agent Client Protocol)\b/i.test(acpText)) {
      return { ...base, configDir: nativeProfileDir(), version, available: false, reason: "ACP_UNSUPPORTED" };
    }
    return { ...base, configDir: nativeProfileDir(), version, available: true };
  }

  async listModels({ entryPath, environment, timeoutMs = 5_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const env = profileEnv(environment);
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
    const env = profileEnv(options.environment, Boolean(options.modelEndpoint));
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    if (options.mcpServers?.length) throw notSupported("This CLI cannot load the supplied MCP configuration in an isolated terminal session.",
      { code: "TUI_MCP_UNSUPPORTED" });
    const env = profileEnv(options.environment, Boolean(options.modelEndpoint));
    const args = !options.modelEndpoint && options.model?.trim() ? ["--model", options.model.trim()] : [];
    if (options.nativeSessionId) args.push("--session", options.nativeSessionId);
    const prepared = await prepareStandardCliTuiLaunch({ prepareOptions, env, args });
    return { ...prepared, cleanup: await prepareSessionResources(options, prepared.env) };
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const cleanup = await prepareSessionResources(options, plan.env);
    const connection = await connectAcpStdio(plan, { label: this.displayName, timeoutMs: options.timeoutMs ?? 20_000, onStop: cleanup })
      .catch(async error => { await cleanup?.().catch(() => undefined); throw error; });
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

      if (options.modelEndpoint) await secureConfig(join(plan.env[PROFILE_ENV], "config.yaml"));
      const model = options.modelEndpoint ? undefined : options.model?.trim();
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
      if (effort && effort !== "default" && findOption("thinkingEffort")) await setOption("thinkingEffort", effort);
      return new AcpStdioSession({
        label: this.displayName, targetId: this.targetId, connection, nativeSessionId, configOptions,
        locateFile: id => findMiniMaxSessionFile(plan.env[PROFILE_ENV], id),
        usingGateway: Boolean(options.modelEndpoint),
        initialTranscript: replay.finish(), initialUsage, initialCommands: commands.read(nativeSessionId, attached),
        approvePermissionOnce: params => isConfiguredAcpMcpPermission(params, configured),
      });
    } catch (error) {
      await connection.stop();
      throw classifyAcpError(error, { label: this.displayName, usingGateway: Boolean(options.modelEndpoint) });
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
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.usage.read", "adapter.session.fileSize"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createMiniMaxCodeAdapter(), context);
  },
};

export default miniMaxCodeAdapterPlugin;
