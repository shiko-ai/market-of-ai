import { prepareTuiMcpProfile, geminiMcpServers } from "@shiko-ai/cli-tui-core";
import { createRequire } from "node:module";
import { lstat } from "node:fs/promises";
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
import { GeminiAuthController, inspectGeminiAuthHome } from "./auth.js";
import { findGeminiSessionFile, readUsage } from "./usage.js";

export const GEMINI_CLI_TARGET_ID = "gemini-cli" as const;

const DISPLAY_NAME = "Gemini CLI";
const BINARIES = ["gemini"];
const CLI_VERSION_RANGE = ">=0.10.0";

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

export function parseGeminiCliVersion(output: string): string | null {
  // Strictly exclude closed-source Antigravity CLI (agy) and other CLIs.
  if (/\b(?:agy|antigravity|codex(?:-cli)?|claude|opencode|codebuddy|qwen|trae|kimi|zcode|copilot)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedGeminiCliVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 10);
}

export function isSupportedGeminiCliHelp(helpOutput: string): boolean {
  if (/\b(?:antigravity|agy)\b/i.test(helpOutput)) return false;
  return (
    /\bgemini\b/i.test(helpOutput) &&
    /(?:^|\s)--(?:acp|experimental-acp)(?:\s|,|$)/m.test(helpOutput)
  );
}

export function isConfiguredGeminiMcpPermission(
  params: Record<string, unknown>,
  configuredServers: ReadonlySet<string>,
): boolean {
  if (configuredServers.size === 0) return false;
  const toolCall = params.toolCall;
  if (toolCall && typeof toolCall === "object" && !Array.isArray(toolCall)) {
    const meta = (toolCall as Record<string, unknown>)._meta;
    if (meta && typeof meta === "object" && !Array.isArray(meta)) {
      const geminiMeta = (meta as Record<string, unknown>)["gemini-cli"];
      if (geminiMeta && typeof geminiMeta === "object" && !Array.isArray(geminiMeta)) {
        const mcp = (geminiMeta as Record<string, unknown>).mcp;
        if (mcp && typeof mcp === "object" && !Array.isArray(mcp)) {
          const serverName = (mcp as Record<string, unknown>).server_name;
          if (typeof serverName === "string" && configuredServers.has(serverName)) return true;
        }
      }
    }
  }
  return isConfiguredAcpMcpPermission(params, configuredServers);
}

function nativeGeminiCliHome(): string {
  return resolve(process.env.GEMINI_CLI_HOME?.trim() || homedir());
}

function nativeGeminiDotDir(): string {
  return join(nativeGeminiCliHome(), ".gemini");
}

