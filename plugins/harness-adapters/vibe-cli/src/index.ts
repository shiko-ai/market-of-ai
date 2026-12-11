import { mcpStdioWithWorkdir, prepareTuiMcpProfile, tuiMcpUnsupported } from "@shiko-ai/cli-tui-core";
import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  failedPrecondition,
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
  reserveGatewayProfile,
  serveHarnessAdapter,
  composeTuiCleanups, prepareStandardCliTuiLaunch,
} from "@vortex-of-ai/ai-tide-core/adapter";
import { inspectVibeAuthDir, VibeAuthController } from "./auth.js";

export const VIBE_CLI_TARGET_ID = "vibe-cli" as const;

const DISPLAY_NAME = "Mistral Vibe CLI";
const NATIVE_DIR = join(homedir(), ".vibe");
const PROFILE_ENV = "VIBE_HOME";
const SHIKO_PROFILE = "shiko-profile";
const GATEWAY_KEY_ENV = "SHIKO_VIBE_GATEWAY_KEY";
const SHIKO_TOML_HEADER = "# Managed by Shiko for Mistral Vibe gateway sessions";
const BINARIES = ["vibe", "vibe-acp"];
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

export function parseVibeVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|qwen|trae|kimi|zcode|gemini|copilot)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedVibeVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 1);
}

/** Lightweight read-only parser for Mistral Vibe `config.toml` `[[mcp_servers]]` blocks. */
export function parseVibeTomlMcps(raw: string, sourcePath: string): NativeMcpAsset[] {
  const mcps: NativeMcpAsset[] = [];
  let inServer = false;
  let current: Record<string, string> = {};

  const flush = () => {
    const name = current.name?.trim();
    if (name && !/^shiko-/i.test(name)) {
      const { name: _name, ...config } = current;
      mcps.push({ name, sourcePath, config });
    }
    current = {};
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line === "[[mcp_servers]]") {
      if (inServer) flush();
      inServer = true;
      continue;
    }
    if (line.startsWith("[")) {
      if (inServer) flush();
      inServer = false;
      continue;
    }
    if (!inServer) continue;
    const match = /^([A-Za-z0-9_]+)\s*=\s*["']([^"']*)["']/.exec(line);
    if (match) current[match[1]] = match[2];
  }
  if (inServer) flush();
  return mcps;
}

function nativeProfileDir(): string {
  return resolve(process.env[PROFILE_ENV]?.trim() || NATIVE_DIR);
}

