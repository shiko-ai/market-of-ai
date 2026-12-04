import { realpath } from "node:fs/promises";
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
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListNativeSessionsOptions,
  type HarnessNativeSessionSummary,
  type HarnessReadHistoryOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, findPathExecutables, isExecutableFile, runProcess } from "@vortex-of-ai/ai-tide-core";
import { adapterMethods, pageHistory, serveHarnessAdapter } from "@vortex-of-ai/ai-tide-core/adapter";
import { shareZcodeLogin, zcodeLocation, zcodeLoginStatus } from "./location.js";
import { connectZcodeAppServer } from "./protocol.js";
import { mapZcodeMessages, ZcodeSession } from "./session.js";
import {
  asRecord,
  asString,
  MACOS_ZCODE_BUNDLE_PATHS,
  resolveZcodeEntryPath,
  ZCODE_APP_ENTRY_REL,
  ZCODE_TARGET_ID,
  zcodeCommandAndArgs,
  zcodeEnv,
  zcodeExtraDirs,
} from "./shared.js";

export { ZCODE_TARGET_ID };

const CLI_VERSION_RANGE = ">=0.16.0";

const ZCODE_CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  history: true,
  mcp: false,
  skills: false,
  modelOverride: true,
  isolatedProfile: true,
  identityLogin: false,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: ["openai-chat", "anthropic-messages"],
  appBundleEntries: [ZCODE_APP_ENTRY_REL],
});

export function parseZcodeVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|kimi|GitHub Copilot CLI)\b/i.test(output)) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedZcodeVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((n) => Number.parseInt(n, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 16);
}

