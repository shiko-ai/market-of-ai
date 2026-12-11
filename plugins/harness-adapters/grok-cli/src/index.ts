import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { prepareTuiMcpProfile } from "@shiko-ai/cli-tui-core";
import { createRequire } from "node:module";
import { readUsage } from "./usage.js";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  failedPrecondition,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessHistoryResult,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessLocationOptions,
  type GatewayProtocol,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessListNativeSessionsOptions,
  type HarnessLoginStatus,
  type HarnessEnvironmentSpec,
  type HarnessNativeSessionSummary,
  type HarnessReadHistoryOptions,
  type HarnessReadQuotaOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTuiPrepareOptions,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, ensureDir, findPathExecutables, isExecutableFile, runProcess } from "@vortex-of-ai/ai-tide-core";
import {
  discoverStandardNativeAssets, gatewayBaseUrl, manualQuotaReader, mountHarnessSkills, reserveGatewayProfile, adapterMethods, commonCliExtraDirs, connectAcpStdio, isConfiguredAcpMcpPermission, listAcpNativeSessions,
  openAcpSession, readAcpHistory, serveHarnessAdapter,
  composeTuiCleanups, prepareStandardCliTuiLaunch,
} from "@vortex-of-ai/ai-tide-core/adapter";
import { GrokAuthController } from "./auth.js";
import { parseGrokQuota } from "./quota.js";

export const GROK_TARGET_ID = "grok-cli" as const;

const DISPLAY_NAME = "Grok Build (CLI)";
const NATIVE_DIR = join(homedir(), ".grok");
const SHIKO_PROFILE = "shiko-profile";
const PROFILE_ENV = "GROK_HOME";
const BINARIES = ["grok"];
const CLI_VERSION_RANGE = ">=0.1.0";
const ACP_ARGS = ["agent", "stdio"];
const AUTH_METHODS: string[] = ["xai.api_key", "cached_token"];
const AUTH_ENV = "XAI_API_KEY";

const CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  openTui: true,
  tuiResume: true,
  releaseTier: "ga",
  quotaMode: "manual-online",
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  history: true,
  mcp: true,
  skills: true,
  skillInjection: "native-directory",
  modelOverride: true,
  reasoningEfforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  isolatedProfile: true,
  identityLogin: true,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
});

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parseGrokVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|trae|kimi|zcode|GitHub Copilot CLI)\b/i.test(output)) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedGrokVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 1);
}

async function hasCustomModelConfig(dir: string): Promise<boolean> {
  const text = await readFile(join(dir, "config.toml"), "utf8").catch(() => "");
  return /^\s*\[model\.[^\]]+\]/m.test(text);
}

async function authenticate(connection: Awaited<ReturnType<typeof connectAcpStdio>>, apiKey?: string, profileDir?: string) {
  const methods = (connection.authMethods ?? []).flatMap((entry) => {
    const row = asRecord(entry);
    const id = asString(row?.id);
    return id ? [id] : [];
  });
  if (!methods.length) return;
  const preferred = apiKey?.trim() ? "xai.api_key" : "cached_token";
  const methodId = methods.includes(preferred) ? preferred : methods.find((id) => AUTH_METHODS.includes(id)) ?? methods[0];
  try {
    await connection.peer.call("authenticate", { methodId, _meta: { headless: true } }, 20_000);
  } catch {
    if (profileDir && await hasCustomModelConfig(profileDir)) return;
    throw unavailable("Grok authentication failed. Run `grok login` or set XAI_API_KEY.");
  }
}

const MODEL_KEY = "SHIKO_GROK_GATEWAY_KEY";
const MODEL_ALIAS = "shiko_gateway";
const SHIKO_CONFIG = "# Managed by Shiko for gateway sessions";
const wireApi: Record<GatewayProtocol, string> = {
  "openai-chat": "chat_completions", "openai-responses": "responses", "anthropic-messages": "messages",
};