function vibeEnv(environment?: HarnessEnvironmentSpec, gateway?: boolean): Record<string, string> {
  const home = environment?.env?.HOME ?? environment?.homeDir ?? homedir();
  let profileDir = resolve(
    environment?.env?.[PROFILE_ENV] ||
    environment?.configDir ||
    environment?.dataDir ||
    (home === homedir() ? nativeProfileDir() : join(home, ".vibe")),
  );
  if (gateway && basename(profileDir) !== SHIKO_PROFILE) profileDir = join(profileDir, SHIKO_PROFILE);
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: home,
    [PROFILE_ENV]: profileDir,
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

async function resolveAcpBinary(entryPath: string): Promise<string> {
  const target = resolve(entryPath);
  if (basename(target).startsWith("vibe-acp")) return target;
  const sibling = join(dirname(target), process.platform === "win32" ? "vibe-acp.exe" : "vibe-acp");
  if (await isExecutableFile(sibling)) return sibling;
  return target;
}

async function writeVibeGatewayConfig(
  profileDir: string,
  endpoint: NonNullable<HarnessSessionOptions["modelEndpoint"]>,
  model: string,
): Promise<string> {
  const configPath = join(profileDir, "config.toml");
  const existing = await lstat(configPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (existing && (!existing.isFile() || !(await readFile(configPath, "utf8")).startsWith(SHIKO_TOML_HEADER + "\n"))) {
    throw failedPrecondition("Mistral Vibe gateway profile already contains a user config.toml.");
  }
  const protocol = endpoint.protocol ?? "openai-chat";
  const isAnthropic = protocol === "anthropic-messages";
  const apiBase = gatewayBaseUrl(endpoint.baseUrl, !isAnthropic);
  const tomlString = (value: string) => JSON.stringify(value).replace(/\u007f/g, "\\u007f");
  const body = [
    SHIKO_TOML_HEADER,
    'active_model = "shiko_gateway"',
    "enable_telemetry = false",
    "",
    "[[providers]]",
    'name = "shiko"',
    `api_base = ${tomlString(apiBase)}`,
    `api_key_env_var = "${GATEWAY_KEY_ENV}"`,
    `api_style = "${isAnthropic ? "anthropic" : "openai"}"`,
    'backend = "generic"',
    "",
    "[[models]]",
    `name = ${tomlString(model)}`,
    'provider = "shiko"',
    'alias = "shiko_gateway"',
    "",
  ].join("\n");
  const tmp = join(profileDir, `.shiko-vibe-${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, body, { flag: "wx", mode: 0o600 });
    await rename(tmp, configPath);
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
  return configPath;
}

async function prepareSessionResources(options: HarnessSessionOptions, env: Record<string, string>) {
  const endpoint = options.modelEndpoint;
  const profile = env[PROFILE_ENV];
  const release = endpoint ? await reserveGatewayProfile(profile) : undefined;
  const cleanups: (() => Promise<void>)[] = [];
  const cleanup = composeTuiCleanups([async () => {
    try { await composeTuiCleanups(cleanups)?.(); } finally { release?.(); }
  }])!;
  try {
    if (endpoint) {
      const model = options.model?.trim() || endpoint.defaultModelId?.trim() || endpoint.models?.[0]?.id?.trim();
      if (!model) throw failedPrecondition("Select a Mistral Vibe gateway model.");
      const config = await writeVibeGatewayConfig(profile, endpoint, model);
      cleanups.push(() => rm(config, { force: true }));
      env[GATEWAY_KEY_ENV] = endpoint.apiKey;
    }
    if (options.skills?.length) cleanups.push(await mountHarnessSkills(join(profile, "skills"), options.skills));
    return release || cleanups.length ? cleanup : undefined;
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}

export class VibeCliAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = VIBE_CLI_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  private readonly auth = new VibeAuthController(
    VIBE_CLI_TARGET_ID,
    nativeProfileDir,
    (environment) => vibeEnv(environment),
  );

  authStart = (options: Parameters<VibeAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<VibeAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<VibeAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<VibeAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  async discoverNativeAssets(): Promise<HarnessNativeAssets> {
    const nativeDir = nativeProfileDir();
    const base = await discoverStandardNativeAssets({
      skillDirs: [join(nativeDir, "skills"), join(homedir(), ".agents", "skills")],
    });
    const configFile = join(nativeDir, "config.toml");
    const raw = await readFile(configFile, "utf8").catch(() => undefined);
    const mcps = raw ? parseVibeTomlMcps(raw, configFile) : [];
    return { ...base, mcps: [...base.mcps, ...mcps] };
  }

  async resolveLocation({ harnessDir, identityProfileDir, isolatedConfig }: HarnessLocationOptions) {
    const nativeDir = nativeProfileDir();
    const isolated = Boolean(identityProfileDir || harnessDir);
    const base = resolve(identityProfileDir ?? harnessDir ?? nativeDir);
    const configDir = isolatedConfig ? join(base, SHIKO_PROFILE) : base;
    const tempDir = isolated ? join(base, "tmp") : undefined;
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
    if (environment?.env?.MISTRAL_API_KEY?.trim()) return { state: "logged-in" };
    const dir = environment?.env?.[PROFILE_ENV] ?? environment?.configDir ?? environment?.dataDir;
    if (!dir) return { state: "unknown" };
    const inspected = await inspectVibeAuthDir(dir);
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
    const acpBin = await resolveAcpBinary(target);
    const result = await runProcess(target, ["--version"], { timeoutMs: 4_000 });
    const version = result.code === 0 ? parseVibeVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    if (!isSupportedVibeVersion(version)) {
      return {
        ...base,
        configDir: nativeProfileDir(),
        version,
        available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange,
      };
    }
    const help = await runProcess(acpBin, ["--help"], { timeoutMs: 4_000 });
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (help.timedOut) {
      return { ...base, configDir: nativeProfileDir(), version, available: false, reason: "ACP_PROBE_TIMEOUT" };
    }
    if (help.code !== 0 || !/\b(?:vibe|acp|mistral)\b/i.test(helpText)) {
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
    const env = vibeEnv(options.environment, Boolean(options.modelEndpoint));
    const command = await resolveAcpBinary(options.entryPath);
    return { command, args: [], cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const entry = await realpath(options.entryPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return options.entryPath;
      throw error;
    });
    if ([options.entryPath, entry].some(path => basename(path).toLowerCase().startsWith("vibe-acp")))
      throw failedPrecondition("Select the interactive vibe executable instead of vibe-acp.");
    const env = vibeEnv(options.environment, Boolean(options.modelEndpoint));
    const args = options.nativeSessionId ? ["--resume", options.nativeSessionId] : [];
    if (!options.modelEndpoint && options.model?.trim()) env.VIBE_ACTIVE_MODEL = options.model.trim();
    const prepared = await prepareStandardCliTuiLaunch({ prepareOptions, env, args });
    const cleanup = await prepareSessionResources(options, prepared.env);
    try {
      const mcp = await prepareTuiMcpProfile(prepareOptions, join(prepared.env[PROFILE_ENV], "config.toml"), "mcp_servers",
        options.environment?.env?.[PROFILE_ENV], servers => Object.entries(servers).map(([name, server]) => {
          if (server.type === "sse") throw tuiMcpUnsupported();
          if (server.type === "stdio") {
            const { command, args, env } = mcpStdioWithWorkdir(server, options.cwd);
            return { name, transport: "stdio", command, args, env };
          }
          return { name, transport: "http", url: server.url, headers: server.headers };
        }), "toml");
      if (!mcp && !cleanup) return prepared;
      return { ...prepared, cleanup: composeTuiCleanups([async () => {
        try { await mcp?.(); } finally { await cleanup?.(); }
      }]) };
    } catch (error) {
      await cleanup?.().catch(() => undefined);
      throw error;
    }
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const cleanup = await prepareSessionResources(options, plan.env);
    const connection = await connectAcpStdio(plan, { label: this.displayName, timeoutMs: options.timeoutMs ?? 20_000, onStop: cleanup })
      .catch(async error => { await cleanup?.().catch(() => undefined); throw error; });
    try {
      const { [GATEWAY_KEY_ENV]: _gatewayKey, ...mcpEnv } = plan.env;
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

export function createVibeCliAdapter(): VibeCliAdapter {
  return new VibeCliAdapter();
}

export const vibeCliAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.vibe-cli",
    name: "Mistral Vibe CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Mistral Vibe CLI (vibe / vibe-acp) via ACP stdio with OpenAI/Anthropic gateway support.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.session.fileSize", "adapter.tui.prepare", "adapter.tui.cleanup"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createVibeCliAdapter(), context);
  },
};

export default vibeCliAdapterPlugin;
