import { lstat } from "node:fs/promises";
import { createRequire } from "node:module";
import { readUsage } from "./usage.js";
import { nativeTraeCliHome } from "./shared.js";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  isVortexError,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  notSupported,
  type GatewayProtocol,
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
  type HarnessTuiPrepareOptions,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, findPathExecutables, isExecutableFile, runProcess } from "@vortex-of-ai/ai-tide-core";
import {
  discoverStandardNativeAssets, gatewayBaseUrl, mountHarnessSkills, adapterMethods, connectAcpStdio, isConfiguredAcpMcpPermission, linkLoginFile, listAcpNativeSessions,
  mergeNativeSessionLists, openAcpSession, readAcpHistory, serveHarnessAdapter,
  prepareStandardCliTuiLaunch,
} from "@vortex-of-ai/ai-tide-core/adapter";
import { TraeAuthController } from "./auth.js";
import { findTraeRolloutFile, isDirectory, locateTraeArchive, traeArchiveHomes, validTraeRollout, withTraeArchiveCopy } from "./archive.js";
import { shareTraeLogin, traeLocation, traeLoginStatus } from "./location.js";
import { nativeTraeHome, TRAE_MODEL_KEY_ENV, TRAE_TARGET_ID, traeEnv, traeExtraDirs } from "./shared.js";

export { TRAE_TARGET_ID };

const CLI_VERSION_RANGE = ">=0.218.0";

const TRAE_WIRE_APIS: Record<GatewayProtocol, string> = {
  "openai-chat": "chat_completions",
  "openai-responses": "responses",
  "anthropic-messages": "anthropic_messages",
};

const TRAE_CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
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
  steer: true,
  supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
});

