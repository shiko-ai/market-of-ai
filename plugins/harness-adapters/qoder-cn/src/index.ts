import { prepareTuiMcpFile } from "@shiko-ai/cli-tui-core";
import { createRequire } from "node:module";
import { configureQoderGateway, type QoderWizardDriver } from "@vortex-of-ai/ai-tide-core/adapter";
import type { HarnessConfigureGatewayOptions, HarnessConfigureGatewayResult } from "@vortex-of-ai/ai-law-contracts";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessHistoryResult,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessLocationOptions,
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
import { buildIsolatedEnv, ensureDir, findPathExecutables, isExecutableFile, runProcess } from "@vortex-of-ai/ai-tide-core";
import {
  discoverStandardNativeAssets, mountHarnessSkills, adapterMethods, commonCliExtraDirs, connectAcpStdio, isConfiguredAcpMcpPermission, listAcpNativeSessions,
  openAcpSession, readAcpHistory, serveHarnessAdapter,
  prepareStandardCliTuiLaunch,
} from "@vortex-of-ai/ai-tide-core/adapter";
import { QoderCnAuthController, queryQoderCnLoginStatus } from "./auth.js";

export const QODER_CN_TARGET_ID = "qoder-cn-cli" as const;

const DISPLAY_NAME = "Qoder CLI CN";
const NATIVE_DIR = join(homedir(), ".qoder-cn");
const BINARIES = ["qoderclicn", "qodercn"];
const CLI_VERSION_RANGE = ">=0.1.0";
const ACP_ARGS = ["--acp"];
const CONFIG_DIR_ENV = "QODERCN_CONFIG_DIR";
const AUTH_ENV = "QODERCN_PERSONAL_ACCESS_TOKEN";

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
  reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  isolatedProfile: true,
  externalKeyConfig: "qoder-pty-wizard",
  identityLogin: true,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: [],
});

export function parseQoderCnVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|trae|kimi|zcode|GitHub Copilot CLI)\b/i.test(output)) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedQoderCnVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 1);
}

function qoderEnv(environment?: HarnessListModelsOptions["environment"]) {
  const configDir = environment?.env?.[CONFIG_DIR_ENV]?.trim() || environment?.configDir || environment?.dataDir ||
    (environment?.homeDir && environment.homeDir !== homedir() ? join(environment.homeDir, ".qoder-cn") : undefined) ||
    process.env[CONFIG_DIR_ENV]?.trim() || NATIVE_DIR;
  return buildIsolatedEnv(process.env, {
    HOME: environment?.homeDir ?? homedir(), ...environment?.env, [CONFIG_DIR_ENV]: resolve(configDir), NO_COLOR: "1",
  });
}

export class QoderCnAdapter implements HarnessAdapter {
  private readonly auth = new QoderCnAuthController(
    QODER_CN_TARGET_ID,
    CONFIG_DIR_ENV,
    () => qoderEnv()[CONFIG_DIR_ENV],
    (environment) => qoderEnv(environment),
  );

  constructor(private readonly gatewayDriver?: QoderWizardDriver) {}

