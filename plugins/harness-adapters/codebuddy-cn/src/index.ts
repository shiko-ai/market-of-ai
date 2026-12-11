import { prepareTuiMcpFile } from "@shiko-ai/cli-tui-core";
import { readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  failedPrecondition,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessConfigureGatewayOptions,
  type HarnessConfigureGatewayResult,
  type HarnessHistoryResult,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListNativeSessionsOptions,
  type HarnessNativeSessionSummary,
  type HarnessReadHistoryOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTuiPrepareOptions,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, findPathExecutables, isExecutableFile, runProcess, writeJsonAtomic } from "@vortex-of-ai/ai-tide-core";
import {
  adapterMethods, composeTuiCleanups, configureModelsJsonGateway, reserveGatewayProfile, connectAcpStdio, discoverStandardNativeAssets, isConfiguredAcpMcpPermission,
  listAcpNativeSessions, mountHarnessSkills, openAcpSession, openCodebuddyHeadlessSession, readAcpHistory, serveHarnessAdapter,
  prepareStandardCliTuiLaunch,
} from "@vortex-of-ai/ai-tide-core/adapter";
import { CodebuddyCnAuthController } from "./auth.js";
import { codebuddyLocation, codebuddyLoginStatus, listCodebuddyModels, shareCodebuddyLogin } from "./location.js";
import { CODEBUDDY_TARGET_ID, codebuddyEnv, codebuddyExtraDirs, nativeCodebuddyConfigDir } from "./shared.js";
import { findCodebuddySessionFile, readUsage } from "./usage.js";

export { CODEBUDDY_TARGET_ID };

const CLI_VERSION_RANGE = ">=2.188.0";

// Official CN account sessions use ACP stdio with CODEBUDDY_INTERNET_ENVIRONMENT=internal;
// Shiko gateway (`modelEndpoint`) sessions use headless `stream-json` with env-referenced `models.json`.
const CODEBUDDY_CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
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
  permissionModes: ["read-only", "edits", "full-access"],
  reasoningEfforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
  isolatedProfile: true,
  identityLogin: true,
  subscriptionOAuth: false,
  steer: false,
  externalKeyConfig: "codebuddy-models-json",
  supportedModelProtocols: ["openai-chat", "openai-responses"],
});

export function parseCodebuddyVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|qwen|trae|kimi|zcode|git\s+version|node\.js|GitHub Copilot CLI)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedCodebuddyVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((n) => Number.parseInt(n, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 2 || (major === 2 && minor >= 188));
}

export function isSupportedCodebuddyHelp(helpOutput: string): boolean {
  return (
    /\bcodebuddy\b/i.test(helpOutput) &&
    /(?:^|\s)--acp(?:\s|,|$)/m.test(helpOutput) &&
    /(?:^|\s)--append-system-prompt(?:\s|,|$)/m.test(helpOutput) &&
    /(?:^|\s)--add-dir(?:\s|,|$)/m.test(helpOutput)
  );
}

function resolveTargetModel(options: HarnessSessionOptions): { provider?: string; model: string } | undefined {
  const raw =
    options.model?.trim() ||
    options.modelEndpoint?.defaultModelId?.trim() ||
    options.modelEndpoint?.models?.[0]?.id?.trim();
  if (!raw) return undefined;
  return {
    provider: options.modelEndpoint?.providerId?.trim() || undefined,
    model: raw,
  };
}

function mapEffort(effort: string | undefined): string | undefined {
  if (!effort || effort === "default") return undefined;
  if (effort === "none") return "minimal";
  return effort;
}

const CODEBUDDY_PROJECT_SAFE_MODES = new Set(["default", "acceptEdits", "plan", "dontAsk"]);
const CODEBUDDY_USER_MODES = new Set(["default", "acceptEdits", "plan", "dontAsk", "auto", "bypassPermissions"]);

