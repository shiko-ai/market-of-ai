import { prepareTuiMcpProfile, tuiMcpUnsupported } from "@shiko-ai/cli-tui-core";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  classifyQuotaState,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessHistoryResult,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessLocationOptions,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessListNativeSessionsOptions,
  type HarnessLoginStatus,
  type HarnessEnvironmentSpec,
  type HarnessNativeSessionSummary,
  type HarnessReadHistoryOptions,
  type HarnessReadQuotaOptions,
  type QuotaWindow,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTuiPrepareOptions,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, ensureDir, findPathExecutables, isExecutableFile, runProcess } from "@vortex-of-ai/ai-tide-core";
import {
  discoverStandardNativeAssets, mountHarnessSkills, adapterMethods, commonCliExtraDirs, connectAcpStdio, isConfiguredAcpMcpPermission, listAcpNativeSessions, manualQuotaReader,
  openAcpSession, readAcpHistory, serveHarnessAdapter,
  prepareStandardCliTuiLaunch,
} from "@vortex-of-ai/ai-tide-core/adapter";
import { AntigravityAuthController, hasIsolatedAntigravityCredentials } from "./auth.js";

export const ANTIGRAVITY_CLI_TARGET_ID = "antigravity-cli" as const;

const DISPLAY_NAME = "Antigravity CLI";
const NATIVE_DIR = join(homedir(), ".gemini", "antigravity-cli");
const BINARIES = ["agy"];
const CLI_VERSION_RANGE = ">=1.5.0";
const ACP_ARGS = ["acp"];
const MODEL_ARGS = ["--output-format", "json", "models"];
// Google CLI 文档公布的档位；models JSON 只返回 id/label，不据此臆造逐模型档位。
const DOCUMENTED_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

const CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  openTui: true,
  tuiResume: true,
  releaseTier: "beta",
  quotaMode: "manual-online",
  reasoningEfforts: DOCUMENTED_REASONING_EFFORTS,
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function agyEnv(environment?: HarnessListModelsOptions["environment"]) {
  const configDir = environment?.configDir ?? environment?.dataDir;
  const home = environment?.homeDir ?? environment?.env?.HOME ?? configDir ?? homedir();
  return buildIsolatedEnv(process.env, { ...environment?.env, HOME: home });
}

const quotaBuckets = new Set(["gemini-5h", "gemini-weekly", "gemini-argon-wtu-weekly", "3p-5h", "3p-weekly"]);

function parseAgyQuota(stdout: string, checkedAt: string) {
  let reply;
  try { reply = asRecord(JSON.parse(stdout)); } catch { return null; }
  if (reply?.status && reply.status !== "SUCCESS") return null;
  const data = asRecord(asRecord(reply?.command)?.data) ?? reply;
  if (!Array.isArray(data?.groups)) return null;
  const windows = new Map<string, QuotaWindow>();
  for (const group of data.groups) {
    const rows = asRecord(group)?.buckets;
    if (!Array.isArray(rows)) continue;
    for (const value of rows) {
      const row = asRecord(value), key = asString(row?.id), remaining = row?.remaining_fraction;
      if (!key || !quotaBuckets.has(key) || typeof remaining !== "number" ||
          !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
      const reset = Date.parse(asString(row?.reset_time) ?? "");
      windows.set(key, { key, usedPercent: (1 - remaining) * 100,
        ...(Number.isFinite(reset) && { resetsAt: new Date(reset).toISOString() }) });
    }
  }
  const buckets = [...windows.values()];
  return buckets.length ? { source: "adapter-query" as const, checkedAt, state: classifyQuotaState({ windows: buckets }), windows: buckets } : null;
}

export function parseAntigravityCliVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|trae|kimi|zcode|qoder|mcode|GitHub Copilot CLI)\b/i.test(output)) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedAntigravityCliVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 1 || (major === 1 && minor >= 5));
}

/** `agy --output-format json models` 的回包只在 `command.data.models` 下给出 id/label。 */
export function parseAntigravityModels(output: string): Array<{ id: string; label?: string }> {
  let parsed: unknown;
  try { parsed = JSON.parse(output); } catch { return []; }
  const response = asRecord(parsed);
  const command = asRecord(response?.command);
  if (response?.status !== "SUCCESS" || command?.name !== "models") return [];
  const rows = asRecord(command.data)?.models;
  if (!Array.isArray(rows)) return [];
  const models: Array<{ id: string; label?: string }> = [];
  for (const row of rows) {
    const record = asRecord(row);
    const id = asString(record?.id);
    if (!id) continue;
    const label = asString(record?.label);
    models.push({ id, ...(label ? { label } : {}) });
  }
  return models;
}

