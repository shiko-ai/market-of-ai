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

export const QODER_TARGET_ID = "qoder-cli" as const;

const DISPLAY_NAME = "Qoder CLI";
const NATIVE_DIR = join(homedir(), ".qoder");
const BINARIES = ["qoder", "qodercli"];
const CLI_VERSION_RANGE = ">=0.1.0";
const ACP_ARGS = ["--acp"];
const AUTH_ENV = "QODER_PERSONAL_ACCESS_TOKEN";

const CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  history: true,
  mcp: true,
  skills: false,
  modelOverride: true,
  reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  isolatedProfile: false,
  identityLogin: false,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: [],
});

export function parseQoderVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|trae|kimi|zcode|GitHub Copilot CLI)\b/i.test(output)) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedQoderVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 1);
}

export class QoderAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = QODER_TARGET_ID;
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
    const version = result.code === 0 ? parseQoderVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return { ...base, version: null, available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED" };
    }
    return { ...base, version, available: isSupportedQoderVersion(version),
      ...(!isSupportedQoderVersion(version) ? { reason: "Supported CLI versions: " + this.cliVersionRange } : {}) };
  }

  async listModels({ entryPath, environment, timeoutMs = 5_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const env = buildIsolatedEnv(process.env, { HOME: environment?.homeDir ?? homedir(), ...environment?.env, NO_COLOR: "1" });
    const args = ["--list-models"];
    if (environment?.configDir) args.push("--config-dir", environment.configDir);
    const result = await runProcess(resolve(entryPath), args, { cwd: env.HOME, env, timeoutMs });
    if (result.code !== 0 || result.timedOut) throw unavailable("Qoder could not list models.");
    const ids = result.stdout.split(/\r?\n/).flatMap(line => {
      const entry = /^(?:[-*]\s+)?([A-Za-z0-9](?:[\w./:-]*[A-Za-z0-9])?)(?:\s{2,}.+|\s+-\s+.+)?$/.exec(line.trim());
      if (!entry || /^(model|models|name|id)$/i.test(entry[1])) return [];
      return [entry[1]];
    });
    return { models: [...new Set(ids)].map(id => ({ id })), source: "cli" };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    for (const dir of new Set([options.environment?.homeDir, options.environment?.configDir,
      options.environment?.dataDir, options.environment?.tempDir])) {
      if (dir) await ensureDir(dir);
    }
    const args = [...ACP_ARGS];
    if (options.model) args.push("--model", options.model);
    if (options.reasoningEffort && options.reasoningEffort !== "default") args.push("--reasoning-effort", options.reasoningEffort);
    const env = buildIsolatedEnv(process.env, { HOME: options.environment?.homeDir ?? homedir(), ...options.environment?.env });
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const connection = await connectAcpStdio(plan, { label: this.displayName, timeoutMs: options.timeoutMs ?? 20_000 });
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

export function createQoderAdapter(): QoderAdapter {
  return new QoderAdapter();
}

export const qoderAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.qoder",
    name: "Qoder CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Qoder CLI via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.models.list"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createQoderAdapter(), context);
  },
};

export default qoderAdapterPlugin;
