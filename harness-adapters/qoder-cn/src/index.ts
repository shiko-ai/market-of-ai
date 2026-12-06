import { createRequire } from "node:module";
import { lstat } from "node:fs/promises";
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

export const QODER_CN_TARGET_ID = "qoder-cn-cli" as const;

const DISPLAY_NAME = "Qoder CLI CN";
const NATIVE_DIR = join(homedir(), ".qoder");
const BINARIES = ["qodercn"];
const CLI_VERSION_RANGE = ">=0.1.0";
const ACP_ARGS = ["--acp"];
const AUTH_METHODS: string[] = [];
const AUTH_ENV = "QODERCN_PERSONAL_ACCESS_TOKEN";

const CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  history: true,
  mcp: true,
  skills: false,
  modelOverride: true,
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

export function parseQoderCnVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|trae|kimi|zcode|GitHub Copilot CLI)\b/i.test(output)) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedQoderCnVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 1);
}

async function authenticate(connection: Awaited<ReturnType<typeof connectAcpStdio>>) {
  if (!AUTH_METHODS.length) return;
  const methods = (connection.authMethods ?? []).flatMap((entry) => {
    const row = asRecord(entry);
    const id = asString(row?.id);
    return id ? [id] : [];
  });
  if (!methods.length) return;
  const preferred = process.env[AUTH_ENV]?.trim() ? "xai.api_key" : "cached_token";
  const methodId = methods.includes(preferred) ? preferred : methods.find((id) => AUTH_METHODS.includes(id)) ?? methods[0];
  try {
    await connection.peer.call("authenticate", { methodId, _meta: { headless: true } }, 20_000);
  } catch {
    throw unavailable("Qoder CLI CN authentication failed. Sign in with the CLI first.");
  }
}

export class QoderCnAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = QODER_CN_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  async resolveLocation() {
    return { nativeDir: NATIVE_DIR, environment: { homeDir: homedir(), env: { HOME: homedir() } } };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ environment }: { environment?: { env?: Record<string, string> } }) {
    if (environment?.env?.[AUTH_ENV]?.trim() || process.env[AUTH_ENV]?.trim()) return { state: "logged-in" as const };
    const info = await lstat(NATIVE_DIR).catch(() => undefined);
    return { state: info?.isDirectory() ? "unknown" as const : "unknown" as const };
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
    const version = result.code === 0 ? parseQoderCnVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return { ...base, version: null, available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED" };
    }
    return { ...base, version, available: isSupportedQoderCnVersion(version),
      ...(!isSupportedQoderCnVersion(version) ? { reason: "Supported CLI versions: " + this.cliVersionRange } : {}) };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    for (const dir of new Set([options.environment?.homeDir, options.environment?.configDir,
      options.environment?.dataDir, options.environment?.tempDir])) {
      if (dir) await ensureDir(dir);
    }
    const args = [...ACP_ARGS];
    if (options.model && args.includes("stdio")) args.splice(args.indexOf("stdio"), 0, "--model", options.model);
    const env = buildIsolatedEnv(process.env, { HOME: homedir(), ...options.environment?.env });
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const connection = await connectAcpStdio(plan, { label: this.displayName, timeoutMs: options.timeoutMs ?? 20_000 });
    try {
      await authenticate(connection);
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

export function createQoderCnAdapter(): QoderCnAdapter {
  return new QoderCnAdapter();
}

export const qoderCnAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.qoder-cn",
    name: "Qoder CLI CN Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Qoder CLI CN via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: adapterMethods }],
  },
  activate(context) {
    return serveHarnessAdapter(createQoderCnAdapter(), context);
  },
};

export default qoderCnAdapterPlugin;