export function parseTraeVersion(output: string): string | null {
  if (!/\btrae(?:cli|-cli)?\b/i.test(output)) {
    return null;
  }
  if (/\b(?:codex(?:-cli)?|claude|opencode|qwen|codebuddy|kimi|zcode|git\s+version|node\.js|GitHub Copilot CLI)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedTraeVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((n) => Number.parseInt(n, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 218);
}

export function isSupportedTraeHelp(helpOutput: string): boolean {
  return /\btrae(?:cli)?\b/i.test(helpOutput) && /\bacp\b/i.test(helpOutput);
}

function resolveTargetModel(options: HarnessSessionOptions): { provider?: string; model: string } | undefined {
  const raw =
    options.model?.trim() ||
    options.modelEndpoint?.defaultModelId?.trim() ||
    options.modelEndpoint?.models?.[0]?.id?.trim();
  if (!raw) return undefined;
  return {
    provider: options.modelEndpoint?.providerId?.trim() || undefined,
    model: raw,
  };
}

function buildGatewayConfigArgs(params: {
  model: string;
  baseUrl: string;
  wireApi: string;
  envKey: string;
}): string[] {
  return [
    "-c", "features.shell_snapshot=false",
    "-c", `model=${JSON.stringify(params.model)}`,
    "-c", 'model_provider="shiko_gateway"',
    "-c", 'model_providers.shiko_gateway.name="Shiko Gateway"',
    "-c", `model_providers.shiko_gateway.base_url=${JSON.stringify(params.baseUrl)}`,
    "-c", `model_providers.shiko_gateway.env_key=${JSON.stringify(params.envKey)}`,
    "-c", `model_providers.shiko_gateway.wire_api=${JSON.stringify(params.wireApi)}`,
  ];
}

export class TraeAdapter implements HarnessAdapter {
  readUsage(options?: Parameters<typeof readUsage>[2]) {
    return readUsage(this.targetId, nativeTraeCliHome(), options);
  }
  discoverNativeAssets() {
    const home = nativeTraeHome();
    const cliHome = nativeTraeCliHome();
    return discoverStandardNativeAssets({
      skillDirs: [join(home, "skills"), join(cliHome, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(home, "mcp.json"), join(cliHome, "mcp.json")],
    });
  }
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = TRAE_TARGET_ID;
  readonly displayName = "Trae CN";
  readonly kind = "cli" as const;
  readonly capabilities = { ...TRAE_CAPABILITIES, workspaceSandboxLaunch: true };
  readonly loginSharing = "link" as const;

  private readonly auth = new TraeAuthController();
  resolveLocation = traeLocation;
  shareLogin = shareTraeLogin;
  loginStatus = traeLoginStatus;
  authStart = (options: Parameters<TraeAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<TraeAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<TraeAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<TraeAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  async discover(): Promise<HarnessInstallation[]> {
    const executables = await findPathExecutables(["traecli", "trae-cn-cli"], {
      extraDirs: traeExtraDirs(),
    });
    return Promise.all(executables.map((entryPath) => this.probe(entryPath)));
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolve(entryPath);
    const base = { targetId: this.targetId, displayName: this.displayName, kind: this.kind, entryPath: target };
    if (!(await isExecutableFile(target))) {
      return { ...base, version: null, available: false, reason: "ENTRY_NOT_EXECUTABLE" };
    }
    const result = await runProcess(target, ["--version"], { timeoutMs: 4_000 });
    const version = result.code === 0 ? parseTraeVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    if (!isSupportedTraeVersion(version)) {
      return {
        ...base,
        version,
        available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange,
      };
    }
    const help = await runProcess(target, ["acp", "serve", "--help"], { timeoutMs: 5_000 });
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (help.code !== 0 || !isSupportedTraeHelp(helpText)) {
      return {
        ...base,
        version,
        available: false,
        reason: help.timedOut
          ? "HELP_PROBE_TIMEOUT"
          : "Executable is not a supported Trae CN with `acp serve` support.",
      };
    }
    return {
      ...base,
      version,
      available: true,
      configDir: nativeTraeHome(),
    };
  }

  async listModels({ entryPath, environment, timeoutMs = 5_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const env = traeEnv(environment);
    const result = await runProcess(resolve(entryPath), ["models", "--json"], { cwd: env.HOME, env, timeoutMs });
    if (result.code !== 0 || result.timedOut || result.stdoutTruncated) return { models: [], source: "cli" };
    let data: unknown;
    try { data = JSON.parse(result.stdout); } catch { return { models: [], source: "cli" }; }
    const models = new Map<string, { id: string; label?: string }>();
    if (Array.isArray(data)) for (const row of data) {
      const id = typeof row === "string" ? row : typeof row?.id === "string" ? row.id : undefined;
      if (!id?.trim()) continue;
      const label = typeof row?.name === "string" && row.name.trim() ? row.name : undefined;
      models.set(id, { id, ...(label && { label }) });
    }
    return { models: [...models.values()], source: "cli" };
  }

  private async prepareLaunchInternal(options: HarnessSessionOptions, interactive = false): Promise<{ plan: HarnessLaunchPlan; knownRollout?: string }> {
    const environment = options.environment;
    for (const dir of new Set([
      environment?.homeDir,
      environment?.configDir,
      environment?.dataDir,
      environment?.stateDir,
      environment?.cacheDir,
      environment?.tempDir,
    ])) {
      if (dir) await ensureDir(dir);
    }

    const env = traeEnv(environment);
    let knownRollout: string | undefined;
    if (options.action === "resume" && options.nativeSessionId) {
      const homes = await traeArchiveHomes(env);
      const located = homes.length > 1
        ? await locateTraeArchive(resolve(options.entryPath), env, homes, options.nativeSessionId) : undefined;
      const selectedHome = located?.home ?? homes[0];
      env.TRAECLI_HOME = selectedHome;
      // When resuming a legacy `<profile>/sessions` archive under native login, ensure `<profile>/auth.json` exists.
      if (selectedHome && env.TRAE_HOME && resolve(selectedHome) === resolve(env.TRAE_HOME)) {
        const cliAuth = join(selectedHome, "cli", "auth.json");
        const legacyAuth = join(selectedHome, "auth.json");
        await linkLoginFile(cliAuth, legacyAuth).catch(() => undefined);
      }
      if (located) {
        knownRollout = (await validTraeRollout(located.home, located.rollout)) ?? undefined;
      }
    }
    const targetModel = resolveTargetModel(options);
    const endpoint = options.modelEndpoint;
    const args = interactive ? [] : ["acp", "serve"];

    if (endpoint) {
      const protocol: GatewayProtocol = endpoint.protocol ?? "openai-chat";
      const wireApi = TRAE_WIRE_APIS[protocol] ?? "chat_completions";
      const modelId = targetModel?.model ?? "default";
      env[TRAE_MODEL_KEY_ENV] = endpoint.apiKey;
      args.push(
        ...buildGatewayConfigArgs({
          model: modelId,
          baseUrl: gatewayBaseUrl(endpoint.baseUrl, true),
          wireApi,
          envKey: TRAE_MODEL_KEY_ENV,
        }),
      );
    } else if (targetModel?.model) {
      args.push("-c", `model=${JSON.stringify(targetModel.model)}`);
    }

    const command = resolve(options.entryPath);
    const { SHIKO_SANDBOX_EXEC: launcher, SHIKO_SANDBOX_WRITE_BOUNDARY: _writeBoundary, SHIKO_SANDBOX_TMP_ROOT: _tempRoot, ...childEnv } = env;
    return {
      plan: { command: interactive ? command : launcher ?? command, args: !interactive && launcher ? [command, ...args] : args, cwd: resolve(options.cwd), env: childEnv },
      knownRollout,
    };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    return (await this.prepareLaunchInternal(options)).plan;
  }

  private async prepareOfflineHistoryPlan(options: {
    entryPath: string;
    cwd?: string;
    environment?: HarnessSessionOptions["environment"];
  }): Promise<HarnessLaunchPlan> {
    const env = traeEnv(options.environment);
    const args = ["acp", "serve"];
    const status = options.environment
      ? await this.loginStatus({ environment: options.environment }).catch(() => ({ state: "logged-out" as const }))
      : { state: "logged-out" as const };
    if (status.state !== "logged-in") {
      // Gateway-backed sessions have no vendor login on disk; pass a loopback custom provider so session/load replays local history.
      env[TRAE_MODEL_KEY_ENV] = "shiko-offline-history";
      args.push(
        ...buildGatewayConfigArgs({
          model: "offline-history",
          baseUrl: "http://127.0.0.1:1/v1",
          wireApi: "chat_completions",
          envKey: TRAE_MODEL_KEY_ENV,
        }),
      );
    }
    return {
      command: resolve(options.entryPath),
      args,
      cwd: resolve(options.cwd ?? homedir()),
      env,
    };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    if (options.mcpServers?.length) throw notSupported("This CLI cannot load the supplied MCP configuration in an isolated terminal session.",
      { code: "TUI_MCP_UNSUPPORTED" });
    const { plan: { env, args } } = await this.prepareLaunchInternal(options, true);
    if (options.nativeSessionId) args.push("--resume=" + options.nativeSessionId);
    const permission = options.permissionMode ?? "inherit";
    const sandbox = { inherit: undefined, "read-only": "read-only", edits: "workspace-write", "full-access": "danger-full-access" }[permission];
    if (sandbox) args.push("--sandbox", sandbox);
    for (const dir of options.extraDirs ?? []) args.push("--add-dir", resolve(options.cwd, dir));
    return prepareStandardCliTuiLaunch({ prepareOptions, env, args, skillMountDir: join(env.TRAE_HOME ?? nativeTraeHome(), "skills") });
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const prepared = await this.prepareLaunchInternal(options);
    const plan = prepared.plan;
    let knownRollout = prepared.knownRollout;
    const configuredMcpServers = new Set((options.mcpServers ?? []).map((s) => s.name).filter(Boolean));
    const cleanup = await mountHarnessSkills(join(plan.env.TRAE_HOME ?? nativeTraeHome(), "skills"), options.skills);
    const connection = await connectAcpStdio(plan, {
      onStop: cleanup,
      label: this.displayName,
      timeoutMs: options.timeoutMs ?? 15_000,
    }).catch(async error => { await cleanup(); throw error; });
    return openAcpSession(connection, {
      label: this.displayName,
      targetId: this.targetId,
      cwd: plan.cwd,
      resume: options.action === "resume",
      nativeSessionId: options.nativeSessionId,
      rawMcpServers: options.mcpServers,
      mcpEnv: plan.env,
      mcpExtraDirs: traeExtraDirs(),
      systemPrompt: options.systemPrompt,
      extraDirs: options.extraDirs,
      model: resolveTargetModel(options),
      reasoningEffort: options.reasoningEffort,
      usingGateway: Boolean(options.modelEndpoint),
      approvePermissionOnce: (params) => isConfiguredAcpMcpPermission(params, configuredMcpServers),
      locateFile: async nativeId => {
        if (knownRollout && nativeId === options.nativeSessionId) {
          if ((await lstat(knownRollout).catch(() => undefined))?.isFile()) return knownRollout;
          knownRollout = undefined;
        }
        return findTraeRolloutFile(plan.env, nativeId);
      },
    });
  }

  async readHistory(options: HarnessReadHistoryOptions): Promise<HarnessHistoryResult> {
    const plan = await this.prepareOfflineHistoryPlan(options);
    const archive = await locateTraeArchive(plan.command, plan.env, await traeArchiveHomes(plan.env), options.nativeSessionId);
    const readOptions = { ...options, label: this.displayName, retryInSpawnCwd: false };
    if (await isDirectory(archive.cwd)) {
      try {
        return await readAcpHistory({ ...plan, cwd: archive.cwd, env: { ...plan.env, TRAECLI_HOME: archive.home } }, readOptions);
      } catch (error) {
        if (!isVortexError(error) || error.code !== "INVALID_ARGUMENT" || await isDirectory(archive.cwd)) throw error;
      }
    }
    return withTraeArchiveCopy(archive, async (environment, cwd) => {
      const copyPlan = await this.prepareOfflineHistoryPlan({ entryPath: options.entryPath, environment, cwd });
      return readAcpHistory(copyPlan, readOptions);
    });
  }

  async listNativeSessions(options: HarnessListNativeSessionsOptions): Promise<HarnessNativeSessionSummary[]> {
    const plan = await this.prepareOfflineHistoryPlan(options);
    const homes = await traeArchiveHomes(plan.env);
    const lists = await Promise.all(homes.map(home => listAcpNativeSessions(
      { ...plan, env: { ...plan.env, TRAECLI_HOME: home } },
      { ...options, limit: homes.length === 1 ? options.limit : undefined,
        label: this.displayName, targetId: this.targetId, filterCwdLocally: true },
    )));
    return mergeNativeSessionLists(lists, options.limit);
  }
}

export function createTraeAdapter(): TraeAdapter {
  return new TraeAdapter();
}

export const traeAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.trae-cn",
    name: "Trae CN Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for ByteDance Trae CN via ACP stdio (traecli acp serve).",
    kind: "harness-adapter",
    capabilities: [
      {
        name: HARNESS_ADAPTER_CAPABILITY,
        version: 1,
        methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.session.fileSize", "adapter.usage.read"],
      },
    ],
  },
  activate(context) {
    return serveHarnessAdapter(createTraeAdapter(), context);
  },
};

export default traeAdapterPlugin;
