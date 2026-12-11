import { prepareTuiMcpProfile } from "@shiko-ai/cli-tui-core";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessEnvironmentSpec,
  type HarnessHistoryResult,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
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
import { CursorCliAuthController, inspectCursorAuthHome } from "./auth.js";

export const CURSOR_CLI_TARGET_ID = "cursor-cli" as const;

const DISPLAY_NAME = "Cursor Agent CLI";
const BINARIES = ["cursor-agent", "agent"];
const CLI_VERSION_RANGE = ">=2025.0.0";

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
  supportedModelProtocols: [],
});

/** Supports Cursor CLI CalVer (e.g. `2026.03.11-6dfa30c`) and SemVer (`1.2.3`). */
export function parseCursorCliVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|qwen|trae|kimi|zcode|gemini|copilot)\b/i.test(output)) {
    return null;
  }
  const calver = /\b(20\d{2}\.\d{1,2}\.\d{1,2}(?:-[0-9A-Za-z.-]+)?)\b/.exec(output);
  if (calver?.[1]) return calver[1];
  const semver = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return semver?.[1] ?? null;
}

export function isSupportedCursorCliVersion(version: string): boolean {
  const [major] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && (major >= 2025 || (major >= 1 && major < 100));
}

export function parseCursorModels(output: string): Array<{ id: string; label?: string }> {
  const models: Array<{ id: string; label?: string }> = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^(?:available models|tip:|loading|error|usage)/i.test(line)) continue;
    const match = /^(?:[-*•]\s+)?([A-Za-z0-9][A-Za-z0-9._:/-]{1,80})(?:\s+[-–—]\s+(.+?))?(?:\s+\((?:default|current)\))?$/.exec(line);
    if (!match) continue;
    const id = match[1];
    if (seen.has(id)) continue;
    seen.add(id);
    const label = match[2]?.trim();
    models.push({ id, ...(label ? { label } : {}) });
  }
  return models;
}

function nativeCursorDir(): string {
  return join(homedir(), ".cursor");
}