  authStart = (options: Parameters<QoderCnAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<QoderCnAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<QoderCnAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<QoderCnAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  configureGateway(options: HarnessConfigureGatewayOptions): Promise<HarnessConfigureGatewayResult> {
    return configureQoderGateway("cn", options, qoderEnv()[CONFIG_DIR_ENV], this.gatewayDriver);
  }
  discoverNativeAssets() {
    const nativeDir = qoderEnv()[CONFIG_DIR_ENV];
    return discoverStandardNativeAssets({
      skillDirs: [join(nativeDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(nativeDir, "mcp.json"), join(nativeDir, "settings.json")],
    });
  }
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = QODER_CN_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  async resolveLocation({ harnessDir, identityProfileDir }: HarnessLocationOptions) {
    const configDir = identityProfileDir ?? harnessDir;
    const nativeDir = qoderEnv()[CONFIG_DIR_ENV];
    const tempDir = configDir ? join(configDir, "tmp") : undefined;
    return {
      nativeDir,
      environment: {
        homeDir: homedir(),
        configDir: configDir ?? nativeDir,
        ...(configDir ? { dataDir: configDir, tempDir } : {}),
        env: qoderEnv(configDir ? { configDir, tempDir } : undefined),
      },
    };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ installation, environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (environment?.env?.[AUTH_ENV]?.trim()) return { state: "logged-in" };
    if (!installation?.entryPath) return { state: "unknown" };
    const env = qoderEnv(environment);
    return queryQoderCnLoginStatus(installation.entryPath, env[CONFIG_DIR_ENV], env);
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
    const version = result.code === 0 ? parseQoderCnVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return { ...base, version: null, available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED" };
    }
    const configDir = qoderEnv()[CONFIG_DIR_ENV];
    if (!isSupportedQoderCnVersion(version)) {
      return { ...base, configDir, version, available: false, reason: "Supported CLI versions: " + this.cliVersionRange };
    }
    const help = await runProcess(target, ["--help"], { timeoutMs: 4_000 });
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (help.timedOut) return { ...base, configDir, version, available: false, reason: "HELP_PROBE_TIMEOUT" };
    if (help.code !== 0 || !/\bqoderclicn\b|\bQoder CLI CN\b/i.test(helpText)) {
      return { ...base, configDir, version, available: false, reason: "Executable is not a supported Qoder CLI CN." };
    }
    return { ...base, configDir, version, available: true };
  }

  async listModels({ entryPath, environment, timeoutMs = 5_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const env = qoderEnv(environment);
    const args = ["--list-models", "--config-dir", env[CONFIG_DIR_ENV]];
    const result = await runProcess(resolve(entryPath), args, { cwd: env.HOME, env, timeoutMs });
    if (result.code !== 0 || result.timedOut) throw unavailable("Qoder could not list models.");
    const ids = result.stdout.split(/\r?\n/).flatMap(line => {
      const entry = /^(?:[-*]\s+)?([A-Za-z0-9](?:[\w./:-]*[A-Za-z0-9])?)(?:\s{2,}.+|\s+-\s+.+)?$/.exec(line.trim());
      if (!entry || /^(model|models|name|id)$/i.test(entry[1])) return [];
      return [entry[1]];
    });
    return { models: [...new Set(ids)].map(id => ({ id })), source: "cli" };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    for (const dir of new Set([options.environment?.homeDir, options.environment?.configDir,
      options.environment?.dataDir, options.environment?.tempDir])) {
      if (dir) await ensureDir(dir);
    }
    const env = qoderEnv(options.environment);
    const args = [...ACP_ARGS, "--config-dir", env[CONFIG_DIR_ENV]];
    if (options.model) args.push("--model", options.model);
    if (options.reasoningEffort && options.reasoningEffort !== "default") args.push("--reasoning-effort", options.reasoningEffort);
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const { env, args: [, ...args] } = await this.prepareLaunch(options);
    if (options.nativeSessionId) args.push("--resume", options.nativeSessionId);
    const permission = options.permissionMode ?? "inherit";
    const mode = { inherit: undefined, "read-only": "plan", edits: "accept_edits", "full-access": "bypass_permissions" }[permission];
    if (mode) args.push("--permission-mode", mode);
    for (const dir of options.extraDirs ?? []) args.push("--add-dir", resolve(options.cwd, dir));
    const mcp = await prepareTuiMcpFile(prepareOptions);
    if (mcp) args.push("--mcp-config", mcp.file);
    return prepareStandardCliTuiLaunch({ prepareOptions, env, args, skillMountDir: join(env[CONFIG_DIR_ENV], "skills"), cleanups: mcp ? [mcp.cleanup] : [] });
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const cleanup = await mountHarnessSkills(join(plan.env[CONFIG_DIR_ENV], "skills"), options.skills);
    const connection = await connectAcpStdio(plan, {
      onStop: cleanup, label: this.displayName, timeoutMs: options.timeoutMs ?? 20_000 })
      .catch(async error => { await cleanup(); throw error; });
    try {
      const configured = new Set((options.mcpServers ?? []).map((server) => server.name).filter(Boolean));
      return await openAcpSession(connection, {
        label: this.displayName,
        targetId: this.targetId,
        cwd: plan.cwd,
        resume: options.action === "resume",
        nativeSessionId: options.nativeSessionId,
        rawMcpServers: options.mcpServers,
        mcpEnv: plan.env,
        mcpExtraDirs: commonCliExtraDirs(),
        systemPrompt: options.systemPrompt,
        extraDirs: options.extraDirs,
        model: options.model ? { model: options.model } : undefined,
        reasoningEffort: options.reasoningEffort,
        usingGateway: false,
        approvePermissionOnce: (params) => isConfiguredAcpMcpPermission(params, configured),
      }).catch(async error => { await cleanup(); throw error; });
    } catch (error) {
      await connection.stop();
      throw error;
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

export function createQoderCnAdapter(driver?: QoderWizardDriver): QoderCnAdapter {
  return new QoderCnAdapter(driver);
}

export const qoderCnAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.qoder-cn",
    name: "Qoder CLI CN Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Qoder CLI CN via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.session.fileSize", "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.gateway.configure"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createQoderCnAdapter(), context);
  },
};

export default qoderCnAdapterPlugin;