async function readCodebuddyModeFromFile(filePath: string): Promise<string | undefined> {
  try {
    const raw = (await readFile(filePath, "utf8")).replace(/^\uFEFF/, "");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const doc = parsed as Record<string, unknown>;
    const perms = doc.permissions && typeof doc.permissions === "object" && !Array.isArray(doc.permissions)
      ? (doc.permissions as Record<string, unknown>)
      : undefined;
    const rawMode =
      (typeof perms?.defaultMode === "string" ? perms.defaultMode : undefined) ??
      (typeof doc.permissionMode === "string" ? doc.permissionMode : undefined);
    return rawMode?.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function readEffectiveCodebuddyMode(plan: HarnessLaunchPlan): Promise<string | undefined> {
  for (const candidate of [
    join(plan.cwd, ".codebuddy", "settings.local.json"),
    join(plan.cwd, ".codebuddy", "settings.json"),
  ]) {
    const mode = await readCodebuddyModeFromFile(candidate);
    if (mode) {
      // Per CodeBuddy docs, project/local auto & bypassPermissions fall back to default.
      return CODEBUDDY_PROJECT_SAFE_MODES.has(mode) ? mode : "default";
    }
  }
  const userMode = await readCodebuddyModeFromFile(
    join(plan.env.CODEBUDDY_CONFIG_DIR || nativeCodebuddyConfigDir(), "settings.json"),
  );
  return userMode && CODEBUDDY_USER_MODES.has(userMode) ? userMode : undefined;
}

export class CodebuddyAdapter implements HarnessAdapter {
  readUsage(options?: Parameters<typeof readUsage>[2]) {
    return readUsage(this.targetId, nativeCodebuddyConfigDir(), options);
  }
  configureGateway(options: HarnessConfigureGatewayOptions): Promise<HarnessConfigureGatewayResult> {
    return configureModelsJsonGateway(nativeCodebuddyConfigDir(), options);
  }
  discoverNativeAssets() {
    const nativeDir = nativeCodebuddyConfigDir();
    return discoverStandardNativeAssets({
      skillDirs: [join(nativeDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(nativeDir, "mcp.json"), join(nativeDir, ".mcp.json"), join(nativeDir, "settings.json")],
      pluginDirs: [join(nativeDir, "plugins")],
    });
  }
  readonly cliVersionRange = CLI_VERSION_RANGE;
  listModels = listCodebuddyModels;
  readonly targetId = CODEBUDDY_TARGET_ID;
  readonly displayName = "CodeBuddy Code CN";
  readonly kind = "cli" as const;
  readonly capabilities = { ...CODEBUDDY_CAPABILITIES, workspaceSandboxLaunch: true };
  readonly loginSharing = "link" as const;

  private readonly auth = new CodebuddyCnAuthController();
  resolveLocation = codebuddyLocation;
  shareLogin = shareCodebuddyLogin;
  loginStatus = codebuddyLoginStatus;
  authStart = (options: Parameters<CodebuddyCnAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<CodebuddyCnAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<CodebuddyCnAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<CodebuddyCnAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  async discover(): Promise<HarnessInstallation[]> {
    const executables = await findPathExecutables(["codebuddy", "codebuddy-code", "cbc"], {
      extraDirs: codebuddyExtraDirs(),
    });
    return Promise.all(executables.map((entryPath) => this.probe(entryPath)));
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolve(entryPath);
    const base = { targetId: this.targetId, displayName: this.displayName, kind: this.kind, entryPath: target };
    if (!(await isExecutableFile(target))) {
      return { ...base, version: null, available: false, reason: "ENTRY_NOT_EXECUTABLE" };
    }
    const result = await runProcess(target, ["--version"], { timeoutMs: 4_000 });
    const version = result.code === 0 ? parseCodebuddyVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    if (!isSupportedCodebuddyVersion(version)) {
      return {
        ...base,
        version,
        available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange,
      };
    }
    const help = await runProcess(target, ["--help"], { timeoutMs: 5_000 });
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (help.code !== 0 || !isSupportedCodebuddyHelp(helpText)) {
      return {
        ...base,
        version,
        available: false,
        reason: help.timedOut
          ? "HELP_PROBE_TIMEOUT"
          : "Executable is not a supported standalone CodeBuddy Code CN CLI with --acp support.",
      };
    }
    return {
      ...base,
      version,
      available: true,
      configDir: nativeCodebuddyConfigDir(),
    };
  }

  async prepareLaunch(options: HarnessSessionOptions, interactive = false): Promise<HarnessLaunchPlan> {
    const environment = options.environment;
    for (const dir of new Set([
      environment?.homeDir,
      environment?.configDir,
      environment?.dataDir,
      environment?.stateDir,
      environment?.cacheDir,
      environment?.tempDir,
    ])) {
      if (dir) await ensureDir(dir);
    }

    const env = codebuddyEnv(environment);
    const targetModel = resolveTargetModel(options);
    const args = interactive ? [] : ["--acp"];
    if (targetModel?.model) {
      args.push("--model", targetModel.model);
    }
    const effort = mapEffort(options.reasoningEffort);
    if (effort) {
      args.push("--effort", effort);
    }
    if (options.systemPrompt?.trim()) {
      args.push("--append-system-prompt", options.systemPrompt.trim());
    }
    if (options.extraDirs?.length) {
      for (const dir of options.extraDirs) {
        args.push("--add-dir", resolve(dir));
      }
    }

    const command = resolve(options.entryPath);
    const { SHIKO_SANDBOX_EXEC: launcher, SHIKO_SANDBOX_WRITE_BOUNDARY: _writeBoundary, SHIKO_SANDBOX_TMP_ROOT: _tempRoot, ...childEnv } = env;
    if (interactive) return { command, args, cwd: resolve(options.cwd), env: childEnv };
    return { command: launcher ?? command, args: launcher ? [command, ...args] : args, cwd: resolve(options.cwd), env: childEnv };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const { env, args } = await this.prepareLaunch(options, true);
    const endpoint = options.modelEndpoint;
    const permission = options.permissionMode ?? "inherit";
    const mode = { inherit: undefined, "read-only": "plan", edits: "acceptEdits", "full-access": "bypassPermissions" }[permission];
    if (mode) args.push("--permission-mode", mode);
    if (options.nativeSessionId) args.push("--resume", options.nativeSessionId);
    const prepare = async (profile: string, cleanup?: () => Promise<void>) => {
      const mcp = await prepareTuiMcpFile(prepareOptions);
      if (mcp) args.push("--mcp-config", mcp.file);
      return prepareStandardCliTuiLaunch({
        prepareOptions, env, args, skillMountDir: join(profile, "skills"),
        cleanups: [...(mcp ? [mcp.cleanup] : []), ...(cleanup ? [cleanup] : [])],
      });
    };
    const baseDir = env.CODEBUDDY_CONFIG_DIR || nativeCodebuddyConfigDir();
    if (!endpoint) {
      return prepare(baseDir);
    }

    const modelId = resolveTargetModel(options)?.model;
    if (!modelId) throw failedPrecondition("A CodeBuddy gateway model is required.");
    const profile = basename(baseDir) === "shiko-profile" ? resolve(baseDir) : resolve(baseDir, "shiko-profile");
    const file = join(profile, "models.json");
    const release = await reserveGatewayProfile(profile);
    let original: string | undefined, written = false;
    const cleanup = composeTuiCleanups([async () => {
      try {
        if (written) {
          if (original === undefined) await rm(file, { force: true });
          else await writeJsonAtomic(file, JSON.parse(original.replace(/^\uFEFF/, "")), { mode: 0o600 });
        }
      } finally { release(); }
    }])!;
    try {
      original = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      const configured = await configureModelsJsonGateway(profile, {
        modelId, baseUrl: endpoint.baseUrl, protocol: endpoint.protocol, apiKey: "${SHIKO_CODEBUDDY_GATEWAY_KEY}",
      });
      if (!configured.ok) throw failedPrecondition("Could not configure the CodeBuddy gateway model.");
      written = true;
      env.CODEBUDDY_CONFIG_DIR = profile;
      env.SHIKO_CODEBUDDY_GATEWAY_KEY = endpoint.apiKey;
      return await prepare(profile, cleanup);
    } catch (error) {
      await cleanup().catch(() => undefined);
      throw error;
    }
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const restricted = Boolean(options.assessmentWorkspace || options.omitTools);
    const permissionMode = restricted ? undefined : options.permissionMode;
    if (options.modelEndpoint) {
      if (permissionMode && permissionMode !== "inherit") {
        throw failedPrecondition("CodeBuddy gateway sessions do not support explicit identity permission modes.");
      }
      const env = codebuddyEnv(options.environment);
      const baseDir = env.CODEBUDDY_CONFIG_DIR || nativeCodebuddyConfigDir();
      const profileDir = resolve(baseDir).endsWith("shiko-profile") ? resolve(baseDir) : join(resolve(baseDir), "shiko-profile");
      return openCodebuddyHeadlessSession({
        targetId: this.targetId,
        entryPath: resolve(options.entryPath),
        profileDir,
        configEnvKey: "CODEBUDDY_CONFIG_DIR",
        extraEnv: { CODEBUDDY_INTERNET_ENVIRONMENT: env.CODEBUDDY_INTERNET_ENVIRONMENT || "internal" },
        sessionOptions: options,
        endpoint: options.modelEndpoint,
      });
    }
    const plan = await this.prepareLaunch(options);
    const configuredMcpServers = new Set((options.mcpServers ?? []).map((s) => s.name).filter(Boolean));
    const mode = permissionMode && permissionMode !== "inherit"
      ? { "read-only": "plan", edits: "acceptEdits", "full-access": "bypassPermissions" }[permissionMode]
      : await readEffectiveCodebuddyMode(plan);
    const skillRoot = join(plan.env.CODEBUDDY_CONFIG_DIR || nativeCodebuddyConfigDir(), "skills");
    const cleanup = await mountHarnessSkills(skillRoot, options.skills);
    const connection = await connectAcpStdio(plan, {
      onStop: cleanup,
      label: this.displayName,
      timeoutMs: options.timeoutMs ?? 15_000,
    }).catch(async error => { await cleanup(); throw error; });
    return openAcpSession(connection, {
      label: this.displayName,
      targetId: this.targetId,
      cwd: plan.cwd,
      resume: options.action === "resume",
      nativeSessionId: options.nativeSessionId,
      locateFile: id => findCodebuddySessionFile(plan.env.CODEBUDDY_CONFIG_DIR || nativeCodebuddyConfigDir(), id),
      rawMcpServers: options.mcpServers,
      mcpEnv: plan.env,
      mcpExtraDirs: codebuddyExtraDirs(),
      model: resolveTargetModel(options),
      reasoningEffort: mapEffort(options.reasoningEffort),
      mode,
      requireMode: Boolean(permissionMode && permissionMode !== "inherit"),
      usingGateway: false,
      approvePermissionOnce: (params) => isConfiguredAcpMcpPermission(params, configuredMcpServers),
    });
  }

  async readHistory(options: HarnessReadHistoryOptions): Promise<HarnessHistoryResult> {
    const plan: HarnessLaunchPlan = {
      command: resolve(options.entryPath),
      args: ["--acp"],
      cwd: resolve(options.cwd ?? homedir()),
      env: codebuddyEnv(options.environment),
    };
    return readAcpHistory(plan, {
      ...options,
      label: this.displayName,
    });
  }

  async listNativeSessions(options: HarnessListNativeSessionsOptions): Promise<HarnessNativeSessionSummary[]> {
    const plan: HarnessLaunchPlan = {
      command: resolve(options.entryPath),
      args: ["--acp"],
      cwd: resolve(options.cwd ?? homedir()),
      env: codebuddyEnv(options.environment),
    };
    return listAcpNativeSessions(plan, {
      ...options,
      label: this.displayName,
      targetId: this.targetId,
      filterCwdLocally: true,
    });
  }
}

export function createCodebuddyAdapter(): CodebuddyAdapter {
  return new CodebuddyAdapter();
}

export const codebuddyAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.codebuddy-cn",
    name: "CodeBuddy Code CN Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Tencent CodeBuddy Code CN CLI via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [
      {
        name: HARNESS_ADAPTER_CAPABILITY,
        version: 1,
        methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.usage.read", "adapter.gateway.configure", "adapter.session.fileSize"],
      },
    ],
  },
  activate(context) {
    return serveHarnessAdapter(createCodebuddyAdapter(), context);
  },
};

export default codebuddyAdapterPlugin;
