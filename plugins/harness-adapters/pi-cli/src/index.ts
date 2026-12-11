import { lstat, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  notSupported,
  failedPrecondition,
  unavailable,
  type GatewayProtocol,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessEnvironmentSpec,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessLocationOptions,
  type HarnessLoginStatus,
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
  writeJsonAtomic,
} from "@vortex-of-ai/ai-tide-core";
import {
  adapterMethods,
  commonCliExtraDirs,
  discoverStandardNativeAssets,
  gatewayBaseUrl,
  mountHarnessSkills,
  reserveGatewayProfile,
  serveHarnessAdapter,
  composeTuiCleanups, prepareStandardCliTuiLaunch,
} from "@vortex-of-ai/ai-tide-core/adapter";
import { inspectPiAuthDir, PiAuthController } from "./auth.js";
import { PiRpcSession } from "./rpc-session.js";
import { readUsage } from "./usage.js";

export const PI_CLI_TARGET_ID = "pi-cli" as const;

const DISPLAY_NAME = "Pi Coding Agent";
const NATIVE_DIR = join(homedir(), ".pi", "agent");
const PROFILE_ENV = "PI_CODING_AGENT_DIR";
const SHIKO_PROFILE = "shiko-profile";
const GATEWAY_PROVIDER = "shiko";
const GATEWAY_KEY_ENV = "SHIKO_PI_GATEWAY_KEY";
const SHIKO_MARKER = "shiko-managed-pi-gateway";
const BINARIES = ["pi"];
const CLI_VERSION_RANGE = ">=0.40.0";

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
  reasoningEfforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  isolatedProfile: true,
  identityLogin: true,
  subscriptionOAuth: false,
  steer: true,
  supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
});

export function parsePiVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|qwen|trae|kimi|zcode|gemini|copilot)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedPiVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 40);
}

export function isSupportedPiHelp(helpOutput: string): boolean {
  return /\bpi\b/i.test(helpOutput) && /(?:^|\s)--mode(?:\s|,|$)/m.test(helpOutput) && /\brpc\b/i.test(helpOutput);
}

export function parsePiModels(output: string): Array<{ id: string; providerId?: string }> {
  const models: Array<{ id: string; providerId?: string }> = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^(?:provider|model|available|total|no models|usage)/i.test(line)) continue;
    const slash = /^(?:[-*•]\s+)?([A-Za-z0-9._-]+)\/([A-Za-z0-9._:/-]+)\b/.exec(line);
    if (slash) {
      const id = `${slash[1]}/${slash[2]}`;
      if (!seen.has(id)) {
        seen.add(id);
        models.push({ id, providerId: slash[1] });
      }
      continue;
    }
    const cols = line.split(/\s{2,}/);
    if (cols.length >= 2 && /^[A-Za-z0-9._-]+$/.test(cols[0]) && /^[A-Za-z0-9._:/-]+$/.test(cols[1])) {
      const id = `${cols[0]}/${cols[1]}`;
      if (!seen.has(id)) {
        seen.add(id);
        models.push({ id, providerId: cols[0] });
      }
    }
  }
  return models;
}

function nativeProfileDir(): string {
  return resolve(process.env[PROFILE_ENV]?.trim() || NATIVE_DIR);
}

function piEnv(environment?: HarnessEnvironmentSpec, gateway?: boolean): Record<string, string> {
  const home = environment?.env?.HOME ?? environment?.homeDir ?? homedir();
  let agentDir = resolve(
    environment?.env?.[PROFILE_ENV] ||
    environment?.configDir ||
    environment?.dataDir ||
    (home === homedir() ? nativeProfileDir() : join(home, ".pi", "agent")),
  );
  if (gateway && basename(agentDir) !== SHIKO_PROFILE) agentDir = join(agentDir, SHIKO_PROFILE);
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: home,
    [PROFILE_ENV]: agentDir,
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

const PI_PROTOCOL_API: Record<GatewayProtocol, string> = {
  "openai-chat": "openai-completions",
  "openai-responses": "openai-responses",
  "anthropic-messages": "anthropic-messages",
};

async function writePiGatewayModels(
  agentDir: string,
  endpoint: NonNullable<HarnessSessionOptions["modelEndpoint"]>,
  model: string,
): Promise<string> {
  const file = join(agentDir, "models.json");
  const existing = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (existing) {
    const raw = await readFile(file, "utf8").catch(() => "");
    if (!existing.isFile() || !raw.includes(SHIKO_MARKER)) {
      throw failedPrecondition("Pi gateway profile already contains a user models.json.");
    }
  }
  const protocol = endpoint.protocol ?? "openai-chat";
  // Per pi-mono packages/ai/src/providers/anthropic.ts, Anthropic uses bare host without /v1.
  const baseUrl = gatewayBaseUrl(endpoint.baseUrl, protocol !== "anthropic-messages");
  await writeJsonAtomic(
    file,
    {
      _shikoMarker: SHIKO_MARKER,
      providers: {
        [GATEWAY_PROVIDER]: {
          name: "Shiko Gateway",
          baseUrl,
          api: PI_PROTOCOL_API[protocol],
          apiKey: `$${GATEWAY_KEY_ENV}`,
          models: [{ id: model, name: model, reasoning: true }],
        },
      },
    },
    { mode: 0o600 },
  );
  return file;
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
      if (!model) throw failedPrecondition("Select a Pi gateway model.");
      const models = await writePiGatewayModels(profile, endpoint, model);
      cleanups.push(() => rm(models, { force: true }));
      env[GATEWAY_KEY_ENV] = endpoint.apiKey;
    }
    if (options.skills?.length) cleanups.push(await mountHarnessSkills(join(profile, "skills"), options.skills));
    return release || cleanups.length ? cleanup : undefined;
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}

