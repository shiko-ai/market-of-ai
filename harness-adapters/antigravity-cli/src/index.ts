import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  failedPrecondition,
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
  reasoningEfforts: DOCUMENTED_REASONING_EFFORTS,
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

function agyEnv(environment?: HarnessListModelsOptions["environment"]) {
  return buildIsolatedEnv(process.env, { HOME: environment?.homeDir ?? homedir(), ...environment?.env });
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

function configOptionValue(response: unknown, id: string): string | undefined {
  const options = asRecord(response)?.configOptions;
  if (!Array.isArray(options)) return undefined;
  const option = options.map(asRecord).find((row) => row?.id === id);
  return asString(option?.currentValue) ?? undefined;
}

async function applyModelOption(
  connection: Awaited<ReturnType<typeof connectAcpStdio>>,
  sessionId: string,
  selected: string,
): Promise<{ model: string; effort?: string }> {
  const split = splitAntigravityModelEffort(selected);
  const attempts = split.model === selected ? [selected] : [selected, split.model];
  let lastError: unknown;
  for (const [index, value] of attempts.entries()) {
    try {
      const response = await connection.peer.call("session/set_config_option", {
        sessionId, configId: "model", value,
      });
      const applied = configOptionValue(response, "model");
      if (applied !== value) {
        throw failedPrecondition(`agy ACP did not confirm model "${value}".`);
      }
      return { model: value, ...(index > 0 && split.effort ? { effort: split.effort } : {}) };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : failedPrecondition(`agy ACP does not accept model "${selected}".`);
}

export class AntigravityCliAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = ANTIGRAVITY_CLI_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  async resolveLocation() {
    return { nativeDir: NATIVE_DIR, environment: { homeDir: homedir(), env: { HOME: homedir() } } };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus() {
    // agy 复用 CLI 自身登录态；当前版本没有可判定的非交互登录查询。
    return { state: "unknown" as const };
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
    const result = await runProcess(resolve(options.entryPath), MODEL_ARGS, {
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

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const connection = await connectAcpStdio(plan, { label: this.displayName, timeoutMs: options.timeoutMs ?? 20_000 });
    try {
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
        usingGateway: false,
        approvePermissionOnce: (params) => isConfiguredAcpMcpPermission(params, configured),
      });
      // 共享 ACP 客户端只按基础 ID 匹配 model，且只认 reasoning_effort；
      // agy 的档位键是 thought_level，公开目录还可能返回带档位后缀的组合 ID。
      const sessionId = session.nativeSessionId;
      if (sessionId) {
        let effort = options.reasoningEffort && options.reasoningEffort !== "default" ? options.reasoningEffort : undefined;
        let appliedModel: string | undefined;
        if (options.model) {
          const applied = await applyModelOption(connection, sessionId, options.model);
          appliedModel = applied.model;
          effort ??= applied.effort;
        }
        if (effort) {
          const response = await connection.peer.call("session/set_config_option", {
            sessionId, configId: "thought_level", value: effort,
          });
          const appliedEffort = configOptionValue(response, "thought_level");
          if (appliedEffort !== effort) {
            throw failedPrecondition(`agy ACP did not confirm thought level "${effort}".`);
          }
          const modelAfter = configOptionValue(response, "model");
          if (appliedModel && modelAfter !== appliedModel) {
            throw failedPrecondition(`agy ACP did not confirm model "${appliedModel}" after applying the thought level.`);
          }
        }
      }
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
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.models.list"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createAntigravityCliAdapter(), context);
  },
};

export default antigravityCliAdapterPlugin;
