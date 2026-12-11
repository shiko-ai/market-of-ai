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
  isConfiguredAcpMcpPermission,
  listAcpNativeSessions,
  mountHarnessSkills,
  openAcpSession,
  readAcpHistory,
  serveHarnessAdapter,
  prepareStandardCliTuiLaunch,
} from "@vortex-of-ai/ai-tide-core/adapter";
import { KiroCliAuthController } from "./auth.js";

export const KIRO_CLI_TARGET_ID = "kiro-cli" as const;

const DISPLAY_NAME = "Kiro CLI";
const NATIVE_DIR = join(homedir(), ".kiro");
const PROFILE_ENV = "KIRO_HOME";
const BINARIES = ["kiro-cli", "q"];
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
  supportedModelProtocols: [],
});

export function parseKiroCliVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|qwen|trae|kimi|zcode|gemini|copilot)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedKiroCliVersion(version: string): boolean {
  const [major] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && major >= 1;
}

function nativeProfileDir(): string {
  return resolve(process.env[PROFILE_ENV]?.trim() || NATIVE_DIR);
}

function kiroEnv(environment?: HarnessEnvironmentSpec): Record<string, string> {
  const home = environment?.env?.HOME ?? environment?.homeDir ?? homedir();
  const profileDir = resolve(
    environment?.env?.[PROFILE_ENV] ||
    environment?.configDir ||
    environment?.dataDir ||
    (home === homedir() ? nativeProfileDir() : join(home, ".kiro")),
  );
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: home,
    [PROFILE_ENV]: profileDir,
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

export class KiroCliAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = KIRO_CLI_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  private readonly auth = new KiroCliAuthController(
    KIRO_CLI_TARGET_ID,
    nativeProfileDir,
    (environment) => kiroEnv(environment),
  );

  authStart = (options: Parameters<KiroCliAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<KiroCliAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<KiroCliAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<KiroCliAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  discoverNativeAssets() {
    const nativeDir = nativeProfileDir();
    return discoverStandardNativeAssets({
      skillDirs: [join(nativeDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(nativeDir, "settings", "mcp.json")],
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

  async loginStatus({ installation, environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (environment?.env?.KIRO_API_KEY?.trim()) return { state: "logged-in" };
    if (!installation?.entryPath) return { state: "unknown" };
    const env = kiroEnv(environment);
    const result = await runProcess(resolve(installation.entryPath), ["whoami"], {
      cwd: env.HOME,
      env,
      timeoutMs: 5_000,
    }).catch(() => undefined);
    if (!result || result.timedOut) return { state: "unknown" };
    const text = `${result.stdout}\n${result.stderr}`;
    if (/\b(?:not\s+logged\s+in|unauthenticated|logged\s+out)\b/i.test(text) || result.code !== 0) {
      return { state: "logged-out" };
    }
    const email = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/.exec(text)?.[1];
    const lineLabel = result.stdout.trim().split(/\r?\n/)[0]?.trim();
    const label = email ?? (lineLabel && lineLabel.length <= 80 ? lineLabel : undefined);
    return { state: "logged-in", ...(label ? { accountLabel: label } : {}) };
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
    const version = result.code === 0 ? parseKiroCliVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    if (!isSupportedKiroCliVersion(version)) {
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
    if (acp.code !== 0 || !/\b(?:kiro|acp|Agent Client Protocol)\b/i.test(acpText)) {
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
    const env = kiroEnv(options.environment);
    return { command: resolve(options.entryPath), args: ["acp"], cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const env = kiroEnv(options.environment);
    const args = ["chat"];
    if (options.nativeSessionId) args.push("--resume-id", options.nativeSessionId);
    if (options.model?.trim()) args.push("--model", options.model.trim());
    if (options.reasoningEffort && options.reasoningEffort !== "default") args.push("--effort", options.reasoningEffort);
    const cleanup = await prepareTuiMcpProfile(prepareOptions, join(env[PROFILE_ENV], "settings", "mcp.json"),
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

export function createKiroCliAdapter(): KiroCliAdapter {
  return new KiroCliAdapter();
}

export const kiroCliAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.kiro-cli",
    name: "Kiro CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for AWS Kiro CLI (kiro-cli / q) via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.session.fileSize", "adapter.tui.prepare", "adapter.tui.cleanup"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createKiroCliAdapter(), context);
  },
};

export default kiroCliAdapterPlugin;
