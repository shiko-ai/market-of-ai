import { prepareTuiMcpProfile } from "@shiko-ai/cli-tui-core";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessEnvironmentSpec,
  type HarnessHistoryResult,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListNativeSessionsOptions,
  type HarnessLocationOptions,
  type HarnessLoginStatus,
  type HarnessNativeSessionSummary,
  type HarnessReadHistoryOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTuiPrepareOptions,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, ensureDir, findPathExecutables, isExecutableFile, runProcess } from "@vortex-of-ai/ai-tide-core";
import {
  adapterMethods,
  commonCliExtraDirs,
  connectAcpStdio,
  discoverStandardNativeAssets,
  gatewayBaseUrl,
  isConfiguredAcpMcpPermission,
  listAcpNativeSessions,
  mountHarnessSkills,
  openAcpSession,
  readAcpHistory,
  serveHarnessAdapter,
  prepareStandardCliTuiLaunch,
} from "@vortex-of-ai/ai-tide-core/adapter";
import { inspectOpenHandsAuthDir, OpenHandsAuthController } from "./auth.js";

export const OPENHANDS_CLI_TARGET_ID = "openhands-cli" as const;

const DISPLAY_NAME = "OpenHands CLI";
const NATIVE_DIR = join(homedir(), ".openhands");
const PROFILE_ENV = "OPENHANDS_PERSISTENCE_DIR";
const BINARIES = ["openhands"];
const CLI_VERSION_RANGE = ">=0.1.0";

const CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  openTui: true,
  tuiResume: true,
  releaseTier: "beta",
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
  supportedModelProtocols: ["openai-chat", "anthropic-messages"],
});

export function parseOpenHandsVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|qwen|trae|kimi|zcode|gemini|copilot)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedOpenHandsVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 1);
}

function nativeProfileDir(): string {
  return resolve(process.env[PROFILE_ENV]?.trim() || NATIVE_DIR);
}

