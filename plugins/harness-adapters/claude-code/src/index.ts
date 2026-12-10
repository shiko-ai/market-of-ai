import { prepareTuiLaunch } from "./tui.js";
import { discoverClaudeNativeAssets } from "./native.js";
import { ClaudeAuth } from "./auth.js";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  invalidArgument,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListNativeSessionsOptions,
  type HarnessReadHistoryOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { LineTransport, ensureDir, isExecutableFile, runProcess, spawnOwned, stopOwned } from "@vortex-of-ai/ai-tide-core";
import { adapterMethods, serveHarnessAdapter } from "@vortex-of-ai/ai-tide-core/adapter";
import {
  appendExtraDirArgs,
  buildClaudeEnv,
  prepareSessionArtifacts,
  resolveClaudePermissionModeFlag,
} from "./artifacts.js";
import { CLAUDE_TARGET_ID, claudeLocation, claudeLoginStatus, discoverClaudeExecutables, shareClaudeLogin } from "./location.js";
import { ClaudeStreamSession } from "./session.js";
import { claudeConfigDir, listClaudeSessions, preserveClaudeHistory, readClaudeHistory, restoreClaudeHistory } from "./transcript.js";
import { readUsage } from "./usage.js";
import { readClaudeOfflineQuota } from "./quota.js";

export { CLAUDE_TARGET_ID };

const CLAUDE_CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  openTui: true,
  tuiResume: true,
  releaseTier: "ga",
  quotaMode: "offline",
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  steer: true,
  history: true,
  mcp: true,
  skills: true,
  skillInjection: "native-directory",
  toolFreeSessions: true,
  modelOverride: true,
  permissionModes: ["read-only", "edits", "full-access"],
  reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  isolatedProfile: true,
  identityLogin: true,
  subscriptionOAuth: false,
  supportedModelProtocols: ["anthropic-messages"],
});

