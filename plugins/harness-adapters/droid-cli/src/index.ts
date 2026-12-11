import { prepareTuiMcpProfile } from "@shiko-ai/cli-tui-core";
import { lstat, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  failedPrecondition,
  type GatewayProtocol,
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
import {
  buildIsolatedEnv,
  ensureDir,
  findPathExecutables,
  isExecutableFile,
  runProcess,
  walkFiles,
  writeJsonAtomic,
} from "@vortex-of-ai/ai-tide-core";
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
import { DroidAuthController, inspectDroidAuthHome } from "./auth.js";

export const DROID_CLI_TARGET_ID = "droid-cli" as const;

const DISPLAY_NAME = "Factory Droid CLI";
const BINARIES = ["droid"];
const CLI_VERSION_RANGE = ">=0.1.0";
const SHIKO_PROFILE = "shiko-profile";
const GATEWAY_KEY_ENV = "SHIKO_DROID_GATEWAY_KEY";
const SHIKO_MARKER = "shiko-managed-droid-gateway";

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
  supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
});

export function parseDroidVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|qwen|trae|kimi|zcode|gemini|copilot)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedDroidVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 1);
}

function nativeFactoryDir(): string {
  return join(homedir(), ".factory");
}

function droidEnv(environment?: HarnessEnvironmentSpec, gateway?: boolean): Record<string, string> {
  let home = resolve(environment?.homeDir ?? environment?.env?.HOME ?? environment?.configDir ?? homedir());
  if (gateway && basename(home) !== SHIKO_PROFILE) home = join(home, SHIKO_PROFILE);
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: home,
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

function droidProviderFor(protocol: GatewayProtocol): { provider: string; baseUrlWithVersion: boolean } {
  if (protocol === "anthropic-messages") {
    return { provider: "anthropic", baseUrlWithVersion: false };
  }
  if (protocol === "openai-responses") {
    return { provider: "openai", baseUrlWithVersion: true };
  }
  return { provider: "generic-chat-completion-api", baseUrlWithVersion: true };
}

async function writeDroidGatewaySettings(
  profileHome: string,
  endpoint: NonNullable<HarnessSessionOptions["modelEndpoint"]>,
  model: string,
): Promise<string> {
  const factoryDir = join(profileHome, ".factory");
  await ensureDir(factoryDir);
  const settingsFile = join(factoryDir, "settings.json");
  const existing = await lstat(settingsFile).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (existing) {
    const raw = await readFile(settingsFile, "utf8").catch(() => "");
    if (!existing.isFile() || !raw.includes(SHIKO_MARKER)) {
      throw failedPrecondition("Droid gateway profile already contains a user settings.json.");
    }
  }
  const protocol = endpoint.protocol ?? "openai-chat";
  const { provider, baseUrlWithVersion } = droidProviderFor(protocol);
  const baseUrl = gatewayBaseUrl(endpoint.baseUrl, baseUrlWithVersion);
  await writeJsonAtomic(
    settingsFile,
    {
      _shikoMarker: SHIKO_MARKER,
      model,
      customModels: [
        {
          model,
          displayName: `Shiko Gateway (${model})`,
          baseUrl,
          apiKey: `\${${GATEWAY_KEY_ENV}}`,
          provider,
        },
      ],
    },
    { mode: 0o600 },
  );
  return settingsFile;
}

async function prepareSessionResources(options: HarnessSessionOptions, env: Record<string, string>) {
  const endpoint = options.modelEndpoint;
  const profile = env.HOME;
  const release = endpoint ? await reserveGatewayProfile(profile) : undefined;
  const cleanups: (() => Promise<void>)[] = [];
  const cleanup = composeTuiCleanups([async () => {
    try { await composeTuiCleanups(cleanups)?.(); } finally { release?.(); }
  }])!;
  try {
    if (endpoint) {
      const model = options.model?.trim() || endpoint.defaultModelId?.trim() || endpoint.models?.[0]?.id?.trim();
      if (!model) throw failedPrecondition("Select a Factory Droid gateway model.");
      const settings = await writeDroidGatewaySettings(profile, endpoint, model);
      cleanups.push(() => rm(settings, { force: true }));
      env[GATEWAY_KEY_ENV] = endpoint.apiKey;
    }
    if (options.skills?.length) cleanups.push(await mountHarnessSkills(join(profile, ".factory", "skills"), options.skills));
    return release || cleanups.length ? cleanup : undefined;
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}

export class DroidCliAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = DROID_CLI_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  private readonly auth = new DroidAuthController(
    DROID_CLI_TARGET_ID,
    () => homedir(),
    (environment) => droidEnv(environment),
  );

  authStart = (options: Parameters<DroidAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<DroidAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<DroidAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<DroidAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  discoverNativeAssets() {
    const dotDir = nativeFactoryDir();
    return discoverStandardNativeAssets({
      skillDirs: [join(dotDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(dotDir, "mcp.json")],
    });
  }

  async resolveLocation({ harnessDir, identityProfileDir, isolatedConfig }: HarnessLocationOptions) {
    const isolated = Boolean(identityProfileDir || harnessDir);
    const base = resolve(identityProfileDir ?? harnessDir ?? homedir());
    const homeDir = isolatedConfig ? join(base, SHIKO_PROFILE) : base;
    const tempDir = isolated ? join(base, "tmp") : undefined;
    return {
      nativeDir: nativeFactoryDir(),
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
    if (environment?.env?.FACTORY_API_KEY?.trim()) return { state: "logged-in" };
    const explicitHome = environment?.homeDir ?? environment?.env?.HOME ?? environment?.configDir;
    if (!explicitHome || resolve(explicitHome) === resolve(homedir())) return { state: "unknown" };
    const inspected = await inspectDroidAuthHome(explicitHome);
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
    const version = result.code === 0 ? parseDroidVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    if (!isSupportedDroidVersion(version)) {
      return {
        ...base,
        configDir: nativeFactoryDir(),
        version,
        available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange,
      };
    }
    const help = await runProcess(target, ["exec", "--help"], { timeoutMs: 4_000 });
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (help.timedOut) {
      return { ...base, configDir: nativeFactoryDir(), version, available: false, reason: "ACP_PROBE_TIMEOUT" };
    }
    if (help.code !== 0 || !/\b(?:output-format|acp|exec)\b/i.test(helpText)) {
      return { ...base, configDir: nativeFactoryDir(), version, available: false, reason: "ACP_UNSUPPORTED" };
    }
    return { ...base, configDir: nativeFactoryDir(), version, available: true };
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
    const env = droidEnv(options.environment, Boolean(options.modelEndpoint));
    const args = ["exec", "--output-format", "acp"];
    const model =
      options.model?.trim() ||
      options.modelEndpoint?.defaultModelId?.trim() ||
      options.modelEndpoint?.models?.[0]?.id?.trim();
    if (model) {
      args.push("--model", model);
    }
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const { env, args: launchArgs } = await this.prepareLaunch(options);
    const args = launchArgs.slice(3);
    if (options.nativeSessionId) args.push("--resume", options.nativeSessionId);
    const mcp = await prepareTuiMcpProfile(prepareOptions, join(env.HOME, ".factory", "mcp.json"));
    try {
      const prepared = await prepareStandardCliTuiLaunch({ prepareOptions, env, args });
      const cleanup = await prepareSessionResources(options, prepared.env);
      return { ...prepared, cleanup: composeTuiCleanups([...(mcp ? [mcp] : []), ...(cleanup ? [cleanup] : [])]) };
    } catch (error) {
      await mcp?.().catch(() => undefined);
      throw error;
    }
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const endpoint = options.modelEndpoint;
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
        locateFile: async id => {
          const paths = await walkFiles(join(plan.env.HOME, ".factory", "sessions"), ".jsonl");
          const matches = paths.filter(path => basename(path, ".jsonl") === id);
          return matches.length === 1 ? matches[0] : undefined;
        },
        rawMcpServers: options.mcpServers,
        mcpEnv,
        mcpExtraDirs: commonCliExtraDirs(),
        systemPrompt: options.systemPrompt,
        extraDirs: options.extraDirs,
        model: options.model?.trim() && !endpoint ? { model: options.model.trim() } : undefined,
        usingGateway: Boolean(endpoint),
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

export function createDroidCliAdapter(): DroidCliAdapter {
  return new DroidCliAdapter();
}

export const droidCliAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.droid-cli",
    name: "Factory Droid CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Factory Droid CLI (droid) via ACP stdio with BYOK customModels gateway support.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.session.fileSize"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createDroidCliAdapter(), context);
  },
};

export default droidCliAdapterPlugin;
