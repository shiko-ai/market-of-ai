import { prepareTuiMcpFile } from "@shiko-ai/cli-tui-core";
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
  isConfiguredAcpMcpPermission,
  listAcpNativeSessions,
  mountHarnessSkills,
  openAcpSession,
  readAcpHistory,
  serveHarnessAdapter,
  prepareStandardCliTuiLaunch,
} from "@vortex-of-ai/ai-tide-core/adapter";
import { AuggieAuthController, inspectAuggieAuthHome } from "./auth.js";

export const AUGGIE_CLI_TARGET_ID = "auggie-cli" as const;

const DISPLAY_NAME = "Auggie CLI";
const BINARIES = ["auggie"];
const CLI_VERSION_RANGE = ">=0.5.0";

const CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  openTui: true,
  tuiResume: false,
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
  supportedModelProtocols: [],
});

export function parseAuggieVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|qwen|trae|kimi|zcode|gemini|copilot)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedAuggieVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 5);
}

export function isSupportedAuggieHelp(helpOutput: string): boolean {
  return /\bauggie\b/i.test(helpOutput) && /(?:^|\s)--acp(?:\s|,|$)/m.test(helpOutput);
}

function nativeAugmentDir(): string {
  return join(homedir(), ".augment");
}

function auggieEnv(environment?: HarnessEnvironmentSpec): Record<string, string> {
  const home = resolve(environment?.homeDir ?? environment?.env?.HOME ?? environment?.configDir ?? homedir());
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: home,
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

export class AuggieCliAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = AUGGIE_CLI_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  private readonly auth = new AuggieAuthController(
    AUGGIE_CLI_TARGET_ID,
    () => homedir(),
    (environment) => auggieEnv(environment),
  );

  authStart = (options: Parameters<AuggieAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<AuggieAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<AuggieAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<AuggieAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  discoverNativeAssets() {
    const dotDir = nativeAugmentDir();
    return discoverStandardNativeAssets({
      skillDirs: [join(dotDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(dotDir, "settings.json")],
    });
  }

  async resolveLocation({ harnessDir, identityProfileDir }: HarnessLocationOptions) {
    const isolated = Boolean(identityProfileDir || harnessDir);
    const homeDir = resolve(identityProfileDir ?? harnessDir ?? homedir());
    const tempDir = isolated ? join(homeDir, "tmp") : undefined;
    return {
      nativeDir: nativeAugmentDir(),
      environment: {
        homeDir,
        configDir: homeDir,
        ...(isolated ? { dataDir: homeDir, tempDir } : {}),
        env: { HOME: homeDir, ...(tempDir ? { TMPDIR: tempDir } : {}) },
      },
    };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (environment?.env?.AUGMENT_SESSION_AUTH?.trim()) return { state: "logged-in" };
    const explicitHome = environment?.homeDir ?? environment?.env?.HOME ?? environment?.configDir;
    if (!explicitHome || resolve(explicitHome) === resolve(homedir())) return { state: "unknown" };
    const inspected = await inspectAuggieAuthHome(explicitHome);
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
    const version = result.code === 0 ? parseAuggieVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    if (!isSupportedAuggieVersion(version)) {
      return {
        ...base,
        configDir: nativeAugmentDir(),
        version,
        available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange,
      };
    }
    const help = await runProcess(target, ["--help"], { timeoutMs: 5_000 });
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (help.timedOut) {
      return { ...base, configDir: nativeAugmentDir(), version, available: false, reason: "HELP_PROBE_TIMEOUT" };
    }
    if (help.code !== 0 || !isSupportedAuggieHelp(helpText)) {
      return {
        ...base,
        configDir: nativeAugmentDir(),
        version,
        available: false,
        reason: "Executable is not a supported Auggie CLI with --acp support.",
      };
    }
    return { ...base, configDir: nativeAugmentDir(), version, available: true };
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
    const env = auggieEnv(options.environment);
    const args = ["--acp"];
    if (options.model?.trim()) {
      args.push("--model", options.model.trim());
    }
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { env, args: [, ...args] } = await this.prepareLaunch(prepareOptions.options);
    const mcp = await prepareTuiMcpFile(prepareOptions);
    if (mcp) args.push("--mcp-config", mcp.file);
    return prepareStandardCliTuiLaunch({ prepareOptions, env, args, skillMountDir: join(env.HOME, ".augment", "skills"), cleanups: mcp ? [mcp.cleanup] : [] });
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const cleanup = await mountHarnessSkills(join(plan.env.HOME, ".augment", "skills"), options.skills);
    const connection = await connectAcpStdio(plan, {
      onStop: cleanup,
      label: this.displayName,
      timeoutMs: options.timeoutMs ?? 20_000,
    }).catch(async (error) => {
      await cleanup();
      throw error;
    });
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
        model: options.model?.trim() ? { model: options.model.trim() } : undefined,
        usingGateway: false,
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

export function createAuggieCliAdapter(): AuggieCliAdapter {
  return new AuggieCliAdapter();
}

export const auggieCliAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.auggie-cli",
    name: "Auggie CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Augment Code CLI (auggie) via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.session.fileSize", "adapter.tui.prepare", "adapter.tui.cleanup"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createAuggieCliAdapter(), context);
  },
};

export default auggieCliAdapterPlugin;