/** 公开目录可能把档位编码进模型 ID（如 gemini-4-hydrogen-xhigh），ACP 只认基础 ID。 */
export function splitAntigravityModelEffort(model: string): { model: string; effort?: string } {
  for (const effort of DOCUMENTED_REASONING_EFFORTS) {
    const suffix = `-${effort}`;
    if (model.length > suffix.length && model.endsWith(suffix)) {
      return { model: model.slice(0, -suffix.length), effort };
    }
  }
  return { model };
}

export class AntigravityCliAdapter implements HarnessAdapter {
  private readonly auth = new AntigravityAuthController(ANTIGRAVITY_CLI_TARGET_ID, (environment) => agyEnv(environment));
  private readonly readManualQuota = manualQuotaReader(["usage", "--json"], parseAgyQuota,
    (command, args, options) => runProcess(command, args, options));

  authStart = (options: Parameters<AntigravityAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<AntigravityAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<AntigravityAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<AntigravityAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  readQuotaOffline(options: HarnessReadQuotaOptions = {}) {
    const { environment, extraDirs } = options;
    const profile = environment?.dataDir ?? environment?.configDir
      ?? (environment?.homeDir ? join(environment.homeDir, ".gemini", "antigravity-cli") : undefined)
      ?? (extraDirs?.length === 1 ? extraDirs[0] : undefined) ?? (extraDirs?.length ? undefined : NATIVE_DIR);
    if (!profile) return Promise.resolve(null);
    const selected = environment ?? (extraDirs?.length === 1 ? { configDir: profile } : undefined);
    const home = selected?.homeDir ?? selected?.env?.HOME ?? selected?.configDir ?? selected?.dataDir ?? homedir();
    const env = buildIsolatedEnv(process.env, { ...selected?.env, HOME: home });
    return this.readManualQuota(options, resolve(profile), env, null);
  }
  discoverNativeAssets() {
    const home = homedir();
    return discoverStandardNativeAssets({
      skillDirs: [join(home, ".agents", "skills"), join(home, ".gemini", "skills")],
      mcpFiles: [join(home, ".gemini", "config", "mcp_config.json"), join(NATIVE_DIR, "mcp.json")],
    });
  }
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = ANTIGRAVITY_CLI_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  async resolveLocation({ harnessDir, identityProfileDir }: HarnessLocationOptions) {
    const isolated = Boolean(identityProfileDir || harnessDir);
    const homeDir = identityProfileDir ?? harnessDir ?? homedir();
    const tempDir = isolated ? join(homeDir, "tmp") : undefined;
    return {
      nativeDir: NATIVE_DIR,
      environment: {
        homeDir,
        ...(isolated ? { dataDir: homeDir, tempDir } : {}),
        env: { HOME: homeDir, ...(tempDir ? { TMPDIR: tempDir } : {}) },
      },
    };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (environment?.env?.GEMINI_API_KEY?.trim() || environment?.env?.GOOGLE_API_KEY?.trim()) {
      return { state: "logged-in" };
    }
    const explicitHome = environment?.homeDir ?? environment?.env?.HOME;
    if (explicitHome && resolve(explicitHome) !== resolve(homedir())) {
      return { state: (await hasIsolatedAntigravityCredentials(resolve(explicitHome))) ? "logged-in" : "logged-out" };
    }
    // Native agy may rely on macOS Keychain / Desktop auth; keep unknown when not in an isolated profile.
    return { state: "unknown" };
  }

  async discover(): Promise<HarnessInstallation[]> {
    const executables = await findPathExecutables(BINARIES, { extraDirs: commonCliExtraDirs() });
    return Promise.all(executables.map((entryPath) => this.probe(entryPath)));
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolve(entryPath);
    const base = { targetId: this.targetId, displayName: this.displayName, kind: this.kind, entryPath: target, configDir: NATIVE_DIR };
    if (!(await isExecutableFile(target))) return { ...base, version: null, available: false, reason: "ENTRY_NOT_EXECUTABLE" };
    const versionResult = await runProcess(target, ["--version"], { timeoutMs: 4_000 });
    const version = versionResult.code === 0 ? parseAntigravityCliVersion(`${versionResult.stdout}\n${versionResult.stderr}`) : null;
    if (!version) {
      return { ...base, version: null, available: false,
        reason: versionResult.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED" };
    }
    if (!isSupportedAntigravityCliVersion(version)) {
      return { ...base, version, available: false, reason: "Supported CLI versions: " + this.cliVersionRange };
    }
    const acp = await runProcess(target, ["acp", "--help"], { timeoutMs: 4_000 });
    if (acp.timedOut) return { ...base, version, available: false, reason: "ACP_PROBE_TIMEOUT" };
    if (acp.code !== 0) return { ...base, version, available: false, reason: "ACP_UNSUPPORTED" };
    return { ...base, version, available: true };
  }

  async listModels(options: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const result = await runProcess(resolve(options.entryPath), [...MODEL_ARGS], {
      env: agyEnv(options.environment), timeoutMs: options.timeoutMs ?? 5_000, maxOutputBytes: 256 * 1024,
    });
    if (result.code !== 0 || result.timedOut || result.stdoutTruncated) return { models: [], source: "cli" };
    return { models: parseAntigravityModels(result.stdout), source: "cli" };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    for (const dir of new Set([options.environment?.homeDir, options.environment?.configDir,
      options.environment?.dataDir, options.environment?.tempDir])) {
      if (dir) await ensureDir(dir);
    }
    const args = [...ACP_ARGS];
    const env = agyEnv(options.environment);
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const env = agyEnv(options.environment);
    const args: string[] = [];
    if (options.nativeSessionId) args.push("--conversation", options.nativeSessionId);
    const selection = options.model ? splitAntigravityModelEffort(options.model) : undefined;
    const effort = options.reasoningEffort && options.reasoningEffort !== "default" ? options.reasoningEffort : selection?.effort;
    if (selection) args.push("--model", selection.model);
    if (effort) args.push("--effort", effort);
    if (options.permissionMode === "read-only") args.push("--mode", "plan");
    if (options.permissionMode === "edits") args.push("--mode", "accept-edits");
    const cleanup = await prepareTuiMcpProfile(prepareOptions, join(env.HOME, ".gemini", "config", "mcp_config.json"),
      "mcpServers", undefined, servers =>
        Object.fromEntries(Object.entries(servers).map(([name, server]) => {
          if (server.type === "sse") throw tuiMcpUnsupported();
          if (server.type === "http") return [name, { serverUrl: server.url, headers: server.headers }];
          const { type, ...stdio } = server;
          return [name, stdio];
        })));
    return prepareStandardCliTuiLaunch({ prepareOptions, env, args, skillMountDir: join(env.HOME, ".agents", "skills"),
      cleanups: cleanup ? [cleanup] : [] });
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const cleanup = await mountHarnessSkills(join(plan.env.HOME, ".agents", "skills"), options.skills);
    const connection = await connectAcpStdio(plan, {
      onStop: cleanup, label: this.displayName, timeoutMs: options.timeoutMs ?? 20_000 })
      .catch(async error => { await cleanup(); throw error; });
    try {
      const selection = options.model ? splitAntigravityModelEffort(options.model) : undefined;
      const effort = options.reasoningEffort && options.reasoningEffort !== "default"
        ? options.reasoningEffort : selection?.effort;
      const configured = new Set((options.mcpServers ?? []).map((server) => server.name).filter(Boolean));
      const session = await openAcpSession(connection, {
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
        model: selection && { model: selection.model },
        reasoningEffort: effort,
        reasoningEffortConfigId: "thought_level",
        usingGateway: false,
        approvePermissionOnce: (params) => isConfiguredAcpMcpPermission(params, configured),
      }).catch(async error => { await cleanup(); throw error; });
      return session;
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

export function createAntigravityCliAdapter(): AntigravityCliAdapter {
  return new AntigravityCliAdapter();
}

export const antigravityCliAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.antigravity-cli",
    name: "Antigravity CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Google Antigravity CLI (agy) via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.session.fileSize", "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.quota.readOffline"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createAntigravityCliAdapter(), context);
  },
};

export default antigravityCliAdapterPlugin;