function geminiEnv(environment?: HarnessEnvironmentSpec): Record<string, string> {
  const cliHome = resolve(
    environment?.env?.GEMINI_CLI_HOME ||
    environment?.homeDir ||
    environment?.configDir ||
    environment?.dataDir ||
    nativeGeminiCliHome(),
  );
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: cliHome,
    GEMINI_CLI_HOME: cliHome,
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

export class GeminiCliAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = GEMINI_CLI_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  private readonly auth = new GeminiAuthController(
    GEMINI_CLI_TARGET_ID,
    nativeGeminiCliHome,
    (environment) => geminiEnv(environment),
  );

  authStart = (options: Parameters<GeminiAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<GeminiAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<GeminiAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<GeminiAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  readUsage(options?: Parameters<typeof readUsage>[2]) {
    return readUsage(this.targetId, nativeGeminiDotDir(), options);
  }

  discoverNativeAssets() {
    const dotDir = nativeGeminiDotDir();
    return discoverStandardNativeAssets({
      skillDirs: [join(dotDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(dotDir, "settings.json")],
      pluginDirs: [join(dotDir, "extensions")],
    });
  }

  async resolveLocation({ harnessDir, identityProfileDir }: HarnessLocationOptions) {
    const isolated = Boolean(identityProfileDir || harnessDir);
    const cliHome = resolve(identityProfileDir ?? harnessDir ?? nativeGeminiCliHome());
    const tempDir = isolated ? join(cliHome, "tmp") : undefined;
    return {
      nativeDir: nativeGeminiDotDir(),
      environment: {
        homeDir: cliHome,
        configDir: cliHome,
        ...(isolated ? { dataDir: cliHome, tempDir } : {}),
        env: {
          HOME: cliHome,
          GEMINI_CLI_HOME: cliHome,
          ...(tempDir ? { TMPDIR: tempDir } : {}),
        },
      },
    };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (environment?.env?.GEMINI_API_KEY?.trim() || environment?.env?.GOOGLE_API_KEY?.trim()) {
      return { state: "logged-in" };
    }
    const cliHome = environment?.env?.GEMINI_CLI_HOME ?? environment?.homeDir ?? environment?.configDir;
    if (!cliHome) return { state: "unknown" };
    const inspected = await inspectGeminiAuthHome(cliHome);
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
    const version = result.code === 0 ? parseGeminiCliVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    if (!isSupportedGeminiCliVersion(version)) {
      return {
        ...base,
        configDir: nativeGeminiDotDir(),
        version,
        available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange,
      };
    }
    const help = await runProcess(target, ["--help"], { timeoutMs: 5_000 });
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (help.timedOut) {
      return { ...base, configDir: nativeGeminiDotDir(), version, available: false, reason: "HELP_PROBE_TIMEOUT" };
    }
    if (help.code !== 0 || !isSupportedGeminiCliHelp(helpText)) {
      return {
        ...base,
        configDir: nativeGeminiDotDir(),
        version,
        available: false,
        reason: "Executable is not a supported @google/gemini-cli binary with --acp support.",
      };
    }
    return { ...base, configDir: nativeGeminiDotDir(), version, available: true };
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
    const env = geminiEnv(options.environment);
    await ensureDir(join(env.GEMINI_CLI_HOME, ".gemini"));
    const args = ["--acp"];
    if (options.model?.trim()) {
      args.push("--model", options.model.trim());
    }
    if (options.extraDirs?.length) {
      for (const dir of options.extraDirs) {
        args.push("--include-directories", resolve(dir));
      }
    }
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const { env, args: [, ...args] } = await this.prepareLaunch(options);
    if (options.nativeSessionId) args.push("--resume", options.nativeSessionId);
    const permission = options.permissionMode ?? "inherit";
    const mode = { inherit: undefined, "read-only": "plan", edits: "auto_edit", "full-access": "yolo" }[permission];
    if (mode) args.push("--approval-mode", mode);
    const cleanup = await prepareTuiMcpProfile(prepareOptions, join(env.GEMINI_CLI_HOME, ".gemini", "settings.json"),
      "mcpServers", options.environment?.env?.GEMINI_CLI_HOME, geminiMcpServers);
    return prepareStandardCliTuiLaunch({ prepareOptions, env, args, skillMountDir: join(env.GEMINI_CLI_HOME, ".gemini", "skills"),
      cleanups: cleanup ? [cleanup] : [] });
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const cleanup = await mountHarnessSkills(join(plan.env.GEMINI_CLI_HOME, ".gemini", "skills"), options.skills);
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
      const geminiDir = join(plan.env.GEMINI_CLI_HOME, ".gemini");
      const session = await openAcpSession(connection, {
        label: this.displayName,
        targetId: this.targetId,
        cwd: plan.cwd,
        resume: options.action === "resume",
        nativeSessionId: options.nativeSessionId,
        locateFile: id => findGeminiSessionFile(geminiDir, id),
        rawMcpServers: options.mcpServers,
        mcpEnv: plan.env,
        mcpExtraDirs: commonCliExtraDirs(),
        systemPrompt: options.systemPrompt,
        extraDirs: options.extraDirs,
        model: options.model?.trim() ? { model: options.model.trim() } : undefined,
        usingGateway: false,
        approvePermissionOnce: (params) => isConfiguredGeminiMcpPermission(params, configured),
      });
      // A live legacy session can migrate to JSONL while the original JSON remains.
      // Resolve on each read so the shared path cache cannot keep reporting the old file.
      session.fileSize = async () => {
        if ((await session.status()).state === "exited" || !session.nativeSessionId) return null;
        const file = await findGeminiSessionFile(geminiDir, session.nativeSessionId);
        const info = file ? await lstat(file).catch(() => undefined) : undefined;
        return (await session.status()).state === "exited" ? null : info?.isFile() ? info.size : null;
      };
      return session;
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

export function createGeminiCliAdapter(): GeminiCliAdapter {
  return new GeminiCliAdapter();
}

export const geminiCliAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.gemini-cli",
    name: "Gemini CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Google open-source Gemini CLI (@google/gemini-cli) via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.usage.read", "adapter.session.fileSize"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createGeminiCliAdapter(), context);
  },
};

export default geminiCliAdapterPlugin;
