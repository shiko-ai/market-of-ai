import { readFile } from "node:fs/promises";
import { mcpStdioWithWorkdir, prepareTuiMcpProfile, tuiMcpUnsupported } from "@shiko-ai/cli-tui-core";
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
  type HarnessNativeAssets,
  type HarnessNativeSessionSummary,
  type HarnessReadHistoryOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTuiPrepareOptions,
  type NativeMcpAsset,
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

export const GOOSE_CLI_TARGET_ID = "goose-cli" as const;

const DISPLAY_NAME = "Goose CLI";
const BINARIES = ["goose"];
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
  identityLogin: false,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: ["openai-chat", "anthropic-messages"],
});

export function parseGooseVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|qwen|trae|kimi|zcode|gemini|copilot)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedGooseVersion(version: string): boolean {
  const [major] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && major >= 1;
}

function nativeGooseConfigDir(): string {
  const override = process.env.GOOSE_CONFIG_DIR?.trim();
  if (override) return resolve(override);
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return xdg ? join(resolve(xdg), "goose") : join(homedir(), ".config", "goose");
}

function gooseEnv(environment?: HarnessEnvironmentSpec): Record<string, string> {
  const home = resolve(environment?.homeDir ?? environment?.env?.HOME ?? homedir());
  const configRoot = resolve(
    environment?.env?.GOOSE_CONFIG_DIR ||
    environment?.configDir ||
    (home === homedir() ? nativeGooseConfigDir() : join(home, ".config", "goose")),
  );
  const xdgConfig = environment?.env?.XDG_CONFIG_HOME ?? resolve(configRoot, "..");
  const xdgData = environment?.env?.XDG_DATA_HOME ?? (environment?.dataDir ? resolve(environment.dataDir) : join(home, ".local", "share"));
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: home,
    GOOSE_CONFIG_DIR: configRoot,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

/** Lightweight read-only parser for Goose `config.yaml` top-level `extensions:` entries. */
export function parseGooseYamlExtensions(raw: string, sourcePath: string): NativeMcpAsset[] {
  const lines = raw.split(/\r?\n/);
  const mcps: NativeMcpAsset[] = [];
  let inExtensions = false;
  let currentName: string | undefined;
  let currentConfig: Record<string, unknown> = {};
  let disabled = false;

  const flush = () => {
    if (currentName && !/^shiko-/i.test(currentName) && !disabled && currentConfig.type !== "builtin") {
      mcps.push({ name: currentName, sourcePath, config: currentConfig });
    }
    currentName = undefined;
    currentConfig = {};
    disabled = false;
  };

  for (const line of lines) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    if (/^extensions:\s*$/.test(line)) {
      inExtensions = true;
      continue;
    }
    if (!inExtensions) continue;
    if (/^\S/.test(line)) {
      flush();
      inExtensions = false;
      continue;
    }
    const extHeader = /^ {2}([A-Za-z0-9._-]+):\s*$/.exec(line);
    if (extHeader) {
      flush();
      currentName = extHeader[1];
      continue;
    }
    const prop = /^ {4}([A-Za-z0-9_]+):\s*(.+?)\s*$/.exec(line);
    if (prop && currentName) {
      const key = prop[1];
      const val = prop[2].replace(/^['"]|['"]$/g, "");
      if (key === "enabled" && val === "false") disabled = true;
      else currentConfig[key] = val;
    }
  }
  flush();
  return mcps;
}

export class GooseCliAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = GOOSE_CLI_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  async discoverNativeAssets(): Promise<HarnessNativeAssets> {
    const configDir = nativeGooseConfigDir();
    const base = await discoverStandardNativeAssets({
      skillDirs: [join(configDir, "skills"), join(homedir(), ".agents", "skills")],
    });
    const configFile = join(configDir, "config.yaml");
    const raw = await readFile(configFile, "utf8").catch(() => undefined);
    const mcps = raw ? parseGooseYamlExtensions(raw, configFile) : [];
    return { ...base, mcps: [...base.mcps, ...mcps] };
  }

  async resolveLocation({ harnessDir, identityProfileDir }: HarnessLocationOptions) {
    const nativeDir = nativeGooseConfigDir();
    const isolated = Boolean(identityProfileDir || harnessDir);
    const base = resolve(identityProfileDir ?? harnessDir ?? nativeDir);
    const configDir = isolated ? join(base, "goose") : nativeDir;
    const dataDir = isolated ? join(base, "data") : undefined;
    const tempDir = isolated ? join(base, "tmp") : undefined;
    return {
      nativeDir,
      environment: {
        homeDir: homedir(),
        configDir,
        ...(dataDir ? { dataDir } : {}),
        ...(tempDir ? { tempDir } : {}),
        env: {
          HOME: homedir(),
          GOOSE_CONFIG_DIR: configDir,
          ...(isolated ? { XDG_CONFIG_HOME: base, XDG_DATA_HOME: dataDir! } : {}),
          ...(tempDir ? { TMPDIR: tempDir } : {}),
        },
      },
    };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (
      environment?.env?.OPENAI_API_KEY?.trim() ||
      environment?.env?.ANTHROPIC_API_KEY?.trim() ||
      environment?.env?.GOOGLE_API_KEY?.trim()
    ) {
      return { state: "logged-in" };
    }
    const configDir = environment?.env?.GOOSE_CONFIG_DIR ?? environment?.configDir;
    if (!configDir) return { state: "unknown" };
    const raw = await readFile(join(resolve(configDir), "config.yaml"), "utf8").catch(() => undefined);
    if (!raw) return { state: "logged-out" };
    return /^\s*GOOSE_PROVIDER:/m.test(raw) ? { state: "logged-in" } : { state: "logged-out" };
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
    const version = result.code === 0 ? parseGooseVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    if (!isSupportedGooseVersion(version)) {
      return {
        ...base,
        configDir: nativeGooseConfigDir(),
        version,
        available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange,
      };
    }
    const acp = await runProcess(target, ["acp", "--help"], { timeoutMs: 4_000 });
    const acpText = `${acp.stdout}\n${acp.stderr}`;
    if (acp.timedOut) {
      return { ...base, configDir: nativeGooseConfigDir(), version, available: false, reason: "ACP_PROBE_TIMEOUT" };
    }
    if (acp.code !== 0 || !/\b(?:acp|goose|with-builtin)\b/i.test(acpText)) {
      return { ...base, configDir: nativeGooseConfigDir(), version, available: false, reason: "ACP_UNSUPPORTED" };
    }
    return { ...base, configDir: nativeGooseConfigDir(), version, available: true };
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
    const env = gooseEnv(options.environment);
    const model =
      options.model?.trim() ||
      options.modelEndpoint?.defaultModelId?.trim() ||
      options.modelEndpoint?.models?.[0]?.id?.trim();
    const endpoint = options.modelEndpoint;

    if (endpoint) {
      const protocol = endpoint.protocol ?? "openai-chat";
      if (protocol === "anthropic-messages") {
        env.GOOSE_PROVIDER = "anthropic";
        env.ANTHROPIC_API_KEY = endpoint.apiKey;
        // Goose Anthropic provider appends /v1/messages to ANTHROPIC_HOST; strip trailing /v1.
        env.ANTHROPIC_HOST = gatewayBaseUrl(endpoint.baseUrl, false);
      } else {
        env.GOOSE_PROVIDER = "openai";
        env.OPENAI_API_KEY = endpoint.apiKey;
        env.OPENAI_BASE_URL = gatewayBaseUrl(endpoint.baseUrl, true);
        delete env.OPENAI_HOST;
      }
      if (model) env.GOOSE_MODEL = model;
    } else if (model) {
      env.GOOSE_MODEL = model;
    }

    return { command: resolve(options.entryPath), args: ["acp"], cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const { env } = await this.prepareLaunch(options);
    const args = ["session"];
    if (options.nativeSessionId) args.push("--resume", "--session-id", options.nativeSessionId);
    const permission = options.permissionMode ?? "inherit";
    const mode = { inherit: undefined, "read-only": "chat", edits: "smart_approve", "full-access": "auto" }[permission];
    if (mode) env.GOOSE_MODE = mode;
    const settingsDir = env.GOOSE_PATH_ROOT
      ? join(env.GOOSE_PATH_ROOT, "config")
      : process.platform === "win32" ? (env.APPDATA && join(env.APPDATA, "Block", "goose", "config"))
      : join(env.XDG_CONFIG_HOME, "goose");
    if (!settingsDir && options.mcpServers?.length) throw tuiMcpUnsupported();
    const cleanup = settingsDir ? await prepareTuiMcpProfile(prepareOptions, join(settingsDir, "config.yaml"), "extensions",
      options.environment?.env?.GOOSE_PATH_ROOT ?? options.environment?.env?.XDG_CONFIG_HOME,
      servers => Object.fromEntries(Object.entries(servers).map(([name, server]) => {
        if (server.type === "stdio") {
          const { command, args, env } = mcpStdioWithWorkdir(server, options.cwd);
          return [name, { name, enabled: true, type: "stdio", cmd: command, args, envs: env }];
        }
        if (server.type === "sse") throw tuiMcpUnsupported();
        return [name, { name, enabled: true, type: "streamable_http", uri: server.url, headers: server.headers }];
      })), "yaml") : undefined;
    return prepareStandardCliTuiLaunch({ prepareOptions, env, args, skillMountDir: join(env.GOOSE_CONFIG_DIR, "skills"),
      cleanups: cleanup ? [cleanup] : [] });
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const cleanup = await mountHarnessSkills(join(plan.env.GOOSE_CONFIG_DIR, "skills"), options.skills);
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

export function createGooseCliAdapter(): GooseCliAdapter {
  return new GooseCliAdapter();
}

export const gooseCliAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.goose-cli",
    name: "Goose CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Block open-source Goose CLI (goose) via ACP stdio with OpenAI/Anthropic gateway support.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.session.fileSize", "adapter.tui.prepare", "adapter.tui.cleanup"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createGooseCliAdapter(), context);
  },
};

export default gooseCliAdapterPlugin;