function parseClaudeVersion(output: string): string | null {
  const match = /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

function isSupportedClaudeVersion(version: string): boolean {
  const major = Number.parseInt(version.split(".")[0] ?? "", 10);
  return Number.isFinite(major) && major >= 2;
}

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly cliVersionRange = ">=2.0.0";
  readonly targetId = CLAUDE_TARGET_ID;
  readonly readUsage = readUsage;
  readonly readQuotaOffline = readClaudeOfflineQuota;
  readonly displayName = "Claude (Desktop / CLI)";
  readonly kind = "cli" as const;
  readonly capabilities = { ...CLAUDE_CAPABILITIES, workspaceSandboxLaunch: true };
  readonly prepareTuiLaunch = prepareTuiLaunch;
  readonly loginSharing = "link" as const;
  resolveLocation = claudeLocation;
  discoverNativeAssets = discoverClaudeNativeAssets;
  shareLogin = shareClaudeLogin;
  loginStatus = claudeLoginStatus;
  private readonly auth = new ClaudeAuth();
  authStart: NonNullable<HarnessAdapter["authStart"]> = (options) => this.auth.login(options);
  authCancel: NonNullable<HarnessAdapter["authCancel"]> = ({ flowId }) => this.auth.cancel(flowId);
  authLogout: NonNullable<HarnessAdapter["authLogout"]> = (options) => this.auth.logout(options);
  onAuthEvent: NonNullable<HarnessAdapter["onAuthEvent"]> = (listener) => this.auth.onEvent(listener);

  async discover(): Promise<HarnessInstallation[]> {
    const executables = await discoverClaudeExecutables();
    return Promise.all(executables.map((entryPath) => this.probe(entryPath)));
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolve(entryPath);
    if (!(await isExecutableFile(target))) {
      return {
        targetId: this.targetId,
        displayName: this.displayName,
        kind: this.kind,
        entryPath: target,
        version: null,
        available: false,
        reason: "ENTRY_NOT_EXECUTABLE",
      };
    }

    const result = await runProcess(target, ["--version"], { timeoutMs: 4_000 });
    const version = result.code === 0 ? parseClaudeVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        targetId: this.targetId,
        displayName: this.displayName,
        kind: this.kind,
        entryPath: target,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }

    const supported = isSupportedClaudeVersion(version);
    return {
      targetId: this.targetId,
      displayName: this.displayName,
      kind: this.kind,
      entryPath: target,
      version,
      available: supported,
      ...(!supported ? { reason: "Supported CLI versions: " + this.cliVersionRange } : {}),
    };
  }

  readHistory(options: HarnessReadHistoryOptions) {
    return readClaudeHistory(claudeConfigDir(options.environment), options.nativeSessionId, options, options.environment?.stateDir);
  }

  listNativeSessions(options: HarnessListNativeSessionsOptions) {
    return listClaudeSessions(options);
  }

  private async resolveSessionArgs(
    options: HarnessSessionOptions,
    configDir = claudeConfigDir(options.environment),
  ): Promise<{ nativeSessionId: string; args: string[] }> {
    const nativeSessionId =
      options.action === "resume" ? options.nativeSessionId?.trim() : randomUUID();
    if (!nativeSessionId) {
      throw invalidArgument("Resuming a Claude session requires nativeSessionId.");
    }
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--replay-user-messages",
      "--include-partial-messages",
      "--setting-sources",
      options.omitTools ? "" : "user,project,local",
    ];
    if (options.omitTools) {
      if (options.mcpServers?.length || options.skills?.length)
        throw invalidArgument("A tool-free Claude session cannot mount MCP servers or skills.");
      args.push("--tools", "", "--strict-mcp-config", "--disallowedTools", "mcp__*",
        "--safe-mode", "--disable-slash-commands", "--no-chrome");
    } else {
      const requestedMode = options.assessmentWorkspace ? undefined : options.permissionMode;
      const permissionMode = requestedMode && requestedMode !== "inherit"
        ? { "read-only": "plan", edits: "acceptEdits", "full-access": "bypassPermissions" }[requestedMode]
        : await resolveClaudePermissionModeFlag(configDir, options.cwd);
      if (permissionMode) args.push("--permission-mode", permissionMode);
      if (options.mcpServers?.length === 0) args.push("--strict-mcp-config");
    }
    args.push(options.action === "resume" ? "--resume" : "--session-id", nativeSessionId);
    if (options.model) args.push("--model", options.model);
    if (options.reasoningEffort) args.push("--effort", options.reasoningEffort);
    if (!options.omitTools) appendExtraDirArgs(args, options.cwd, options.extraDirs);
    return { nativeSessionId, args };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    const { args } = await this.resolveSessionArgs(options);
    if (options.modelEndpoint?.baseUrl) {
      // Protect gateway routing in standalone launch plans without placing API keys in process argv.
      args.push(
        "--settings",
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: options.modelEndpoint.baseUrl, ANTHROPIC_AUTH_TOKEN: "" } }),
      );
    }
    return {
      command: resolve(options.entryPath),
      args,
      cwd: resolve(options.cwd),
      env: buildClaudeEnv(options),
    };
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const configDir = claudeConfigDir(options.environment);
    const accountDir = options.environment?.accountDir;
    const historyDir = accountDir ? options.environment?.stateDir : undefined;
    const { nativeSessionId, args } = await this.resolveSessionArgs(options, configDir);
    await ensureDir(configDir);
    if (options.environment?.tempDir) await ensureDir(options.environment.tempDir);

    const artifacts = await prepareSessionArtifacts(options);
    if (artifacts.settingsPath) {
      args.push("--settings", artifacts.settingsPath);
    }
    if (artifacts.mcpConfigPath) {
      args.push("--mcp-config", artifacts.mcpConfigPath, "--strict-mcp-config");
      if (artifacts.allowedTools.length > 0) {
        args.push("--allowedTools", artifacts.allowedTools.join(","));
      }
    }
    if (artifacts.systemPromptPath) {
      args.push("--append-system-prompt-file", artifacts.systemPromptPath);
    }
    if (artifacts.pluginDir) {
      args.push("--plugin-dir", artifacts.pluginDir);
    }

    let child: ChildProcess;
    let restored = false;
    try {
      if (options.action === "resume" && historyDir)
        restored = await restoreClaudeHistory(configDir, historyDir, nativeSessionId);
      const command = resolve(options.entryPath);
      const { SHIKO_SANDBOX_EXEC: launcher, SHIKO_SANDBOX_WRITE_BOUNDARY: _writeBoundary, SHIKO_SANDBOX_TMP_ROOT: _tempRoot, ...env } = buildClaudeEnv(options);
      child = await spawnOwned(launcher ?? command, launcher ? [command, ...args] : args, {
        cwd: resolve(options.cwd),
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (!child.stdin || !child.stdout) {
        await stopOwned(child);
        throw unavailable("Failed to open stdio pipes for Claude Code.");
      }
    } catch (error) {
      if (restored && historyDir) await preserveClaudeHistory(configDir, historyDir, nativeSessionId, true).catch(() => undefined);
      await rm(artifacts.tempDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    child.stderr?.resume();
    const transport = new LineTransport({ input: child.stdout, output: child.stdin });
    const session = new ClaudeStreamSession({
      child,
      transport,
      nativeSessionId,
      configDir,
      tempDir: artifacts.tempDir,
      historyDir,
      isGateway: Boolean(options.modelEndpoint),
    });
    if (accountDir) await session.waitReady(Math.min(options.timeoutMs ?? 2_000, 2_000));
    return session;
  }
}

export function createClaudeCodeAdapter(): ClaudeCodeAdapter {
  return new ClaudeCodeAdapter();
}

export const claudeCodeAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.claude-code",
    name: "Claude (Desktop / CLI) Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Claude Desktop / Claude Code CLI via stream-json.",
    kind: "harness-adapter",
    capabilities: [
      {
        name: HARNESS_ADAPTER_CAPABILITY,
        version: 1,
        methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.usage.read", "adapter.quota.readOffline", "adapter.session.fileSize"],
      },
    ],
  },
  activate(context) {
    return serveHarnessAdapter(createClaudeCodeAdapter(), context);
  },
};

export default claudeCodeAdapterPlugin;