function openHandsEnv(environment?: HarnessEnvironmentSpec): Record<string, string> {
  const home = environment?.env?.HOME ?? environment?.homeDir ?? homedir();
  const profileDir = resolve(
    environment?.env?.[PROFILE_ENV] ||
    environment?.configDir ||
    environment?.dataDir ||
    (home === homedir() ? nativeProfileDir() : join(home, ".openhands")),
  );
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: home,
    [PROFILE_ENV]: profileDir,
    OPENHANDS_CONVERSATIONS_DIR: join(profileDir, "conversations"),
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

function qualifyLitellmModel(model: string, protocol: "openai-chat" | "anthropic-messages"): string {
  if (model.includes("/")) return model;
  return protocol === "anthropic-messages" ? `anthropic/${model}` : `openai/${model}`;
}

export class OpenHandsCliAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = OPENHANDS_CLI_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  private readonly auth = new OpenHandsAuthController(
    OPENHANDS_CLI_TARGET_ID,
    nativeProfileDir,
    (environment) => openHandsEnv(environment),
  );

  authStart = (options: Parameters<OpenHandsAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<OpenHandsAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<OpenHandsAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<OpenHandsAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  discoverNativeAssets() {
    const nativeDir = nativeProfileDir();
    return discoverStandardNativeAssets({
      skillDirs: [join(nativeDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(nativeDir, "mcp.json")],
    });
  }

  async resolveLocation({ harnessDir, identityProfileDir }: HarnessLocationOptions) {
    const nativeDir = nativeProfileDir();
    const isolated = Boolean(identityProfileDir || harnessDir);
    const configDir = resolve(identityProfileDir ?? harnessDir ?? nativeDir);
    const tempDir = isolated ? join(configDir, "tmp") : undefined;
    return {
      nativeDir,
      environment: {
        homeDir: homedir(),
        configDir,
        ...(isolated ? { dataDir: configDir, tempDir } : {}),
        env: {
          HOME: homedir(),
          [PROFILE_ENV]: configDir,
          OPENHANDS_CONVERSATIONS_DIR: join(configDir, "conversations"),
          ...(tempDir ? { TMPDIR: tempDir } : {}),
        },
      },
    };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (environment?.env?.LLM_API_KEY?.trim()) return { state: "logged-in" };
    const dir = environment?.env?.[PROFILE_ENV] ?? environment?.configDir ?? environment?.dataDir;
    if (!dir) return { state: "unknown" };
    const inspected = await inspectOpenHandsAuthDir(dir);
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
    if (!(await isExecutableFile(target))) {
      return { ...base, version: null, available: false, reason: "ENTRY_NOT_EXECUTABLE" };
    }
    const result = await runProcess(target, ["--version"], { timeoutMs: 4_000 });
    const version = result.code === 0 ? parseOpenHandsVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    if (!isSupportedOpenHandsVersion(version)) {
      return {
        ...base,
        configDir: nativeProfileDir(),
        version,
        available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange,
      };
    }
    const acp = await runProcess(target, ["acp", "--help"], { timeoutMs: 4_000 });
    const acpText = `${acp.stdout}\n${acp.stderr}`;
    if (acp.timedOut) {
      return { ...base, configDir: nativeProfileDir(), version, available: false, reason: "ACP_PROBE_TIMEOUT" };
    }
    if (acp.code !== 0 || !/\b(?:acp|openhands|agent-client|protocol)\b/i.test(acpText)) {
      return { ...base, configDir: nativeProfileDir(), version, available: false, reason: "ACP_UNSUPPORTED" };
    }
    return { ...base, configDir: nativeProfileDir(), version, available: true };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    for (const dir of new Set([
      options.environment?.homeDir,
      options.environment?.configDir,
      options.environment?.dataDir,
      options.environment?.tempDir,
    ])) {
      if (dir) await ensureDir(dir);
    }
    const env = openHandsEnv(options.environment);
    const args = ["acp"];
    const model =
      options.model?.trim() ||
      options.modelEndpoint?.defaultModelId?.trim() ||
      options.modelEndpoint?.models?.[0]?.id?.trim();
    const endpoint = options.modelEndpoint;

    if (endpoint) {
      const protocol = endpoint.protocol === "anthropic-messages" ? "anthropic-messages" : "openai-chat";
      env.LLM_API_KEY = endpoint.apiKey;
      env.LLM_BASE_URL = gatewayBaseUrl(endpoint.baseUrl, protocol !== "anthropic-messages");
      if (model) env.LLM_MODEL = qualifyLitellmModel(model, protocol);
      args.push("--override-with-envs");
    } else if (model) {
      env.LLM_MODEL = model;
    }

    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const { env, args: [, ...args] } = await this.prepareLaunch(options);
    if (options.nativeSessionId) args.push("--resume", options.nativeSessionId);
    if (!options.modelEndpoint && options.model?.trim()) args.push("--override-with-envs");
    if (options.permissionMode === "full-access") args.push("--always-approve");
    const cleanup = await prepareTuiMcpProfile(prepareOptions, join(env[PROFILE_ENV], "mcp.json"),
      "mcpServers", options.environment?.env?.[PROFILE_ENV]);
    return prepareStandardCliTuiLaunch({ prepareOptions, env, args, skillMountDir: join(env[PROFILE_ENV], "skills"),
      cleanups: cleanup ? [cleanup] : [] });
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const cleanup = await mountHarnessSkills(join(plan.env[PROFILE_ENV], "skills"), options.skills);
    const connection = await connectAcpStdio(plan, {
      onStop: cleanup,
      label: this.displayName,
      timeoutMs: options.timeoutMs ?? 20_000,
    }).catch(async (error) => {
      await cleanup();
      throw error;
    });
    try {
      const { LLM_API_KEY: _gatewayKey, ...mcpEnv } = plan.env;
      const configured = new Set((options.mcpServers ?? []).map((server) => server.name).filter(Boolean));
      return await openAcpSession(connection, {
        label: this.displayName,
        targetId: this.targetId,
        cwd: plan.cwd,
        resume: options.action === "resume",
        nativeSessionId: options.nativeSessionId,
        rawMcpServers: options.mcpServers,
        mcpEnv,
        mcpExtraDirs: commonCliExtraDirs(),
        systemPrompt: options.systemPrompt,
        extraDirs: options.extraDirs,
        model: options.model?.trim() && !options.modelEndpoint ? { model: options.model.trim() } : undefined,
        usingGateway: Boolean(options.modelEndpoint),
        approvePermissionOnce: (params) => isConfiguredAcpMcpPermission(params, configured),
      });
    } catch (error) {
      await connection.stop();
      throw error;
    }
  }

  async readHistory(options: HarnessReadHistoryOptions): Promise<HarnessHistoryResult> {
    const plan = await this.prepareLaunch({
      entryPath: options.entryPath,
      cwd: options.cwd ?? homedir(),
      action: "resume",
      environment: options.environment,
    });
    return readAcpHistory(plan, { ...options, label: this.displayName });
  }

  async listNativeSessions(options: HarnessListNativeSessionsOptions): Promise<HarnessNativeSessionSummary[]> {
    const plan = await this.prepareLaunch({
      entryPath: options.entryPath,
      cwd: options.cwd ?? homedir(),
      action: "new",
      environment: options.environment,
    });
    return listAcpNativeSessions(plan, {
      ...options,
      label: this.displayName,
      targetId: this.targetId,
      filterCwdLocally: true,
    });
  }
}

export function createOpenHandsCliAdapter(): OpenHandsCliAdapter {
  return new OpenHandsCliAdapter();
}

export const openHandsCliAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.openhands-cli",
    name: "OpenHands CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for OpenHands CLI (openhands) via ACP stdio with OpenAI/Anthropic gateway support.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.session.fileSize", "adapter.tui.prepare", "adapter.tui.cleanup"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createOpenHandsCliAdapter(), context);
  },
};

export default openHandsCliAdapterPlugin;