export class ZcodeAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = ZCODE_TARGET_ID;
  readonly displayName = "ZCode (Desktop / CLI)";
  readonly kind = "cli" as const;
  readonly capabilities = ZCODE_CAPABILITIES;
  readonly loginSharing = "link" as const;

  resolveLocation = zcodeLocation;
  shareLogin = shareZcodeLogin;
  loginStatus = zcodeLoginStatus;

  async discover(): Promise<HarnessInstallation[]> {
    const candidates = [
      ...(await findPathExecutables(["zcode"], { extraDirs: zcodeExtraDirs() })),
      ...(process.platform === "darwin" ? MACOS_ZCODE_BUNDLE_PATHS : []),
    ];
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const candidate of candidates) {
      if (!(await isExecutableFile(candidate))) continue;
      const canonical = await realpath(candidate).catch(() => resolve(candidate));
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      unique.push(candidate);
    }
    return Promise.all(unique.map((entryPath) => this.probe(entryPath)));
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolveZcodeEntryPath(entryPath);
    const base = { targetId: this.targetId, displayName: this.displayName, kind: this.kind, entryPath: target };
    if (!(await isExecutableFile(target))) {
      return { ...base, version: null, available: false, reason: "ENTRY_NOT_EXECUTABLE" };
    }
    const { command, args } = zcodeCommandAndArgs(target, ["--version"]);
    const result = await runProcess(command, args, { env: zcodeEnv(target), timeoutMs: 5_000 });
    const version = result.code === 0 ? parseZcodeVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    const supported = isSupportedZcodeVersion(version);
    return {
      ...base,
      version,
      available: supported,
      ...(!supported ? { reason: "Supported CLI versions: " + this.cliVersionRange } : {}),
      configDir: join(homedir(), ".zcode"),
    };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    const environment = options.environment;
    for (const dir of new Set([environment?.homeDir, environment?.configDir, environment?.dataDir, environment?.tempDir])) {
      if (dir) await ensureDir(dir);
    }
    const cwd = resolve(options.cwd);
    const { command, args } = zcodeCommandAndArgs(options.entryPath, ["app-server", "--cwd", cwd]);
    const env = zcodeEnv(options.entryPath, environment);
    return { command, args, cwd, env };
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const client = await connectZcodeAppServer(plan, options.timeoutMs ?? 15_000);
    try {
      const workspace = { workspacePath: plan.cwd, workspaceKey: plan.cwd };
      const resume = options.action === "resume" && Boolean(options.nativeSessionId?.trim());
      const res = asRecord(
        resume
          ? await client.call("session/resume", { sessionId: options.nativeSessionId!.trim(), workspace })
          : await client.call("session/create", {
              workspace,
              mode: "yolo",
              ...(options.reasoningEffort && options.reasoningEffort !== "default"
                ? { thoughtLevel: options.reasoningEffort }
                : {}),
            }),
      );
      const sessionObj = asRecord(res?.session);
      const nativeSessionId = resume
        ? options.nativeSessionId!.trim()
        : (asString(sessionObj?.sessionId) ?? asString(res?.sessionId));
      if (!nativeSessionId) {
        throw unavailable("ZCode did not return a sessionId.");
      }
      await client.call("session/subscribe", {
        sessionId: nativeSessionId,
        deliveryKind: "desktop-continuous",
      });
      return new ZcodeSession(client, nativeSessionId);
    } catch (error) {
      await client.stop();
      throw error;
    }
  }

  async listNativeSessions(options: HarnessListNativeSessionsOptions): Promise<HarnessNativeSessionSummary[]> {
    const cwd = resolve(options.cwd ?? homedir());
    const { command, args } = zcodeCommandAndArgs(options.entryPath, ["app-server", "--cwd", cwd]);
    const client = await connectZcodeAppServer({ command, args, cwd, env: zcodeEnv(options.entryPath, options.environment) }, 12_000);
    try {
      const res = asRecord(await client.call("session/list", {
        ...(options.cwd ? { workspace: { workspacePath: cwd, workspaceKey: cwd } } : {}),
        ...(options.limit ? { limit: options.limit } : {}),
      }));
      const rows = Array.isArray(res?.sessions) ? res.sessions : [];
      return rows.flatMap((row): HarnessNativeSessionSummary[] => {
        const rec = asRecord(row);
        const id = asString(rec?.sessionId) ?? asString(rec?.id);
        if (!id) return [];
        return [{
          targetId: ZCODE_TARGET_ID,
          nativeSessionId: id,
          title: asString(rec?.title) ?? undefined,
          cwd: asString(asRecord(rec?.workspace)?.workspacePath) ?? asString(rec?.directory) ?? undefined,
        }];
      });
    } finally {
      await client.stop();
    }
  }

  async readHistory(options: HarnessReadHistoryOptions) {
    const cwd = resolve(options.cwd ?? homedir());
    const { command, args } = zcodeCommandAndArgs(options.entryPath, ["app-server", "--cwd", cwd]);
    const client = await connectZcodeAppServer({ command, args, cwd, env: zcodeEnv(options.entryPath, options.environment) }, 12_000);
    try {
      await client.call("session/resume", {
        sessionId: options.nativeSessionId,
        workspace: { workspacePath: cwd, workspaceKey: cwd },
      });
      const res = asRecord(await client.call("session/messages", {
        sessionId: options.nativeSessionId,
        ...(options.limit ? { limit: options.limit } : {}),
      }));
      return pageHistory(mapZcodeMessages(Array.isArray(res?.messages) ? res.messages : []), options);
    } finally {
      await client.stop();
    }
  }
}

export function createZcodeAdapter(): ZcodeAdapter {
  return new ZcodeAdapter();
}

export const zcodeAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.zcode",
    name: "ZCode (Desktop / CLI) Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for ZCode CLI and ZCode Desktop bundled app-server.",
    kind: "harness-adapter",
    capabilities: [
      {
        name: HARNESS_ADAPTER_CAPABILITY,
        version: 1,
        methods: adapterMethods,
      },
    ],
  },
  activate(context) {
    return serveHarnessAdapter(createZcodeAdapter(), context);
  },
};

export default zcodeAdapterPlugin;
