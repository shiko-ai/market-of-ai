import { prepareTuiMcpProfile } from "@shiko-ai/cli-tui-core";
import { createRequire } from "node:module";
import { realpath } from "node:fs/promises";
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
  checkNativeSessionId,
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
import { ClineAuthController, inspectClineAuthDir } from "./auth.js";

export const CLINE_CLI_TARGET_ID = "cline-cli" as const;

const DISPLAY_NAME = "Cline CLI";
const NATIVE_DIR = join(homedir(), ".cline");
const PROFILE_ENV = "CLINE_DIR";
const BINARIES = ["cline"];
const CLI_VERSION_RANGE = ">=1.0.0";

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

export function parseClineVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|qwen|trae|kimi|zcode|gemini|copilot)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedClineVersion(version: string): boolean {
  const [major] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && major >= 1;
}

export function isSupportedClineHelp(helpOutput: string): boolean {
  return /\bcline\b/i.test(helpOutput) && /(?:^|\s)--acp(?:\s|,|$)/m.test(helpOutput);
}

function nativeProfileDir(): string {
  return resolve(process.env[PROFILE_ENV]?.trim() || NATIVE_DIR);
}

function clineEnv(environment?: HarnessEnvironmentSpec): Record<string, string> {
  const home = environment?.env?.HOME ?? environment?.homeDir ?? homedir();
  const profileDir = resolve(
    environment?.env?.[PROFILE_ENV] ||
    environment?.configDir ||
    environment?.dataDir ||
    (home === homedir() ? nativeProfileDir() : join(home, ".cline")),
  );
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: home,
    [PROFILE_ENV]: profileDir,
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

export class ClineCliAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = CLINE_CLI_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  private readonly auth = new ClineAuthController(
    CLINE_CLI_TARGET_ID,
    nativeProfileDir,
    (environment) => clineEnv(environment),
  );

  authStart = (options: Parameters<ClineAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<ClineAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<ClineAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<ClineAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  discoverNativeAssets() {
    const nativeDir = nativeProfileDir();
    return discoverStandardNativeAssets({
      skillDirs: [join(nativeDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(nativeDir, "data", "settings", "cline_mcp_settings.json")],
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
        env: { HOME: homedir(), [PROFILE_ENV]: configDir, ...(tempDir ? { TMPDIR: tempDir } : {}) },
      },
    };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (
      environment?.env?.CLINE_API_KEY?.trim() ||
      environment?.env?.OPENAI_API_KEY?.trim() ||
      environment?.env?.ANTHROPIC_API_KEY?.trim()
    ) {
      return { state: "logged-in" };
    }
    const dir = environment?.env?.[PROFILE_ENV] ?? environment?.configDir ?? environment?.dataDir;
    if (!dir) return { state: "unknown" };
    const inspected = await inspectClineAuthDir(dir);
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
    const version = result.code === 0 ? parseClineVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    if (!isSupportedClineVersion(version)) {
      return {
        ...base,
        configDir: nativeProfileDir(),
        version,
        available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange,
      };
    }
    const help = await runProcess(target, ["--help"], { timeoutMs: 5_000 });
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (help.timedOut) {
      return { ...base, configDir: nativeProfileDir(), version, available: false, reason: "HELP_PROBE_TIMEOUT" };
    }
    if (help.code !== 0 || !isSupportedClineHelp(helpText)) {
      return {
        ...base,
        configDir: nativeProfileDir(),
        version,
        available: false,
        reason: "Executable is not a supported Cline CLI with --acp support.",
      };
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
    const env = clineEnv(options.environment);
    const args = ["--acp"];
    const model =
      options.model?.trim() ||
      options.modelEndpoint?.defaultModelId?.trim() ||
      options.modelEndpoint?.models?.[0]?.id?.trim();
    const endpoint = options.modelEndpoint;

    if (endpoint) {
      const protocol = endpoint.protocol ?? "openai-chat";
      if (protocol === "anthropic-messages") {
        env.ANTHROPIC_API_KEY = endpoint.apiKey;
        env.ANTHROPIC_BASE_URL = gatewayBaseUrl(endpoint.baseUrl, false);
      } else {
        env.OPENAI_API_KEY = endpoint.apiKey;
        env.OPENAI_BASE_URL = gatewayBaseUrl(endpoint.baseUrl, true);
      }
      if (model) env.CLINE_MODEL = model;
    }

    if (model) {
      args.push("--model", model);
    }
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const { env, args: [, ...args] } = await this.prepareLaunch(options);
    if (options.nativeSessionId) args.push("--id", options.nativeSessionId);
    if (options.modelEndpoint) args.push("--provider", options.modelEndpoint.protocol === "anthropic-messages" ? "anthropic" : "openai");
    if (options.systemPrompt?.trim()) args.push("--system", options.systemPrompt.trim());
    if (options.permissionMode === "full-access") args.push("--yolo");
    const dataDir = env.CLINE_DATA_DIR || join(env[PROFILE_ENV], "data");
    const mcpFile = env.CLINE_MCP_SETTINGS_PATH || join(dataDir, "settings", "cline_mcp_settings.json");
    const cleanup = await prepareTuiMcpProfile(prepareOptions, mcpFile,
      "mcpServers", options.environment?.env?.CLINE_DATA_DIR ?? options.environment?.env?.[PROFILE_ENV],
      servers => Object.fromEntries(Object.entries(servers).map(([name, server]) => [
        name, { ...server, type: server.type === "http" ? "streamableHttp" : server.type },
      ])));
    if (cleanup) env.CLINE_MCP_SETTINGS_PATH = mcpFile;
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
      const { OPENAI_API_KEY: _oKey, ANTHROPIC_API_KEY: _aKey, ...mcpEnv } = plan.env;
      const configured = new Set((options.mcpServers ?? []).map((server) => server.name).filter(Boolean));
      return await openAcpSession(connection, {
        label: this.displayName,
        targetId: this.targetId,
        cwd: plan.cwd,
        resume: options.action === "resume",
        nativeSessionId: options.nativeSessionId,
        locateFile: async id => {
          try {
            const sessionId = checkNativeSessionId(id);
            const sessions = plan.env.CLINE_SESSION_DATA_DIR || join(plan.env.CLINE_DATA_DIR || join(plan.env[PROFILE_ENV], "data"), "sessions");
            const root = await realpath(sessions);
            const file = join(root, sessionId, `${sessionId}.messages.json`);
            return await realpath(file) === file ? file : undefined;
          } catch { return undefined; }
        },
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

export function createClineCliAdapter(): ClineCliAdapter {
  return new ClineCliAdapter();
}

export const clineCliAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.cline-cli",
    name: "Cline CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Cline CLI (cline) via ACP stdio with BYOK OpenAI/Anthropic gateway support.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.session.fileSize", "adapter.tui.prepare", "adapter.tui.cleanup"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createClineCliAdapter(), context);
  },
};

export default clineCliAdapterPlugin;