export class PiCliAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = PI_CLI_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  private readonly auth = new PiAuthController(
    PI_CLI_TARGET_ID,
    nativeProfileDir,
    (environment) => piEnv(environment),
  );

  authStart = (options: Parameters<PiAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<PiAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<PiAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<PiAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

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
    if (
      environment?.env?.OPENAI_API_KEY?.trim() ||
      environment?.env?.ANTHROPIC_API_KEY?.trim() ||
      environment?.env?.GEMINI_API_KEY?.trim() ||
      environment?.env?.OPENROUTER_API_KEY?.trim()
    ) {
      return { state: "logged-in" };
    }
    const dir = environment?.env?.[PROFILE_ENV] ?? environment?.configDir ?? environment?.dataDir;
    if (!dir) return { state: "unknown" };
    const inspected = await inspectPiAuthDir(dir);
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
    const version = result.code === 0 ? parsePiVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    if (!isSupportedPiVersion(version)) {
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
    if (help.code !== 0 || !isSupportedPiHelp(helpText)) {
      return {
        ...base,
        configDir: nativeProfileDir(),
        version,
        available: false,
        reason: "Executable is not a supported Pi Coding Agent CLI with --mode rpc support.",
      };
    }
    return { ...base, configDir: nativeProfileDir(), version, available: true };
  }

  async listModels({ entryPath, environment, timeoutMs = 5_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const env = piEnv(environment);
    const result = await runProcess(resolve(entryPath), ["--list-models"], { cwd: env.HOME, env, timeoutMs });
    if (result.code !== 0 || result.timedOut) throw unavailable("Pi Coding Agent could not list models.");
    return { models: parsePiModels(result.stdout), source: "cli" };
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
    const endpoint = options.modelEndpoint;
    const env = piEnv(options.environment, Boolean(endpoint));
    const agentDir = env[PROFILE_ENV];
    const sessionsDir = join(agentDir, "sessions");
    await ensureDir(sessionsDir);

    const args = ["--mode", "rpc", "--agent-dir", agentDir, "--session-dir", sessionsDir];
    const model =
      options.model?.trim() ||
      endpoint?.defaultModelId?.trim() ||
      endpoint?.models?.[0]?.id?.trim();

    if (endpoint && model) {
      args.push("--provider", GATEWAY_PROVIDER, "--model", model);
    } else if (model) {
      args.push("--model", model);
    }

    const effort = options.reasoningEffort?.trim();
    if (effort && effort !== "default") {
      args.push("--thinking", effort);
    }
    if (options.systemPrompt?.trim()) {
      args.push("--append-system-prompt", options.systemPrompt.trim());
    }
    if (options.action === "resume" && options.nativeSessionId?.trim()) {
      args.push("--session", options.nativeSessionId.trim());
    }
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    if (options.mcpServers?.length) throw notSupported("This CLI cannot load the supplied MCP configuration in an isolated terminal session.",
      { code: "TUI_MCP_UNSUPPORTED" });
    const { env, args: [, , ...args] } = await this.prepareLaunch(options);
    const prepared = await prepareStandardCliTuiLaunch({ prepareOptions, env, args });
    return { ...prepared, cleanup: await prepareSessionResources(options, prepared.env) };
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const cleanup = await prepareSessionResources(options, plan.env) ?? (async () => {});
    try {
      const session = new PiRpcSession(this.targetId, plan, cleanup);
      await session.initialize(options.timeoutMs ?? 15_000);
      return session;
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
}

export function createPiCliAdapter(): PiCliAdapter {
  return new PiCliAdapter();
}

export const piCliAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.pi-cli",
    name: "Pi Coding Agent Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Pi Coding Agent (@mariozechner/pi-coding-agent) via --mode rpc with native steer and 3-protocol gateway support.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.usage.read", "adapter.session.fileSize"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createPiCliAdapter(), context);
  },
};

export default piCliAdapterPlugin;
