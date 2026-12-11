import { prepareTuiMcpFile } from "@shiko-ai/cli-tui-core";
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
import { buildIsolatedEnv, ensureDir, findPathExecutables, isExecutableFile, isPathWithin, runProcess } from "@vortex-of-ai/ai-tide-core";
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
import { CopilotAuthController, inspectCopilotAuthDir } from "./auth.js";

export const COPILOT_CLI_TARGET_ID = "copilot-cli" as const;

const DISPLAY_NAME = "GitHub Copilot CLI";
const NATIVE_DIR = join(homedir(), ".copilot");
const PROFILE_ENV = "COPILOT_HOME";
const BINARIES = ["copilot"];
const CLI_VERSION_RANGE = ">=0.0.350";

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
  reasoningEfforts: ["low", "medium", "high"],
  isolatedProfile: true,
  identityLogin: true,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
});

export function parseCopilotVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|qwen|trae|kimi|zcode|gemini)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedCopilotVersion(version: string): boolean {
  const [major, minor, patch] = version.split(".").map((part) => Number.parseInt(part, 10));
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return false;
  return major > 0 || minor > 0 || patch >= 350;
}

export function isSupportedCopilotHelp(helpOutput: string): boolean {
  return /\bcopilot\b/i.test(helpOutput) && /(?:^|\s)--acp(?:\s|,|$)/m.test(helpOutput);
}

function nativeProfileDir(): string {
  return resolve(process.env[PROFILE_ENV]?.trim() || NATIVE_DIR);
}

function copilotEnv(environment?: HarnessEnvironmentSpec): Record<string, string> {
  const home = environment?.env?.HOME ?? environment?.homeDir ?? homedir();
  const profileDir = resolve(
    environment?.env?.[PROFILE_ENV] ||
    environment?.configDir ||
    environment?.dataDir ||
    (home === homedir() ? nativeProfileDir() : join(home, ".copilot")),
  );
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: home,
    [PROFILE_ENV]: profileDir,
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

function resolveTargetModel(options: HarnessSessionOptions): string | undefined {
  return (
    options.model?.trim() ||
    options.modelEndpoint?.defaultModelId?.trim() ||
    options.modelEndpoint?.models?.[0]?.id?.trim() ||
    undefined
  );
}

export class CopilotCliAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = COPILOT_CLI_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  private readonly auth = new CopilotAuthController(
    COPILOT_CLI_TARGET_ID,
    nativeProfileDir,
    (environment) => copilotEnv(environment),
  );

  authStart = (options: Parameters<CopilotAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<CopilotAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<CopilotAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<CopilotAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  discoverNativeAssets() {
    const nativeDir = nativeProfileDir();
    return discoverStandardNativeAssets({
      skillDirs: [join(nativeDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(nativeDir, "mcp-config.json")],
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
      environment?.env?.COPILOT_GITHUB_TOKEN?.trim() ||
      environment?.env?.GH_TOKEN?.trim() ||
      environment?.env?.GITHUB_TOKEN?.trim()
    ) {
      return { state: "logged-in" };
    }
    const explicitDir = environment?.env?.[PROFILE_ENV] ?? environment?.configDir ?? environment?.dataDir;
    if (!explicitDir) return { state: "unknown" };
    const inspected = await inspectCopilotAuthDir(explicitDir);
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
    const version = result.code === 0 ? parseCopilotVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    if (!isSupportedCopilotVersion(version)) {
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
    if (help.code !== 0 || !isSupportedCopilotHelp(helpText)) {
      return {
        ...base,
        configDir: nativeProfileDir(),
        version,
        available: false,
        reason: "Executable is not a supported GitHub Copilot CLI with --acp support.",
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
    const env = copilotEnv(options.environment);
    const args = ["--acp"];
    const model = resolveTargetModel(options);
    const endpoint = options.modelEndpoint;

    if (endpoint) {
      const protocol = endpoint.protocol ?? "openai-chat";
      env.COPILOT_OFFLINE = "true";
      env.COPILOT_PROVIDER_API_KEY = endpoint.apiKey;
      if (protocol === "anthropic-messages") {
        env.COPILOT_PROVIDER_TYPE = "anthropic";
        env.COPILOT_PROVIDER_BASE_URL = gatewayBaseUrl(endpoint.baseUrl, false);
        delete env.COPILOT_PROVIDER_WIRE_API;
      } else {
        env.COPILOT_PROVIDER_TYPE = "openai";
        env.COPILOT_PROVIDER_WIRE_API = protocol === "openai-responses" ? "responses" : "completions";
        env.COPILOT_PROVIDER_BASE_URL = gatewayBaseUrl(endpoint.baseUrl, true);
      }
      if (model) env.COPILOT_MODEL = model;
    }

    if (model) {
      args.push("--model", model);
    }
    const effort = options.reasoningEffort?.trim();
    if (effort && effort !== "default") {
      args.push("--reasoning-effort", effort);
    }
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const { env, args: [, ...args] } = await this.prepareLaunch(options);
    if (options.nativeSessionId) args.push("--resume=" + options.nativeSessionId);
    if (options.permissionMode === "full-access") args.push("--allow-all-tools");
    for (const dir of options.extraDirs ?? []) args.push("--add-dir", resolve(options.cwd, dir));
    const mcp = await prepareTuiMcpFile(prepareOptions, servers => ({
      mcpServers: Object.fromEntries(Object.entries(servers).map(([name, server]) => [
        name, { ...server, type: server.type === "stdio" ? "local" : server.type, tools: ["*"] },
      ])),
    }));
    if (mcp) args.push("--additional-mcp-config=@" + mcp.file);
    return prepareStandardCliTuiLaunch({ prepareOptions, env, args, skillMountDir: join(env[PROFILE_ENV], "skills"), cleanups: mcp ? [mcp.cleanup] : [] });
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
      const { COPILOT_PROVIDER_API_KEY: _gatewayKey, ...mcpEnv } = plan.env;
      const configured = new Set((options.mcpServers ?? []).map((server) => server.name).filter(Boolean));
      const model = resolveTargetModel(options);
      return await openAcpSession(connection, {
        label: this.displayName,
        targetId: this.targetId,
        cwd: plan.cwd,
        resume: options.action === "resume",
        nativeSessionId: options.nativeSessionId,
        locateFile: async id => {
          try {
            const root = await realpath(join(plan.env[PROFILE_ENV], "session-state"));
            const file = join(root, checkNativeSessionId(id), "events.jsonl");
            return isPathWithin(root, file) && await realpath(file) === file ? file : undefined;
          } catch { return undefined; }
        },
        rawMcpServers: options.mcpServers,
        mcpEnv,
        mcpExtraDirs: commonCliExtraDirs(),
        systemPrompt: options.systemPrompt,
        extraDirs: options.extraDirs,
        model: model && !options.modelEndpoint ? { model } : undefined,
        reasoningEffort: options.reasoningEffort,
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

export function createCopilotCliAdapter(): CopilotCliAdapter {
  return new CopilotCliAdapter();
}

export const copilotCliAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.copilot-cli",
    name: "GitHub Copilot CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for GitHub Copilot CLI (@github/copilot) via ACP stdio with BYOK gateway support.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.session.fileSize"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createCopilotCliAdapter(), context);
  },
};

export default copilotCliAdapterPlugin;
