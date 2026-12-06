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
  type HarnessHistoryResult,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessListNativeSessionsOptions,
  type HarnessNativeSessionSummary,
  type HarnessReadHistoryOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, ensureDir, findPathExecutables, isExecutableFile, runProcess } from "@vortex-of-ai/ai-tide-core";
import {
  adapterMethods, commonCliExtraDirs, connectAcpStdio, isConfiguredAcpMcpPermission, listAcpNativeSessions,
  openAcpSession, readAcpHistory, serveHarnessAdapter,
} from "@vortex-of-ai/ai-tide-core/adapter";

export const GROK_TARGET_ID = "grok-cli" as const;

const DISPLAY_NAME = "Grok Build (CLI)";
const NATIVE_DIR = join(homedir(), ".grok");
const BINARIES = ["grok"];
const CLI_VERSION_RANGE = ">=0.1.0";
const ACP_ARGS = ["agent", "stdio"];
const AUTH_METHODS: string[] = ["xai.api_key", "cached_token"];
const AUTH_ENV = "XAI_API_KEY";

const CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  history: true,
  mcp: true,
  skills: false,
  modelOverride: true,
  reasoningEfforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  isolatedProfile: false,
  identityLogin: false,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: [],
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

async function authenticate(connection: Awaited<ReturnType<typeof connectAcpStdio>>, apiKey?: string) {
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
    throw unavailable("Grok authentication failed. Run `grok login` or set XAI_API_KEY.");
  }
}

export class GrokAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = GROK_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  async resolveLocation() {
    return { nativeDir: NATIVE_DIR, environment: { homeDir: homedir(), env: { HOME: homedir() } } };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ environment }: { environment?: { env?: Record<string, string> } }) {
    return { state: environment?.env?.[AUTH_ENV]?.trim() ? "logged-in" as const : "unknown" as const };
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
    return { ...base, version, available: isSupportedGrokVersion(version),
      ...(!isSupportedGrokVersion(version) ? { reason: "Supported CLI versions: " + this.cliVersionRange } : {}) };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    for (const dir of new Set([options.environment?.homeDir, options.environment?.configDir,
      options.environment?.dataDir, options.environment?.tempDir])) {
      if (dir) await ensureDir(dir);
    }
    const args = [...ACP_ARGS];
    if (options.model && args.includes("stdio")) args.splice(args.indexOf("stdio"), 0, "--model", options.model);
    const env = buildIsolatedEnv(process.env, { HOME: options.environment?.homeDir ?? homedir(), ...options.environment?.env });
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async listModels({ entryPath, environment, timeoutMs = 5_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const env = buildIsolatedEnv(process.env, { HOME: environment?.homeDir ?? homedir(), ...environment?.env });
    const result = await runProcess(resolve(entryPath), ["models"], { cwd: env.HOME, env, timeoutMs });
    if (result.code !== 0 || result.timedOut) throw unavailable("Grok could not list models.");
    const catalog = result.stdout.split(/^Available models:\s*$/m)[1] ?? "";
    const models = catalog.split(/\r?\n/).flatMap(line => {
      const entry = /^\s+[-*]\s+(\S+)(?:\s+\(default\))?\s*$/.exec(line);
      return entry ? [{ id: entry[1] }] : [];
    });
    return { models, source: "cli" };
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const connection = await connectAcpStdio(plan, { label: this.displayName, timeoutMs: options.timeoutMs ?? 20_000 });
    try {
      await authenticate(connection, plan.env[AUTH_ENV]);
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
      });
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
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.models.list"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createGrokAdapter(), context);
  },
};

export default grokAdapterPlugin;