function cursorEnv(environment?: HarnessEnvironmentSpec): Record<string, string> {
  const home = resolve(environment?.homeDir ?? environment?.env?.HOME ?? environment?.configDir ?? homedir());
  const xdgConfig = environment?.env?.XDG_CONFIG_HOME ?? (home === homedir() ? undefined : join(home, ".config"));
  const xdgData = environment?.env?.XDG_DATA_HOME ?? (home === homedir() ? undefined : join(home, ".local", "share"));
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: home,
    ...(xdgConfig ? { XDG_CONFIG_HOME: xdgConfig } : {}),
    ...(xdgData ? { XDG_DATA_HOME: xdgData } : {}),
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

export class CursorCliAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = CURSOR_CLI_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  private readonly auth = new CursorCliAuthController(
    CURSOR_CLI_TARGET_ID,
    () => homedir(),
    (environment) => cursorEnv(environment),
  );

  authStart = (options: Parameters<CursorCliAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<CursorCliAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<CursorCliAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<CursorCliAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  discoverNativeAssets() {
    const dotDir = nativeCursorDir();
    return discoverStandardNativeAssets({
      skillDirs: [join(dotDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(dotDir, "mcp.json")],
    });
  }

  async resolveLocation({ harnessDir, identityProfileDir }: HarnessLocationOptions) {
    const isolated = Boolean(identityProfileDir || harnessDir);
    const homeDir = resolve(identityProfileDir ?? harnessDir ?? homedir());
    const tempDir = isolated ? join(homeDir, "tmp") : undefined;
    return {
      nativeDir: nativeCursorDir(),
      environment: {
        homeDir,
        configDir: homeDir,
        ...(isolated ? { dataDir: homeDir, tempDir } : {}),
        env: {
          HOME: homeDir,
          ...(isolated ? { XDG_CONFIG_HOME: join(homeDir, ".config"), XDG_DATA_HOME: join(homeDir, ".local", "share") } : {}),
          ...(tempDir ? { TMPDIR: tempDir } : {}),
        },
      },
    };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ installation, environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (environment?.env?.CURSOR_API_KEY?.trim()) {
      return { state: "logged-in" };
    }
    const explicitHome = environment?.homeDir ?? environment?.env?.HOME ?? environment?.configDir;
    if (explicitHome && resolve(explicitHome) !== resolve(homedir())) {
      const inspected = await inspectCursorAuthHome(explicitHome);
      if (inspected.loggedIn) {
        return { state: "logged-in", ...(inspected.accountLabel ? { accountLabel: inspected.accountLabel } : {}) };
      }
      return { state: "logged-out" };
    }
    if (!installation?.entryPath) return { state: "unknown" };
    const env = cursorEnv(environment);
    const result = await runProcess(resolve(installation.entryPath), ["status"], {
      cwd: env.HOME,
      env: { ...env, NO_OPEN_BROWSER: "1" },
      timeoutMs: 3_000,
    }).catch(() => undefined);
    const combined = `${result?.stdout ?? ""}\n${result?.stderr ?? ""}`;
    if (/\bnot\s+logged\s+in\b/i.test(combined)) return { state: "logged-out" };
    const email = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/.exec(combined)?.[1];
    if (result && result.code === 0 && !result.timedOut && /\blogged\s+in\b/i.test(combined)) {
      return { state: "logged-in", ...(email ? { accountLabel: email } : {}) };
    }
    return { state: "unknown" };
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
    const version = result.code === 0 ? parseCursorCliVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    if (!isSupportedCursorCliVersion(version)) {
      return {
        ...base,
        configDir: nativeCursorDir(),
        version,
        available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange,
      };
    }
    const acp = await runProcess(target, ["acp", "--help"], { timeoutMs: 4_000 });
    const acpText = `${acp.stdout}\n${acp.stderr}`;
    if (acp.timedOut) {
      return { ...base, configDir: nativeCursorDir(), version, available: false, reason: "ACP_PROBE_TIMEOUT" };
    }
    if (acp.code !== 0 || !/\b(?:cursor|acp|Agent Client Protocol)\b/i.test(acpText)) {
      return { ...base, configDir: nativeCursorDir(), version, available: false, reason: "ACP_UNSUPPORTED" };
    }
    return { ...base, configDir: nativeCursorDir(), version, available: true };
  }

  async listModels({ entryPath, environment, timeoutMs = 5_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const env = cursorEnv(environment);
    const result = await runProcess(resolve(entryPath), ["models"], { cwd: env.HOME, env, timeoutMs });
    if (result.code !== 0 || result.timedOut) throw unavailable("Cursor Agent CLI could not list models.");
    return { models: parseCursorModels(result.stdout), source: "cli" };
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
    const env = cursorEnv(options.environment);
    const args = ["acp"];
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const env = cursorEnv(options.environment);
    const args: string[] = [];
    if (options.nativeSessionId) args.push("--resume", options.nativeSessionId);
    if (options.model?.trim()) args.push("--model", options.model.trim());
    if (options.permissionMode === "read-only") args.push("--mode", "plan");
    if (options.permissionMode === "full-access") args.push("--yolo");
    const cleanup = await prepareTuiMcpProfile(prepareOptions, join(env.HOME, ".cursor", "mcp.json"),
      "mcpServers");
    return prepareStandardCliTuiLaunch({ prepareOptions, env, args, skillMountDir: join(env.HOME, ".cursor", "skills"),
      cleanups: cleanup ? [cleanup] : [] });
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const cleanup = await mountHarnessSkills(join(plan.env.HOME, ".cursor", "skills"), options.skills);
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

export function createCursorCliAdapter(): CursorCliAdapter {
  return new CursorCliAdapter();
}

export const cursorCliAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.cursor-cli",
    name: "Cursor Agent CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Cursor Agent CLI (cursor-agent / agent) via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.session.fileSize", "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createCursorCliAdapter(), context);
  },
};

export default cursorCliAdapterPlugin;