async function configureGateway(dir: string, endpoint: NonNullable<HarnessSessionOptions["modelEndpoint"]>, model: string) {
  const config = join(dir, "config.toml");
  const current = await lstat(config).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  if (current && (!current.isFile() || !(await readFile(config, "utf8")).startsWith(SHIKO_CONFIG + "\n")))
    throw failedPrecondition("Grok gateway profile already contains a user configuration.");
  const url = gatewayBaseUrl(endpoint.baseUrl, true);
  const tomlString = (value: string) => JSON.stringify(value).replace(/\u007f/g, "\\u007f");
  const body = [
    SHIKO_CONFIG, "[models]", 'default = "shiko_gateway"', "", "[model.shiko_gateway]",
    `model = ${tomlString(model)}`, `base_url = ${tomlString(url)}`,
    `env_key = "${MODEL_KEY}"`, `api_backend = "${wireApi[endpoint.protocol ?? "openai-chat"]}"`, "",
  ].join("\n");
  const tmp = join(dir, `.shiko-grok-${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, body, { flag: "wx", mode: 0o600 });
    await rename(tmp, config);
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

function nativeProfileDir() {
  return resolve(process.env[PROFILE_ENV]?.trim() || NATIVE_DIR);
}

function profileEnv(environment?: HarnessSessionOptions["environment"], gateway?: boolean) {
  const home = environment?.env?.HOME ?? environment?.homeDir ?? homedir();
  const nativeDir = nativeProfileDir();
  let profileDir = resolve(environment?.env?.[PROFILE_ENV] || environment?.configDir || environment?.dataDir ||
    (home === homedir() ? nativeDir : join(home, ".grok")));
  if (gateway && basename(profileDir) !== SHIKO_PROFILE) profileDir = join(profileDir, SHIKO_PROFILE);
  return buildIsolatedEnv(process.env, {
    ...environment?.env, HOME: home, [PROFILE_ENV]: profileDir,
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

async function useShortGrokSocket(plan: Pick<HarnessLaunchPlan, "env">) {
  if (process.platform === "win32") return async () => {};
  // macOS Unix sockets allow shorter paths than nested Shiko member profiles.
  const dir = await mkdtemp(join(tmpdir(), "shiko-grok-"));
  plan.env.GROK_AGENT_HOST_SOCKET = join(dir, "grok.sock");
  return () => rm(dir, { recursive: true, force: true });
}

async function prepareSessionResources(options: HarnessSessionOptions, env: Record<string, string>, shortSocket = true) {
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
      if (!model) throw failedPrecondition("Select a Grok gateway model.");
      await configureGateway(profile, endpoint, model);
      env[MODEL_KEY] = endpoint.apiKey;
    }
    if (options.skills?.length) cleanups.push(await mountHarnessSkills(join(profile, "skills"), options.skills));
    if (shortSocket) cleanups.push(await useShortGrokSocket({ env }));
    return release || cleanups.length ? cleanup : undefined;
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}

export class GrokAdapter implements HarnessAdapter {
  private readonly auth = new GrokAuthController(GROK_TARGET_ID, nativeProfileDir, (environment) => profileEnv(environment));
  private readonly readManualQuota = manualQuotaReader(["usage", "--json"], parseGrokQuota,
    (command, args, options) => runProcess(command, args, options));

  readQuotaOffline(options: HarnessReadQuotaOptions = {}) {
    const { environment, extraDirs } = options;
    const profile = environment?.env?.[PROFILE_ENV] ?? environment?.configDir ?? environment?.dataDir
      ?? (extraDirs?.length === 1 ? extraDirs[0] : undefined) ?? (extraDirs?.length ? undefined : nativeProfileDir());
    if (!profile) return Promise.resolve(null);
    const env = profileEnv(environment ?? { configDir: profile });
    return this.readManualQuota(options, resolve(profile), env, null);
  }

  authStart = (options: Parameters<GrokAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<GrokAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<GrokAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<GrokAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  readUsage(options?: Parameters<typeof readUsage>[2]) {
    return readUsage(this.targetId, nativeProfileDir(), options);
  }
  discoverNativeAssets() {
    const nativeDir = nativeProfileDir();
    return discoverStandardNativeAssets({
      skillDirs: [join(nativeDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(nativeDir, "mcp.json")],
    });
  }
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = GROK_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  async resolveLocation({ harnessDir, identityProfileDir, isolatedConfig }: HarnessLocationOptions) {
    const nativeDir = nativeProfileDir();
    const base = identityProfileDir ?? harnessDir ?? nativeDir;
    const configDir = isolatedConfig ? join(base, SHIKO_PROFILE) : base;
    const isolated = Boolean(identityProfileDir || harnessDir);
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

  async loginStatus({ installation, environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (environment?.env?.[AUTH_ENV]?.trim()) return { state: "logged-in" };
    if (!installation?.entryPath) return { state: "unknown" };
    const env = profileEnv(environment);
    const result = await runProcess(resolve(installation.entryPath), ["whoami", "--format", "json"], {
      cwd: env.HOME,
      env,
      timeoutMs: 5_000,
    }).catch(() => undefined);
    if (!result || result.timedOut) return { state: "unknown" };
    try {
      const start = result.stdout.indexOf("{");
      const parsed = start >= 0 ? asRecord(JSON.parse(result.stdout.slice(start))) : null;
      if (parsed) {
        const authenticated = parsed.isAuthenticated === true || parsed.status === "authenticated";
        if (authenticated) {
          const accountLabel = asString(parsed.email) ?? asString(parsed.username) ?? asString(parsed.firstName) ?? asString(parsed.userId) ?? undefined;
          return { state: "logged-in", ...(accountLabel ? { accountLabel } : {}) };
        }
        if (parsed.isAuthenticated === false || parsed.status === "unauthenticated") {
          return { state: "logged-out" };
        }
      }
    } catch {
      // Fall through to unknown if whoami output is not JSON.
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
    if (!(await isExecutableFile(target))) return { ...base, version: null, available: false, reason: "ENTRY_NOT_EXECUTABLE" };
    const result = await runProcess(target, ["--version"], { timeoutMs: 4_000 });
    const version = result.code === 0 ? parseGrokVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return { ...base, version: null, available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED" };
    }
    if (!isSupportedGrokVersion(version)) {
      return { ...base, configDir: nativeProfileDir(), version, available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange };
    }
    const acp = await runProcess(target, ["agent", "stdio", "--help"], { timeoutMs: 4_000 });
    const acpText = `${acp.stdout}\n${acp.stderr}`;
    if (acp.timedOut) return { ...base, configDir: nativeProfileDir(), version, available: false, reason: "ACP_PROBE_TIMEOUT" };
    if (acp.code !== 0 || !/\b(?:stdio|agent)\b/i.test(acpText)) {
      return { ...base, configDir: nativeProfileDir(), version, available: false, reason: "ACP_UNSUPPORTED" };
    }
    return { ...base, configDir: nativeProfileDir(), version, available: true };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    for (const dir of new Set([options.environment?.homeDir, options.environment?.configDir,
      options.environment?.dataDir, options.environment?.tempDir])) {
      if (dir) await ensureDir(dir);
    }
    const args = [...ACP_ARGS];
    const endpoint = options.modelEndpoint;
    const env = profileEnv(options.environment, Boolean(endpoint));
    const model = endpoint ? MODEL_ALIAS : options.model?.trim();
    if (model) args.splice(args.indexOf("stdio"), 0, "--model", model);
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async listModels({ entryPath, environment, timeoutMs = 5_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const env = profileEnv(environment);
    const result = await runProcess(resolve(entryPath), ["models"], { cwd: env.HOME, env, timeoutMs });
    if (result.code !== 0 || result.timedOut) throw unavailable("Grok could not list models.");
    const unauthenticated = /\bnot authenticated\b/i.test(result.stdout + "\n" + result.stderr);
    const catalog = result.stdout.split(/^Available models:\s*$/m)[1] ?? "";
    const models = catalog.split(/\r?\n/).flatMap(line => {
      const entry = /^\s+[-*]\s+(\S+)(?:\s+\(default\))?\s*$/.exec(line);
      return entry && !(unauthenticated && entry[1] === "default") ? [{ id: entry[1] }] : [];
    });
    return { models, source: "cli" };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const env = profileEnv(options.environment, Boolean(options.modelEndpoint));
    const model = options.modelEndpoint ? MODEL_ALIAS : options.model?.trim();
    const args = model ? ["--model", model] : [];
    if (options.nativeSessionId) args.push("--resume", options.nativeSessionId);
    const prepared = await prepareStandardCliTuiLaunch({ prepareOptions, env, args });
    const cleanup = await prepareSessionResources(options, prepared.env, !prepareOptions.sandboxTempRoot);
    try {
      const mcp = await prepareTuiMcpProfile(prepareOptions, join(prepared.env[PROFILE_ENV], "config.toml"), "mcp_servers",
        options.environment?.env?.[PROFILE_ENV], servers => Object.fromEntries(Object.entries(servers).map(([name, { type, ...server }]) => [
          name, { ...server, ...(type === "sse" && { transport: "sse" }) },
        ])), "toml");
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
    const profile = plan.env[PROFILE_ENV];
    const cleanup = await prepareSessionResources(options, plan.env);
    const connection = await connectAcpStdio(plan, { label: this.displayName, timeoutMs: options.timeoutMs ?? 20_000, onStop: cleanup })
      .catch(async error => { await cleanup?.().catch(() => undefined); throw error; });
    try {
      if (!options.modelEndpoint) await authenticate(connection, plan.env[AUTH_ENV], profile);
      const { [MODEL_KEY]: _gatewayKey, ...mcpEnv } = plan.env;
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
        model: options.model && !options.modelEndpoint ? { model: options.model } : undefined,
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
    const plan = await this.prepareLaunch({ entryPath: options.entryPath, cwd: options.cwd ?? homedir(),
      action: "resume", environment: options.environment });
    const cleanup = await useShortGrokSocket(plan);
    try { return await readAcpHistory(plan, { ...options, label: this.displayName }); }
    finally { await cleanup(); }
  }

  async listNativeSessions(options: HarnessListNativeSessionsOptions): Promise<HarnessNativeSessionSummary[]> {
    const plan = await this.prepareLaunch({ entryPath: options.entryPath, cwd: options.cwd ?? homedir(),
      action: "new", environment: options.environment });
    const cleanup = await useShortGrokSocket(plan);
    try {
      return await listAcpNativeSessions(plan, { ...options, label: this.displayName, targetId: this.targetId, filterCwdLocally: true });
    } finally { await cleanup(); }
  }
}

export function createGrokAdapter(): GrokAdapter {
  return new GrokAdapter();
}

export const grokAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.grok-cli",
    name: "Grok Build (CLI) Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for xAI Grok Build via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.session.fileSize", "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.quota.readOffline", "adapter.usage.read"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createGrokAdapter(), context);
  },
};

export default grokAdapterPlugin;
