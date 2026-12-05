import { discoverOpenCodeNativeAssets } from "./native.js";
import { logoutOpenCode, startOpenCodeAuth } from "./auth.js";
import { adapterMethods, checkNativeSessionId, pageHistory, serveHarnessAdapter } from "@vortex-of-ai/ai-tide-core/adapter";
import { asRecord, asString, mapOpenCodeMessages } from "./transcript.js";
import { OPENCODE_TARGET_ID, openCodeLocation, openCodeLoginStatus, shareOpenCodeLogin } from "./location.js";
import { reconcileOpenCodeAccountAuth } from "./account-auth.js";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  invalidArgument,
  timeoutError,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessEnvironmentSpec,
  type HarnessListNativeSessionsOptions,
  type HarnessReadHistoryOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import {
  buildIsolatedEnv,
  ensureDir,
  findPathExecutables,
  isExecutableFile,
  isPathWithin,
  runProcess,
  spawnOwned,
  stopOwned,
} from "@vortex-of-ai/ai-tide-core";
import { buildOpenCodeConfigContent, chooseLoopbackPort, LOOPBACK_HOST, MODEL_KEY_ENV, SERVER_USERNAME } from "./launch.js";
import { OpenCodeHttpSession } from "./session.js";
import { readUsage } from "./usage.js";

export { OPENCODE_TARGET_ID };

const OPENCODE_CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  nativeCommands: [{ name: "compact", description: "压缩当前 OpenCode 会话", dispatch: "rpc", source: "builtin" }],
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  history: true,
  mcp: true,
  skills: true,
  modelOverride: true,
  isolatedProfile: true,
  identityLogin: true,
  subscriptionOAuth: false,
  steer: true,
  supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
});

function parseOpenCodeVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|GitHub Copilot CLI|openclaw)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

function historyEnv(environment?: HarnessEnvironmentSpec) {
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: environment?.homeDir ?? environment?.env?.HOME,
    XDG_CONFIG_HOME: environment?.configDir ?? environment?.env?.XDG_CONFIG_HOME,
    XDG_DATA_HOME: environment?.dataDir ?? environment?.env?.XDG_DATA_HOME,
    XDG_STATE_HOME: environment?.stateDir ?? environment?.env?.XDG_STATE_HOME,
    XDG_CACHE_HOME: environment?.cacheDir ?? environment?.env?.XDG_CACHE_HOME,
    TMPDIR: environment?.tempDir ?? environment?.env?.TMPDIR,
  });
}

async function detectOpenCodeConfigDir(entryPath: string): Promise<string | null> {
  const result = await runProcess(entryPath, ["debug", "paths"], { timeoutMs: 4_000 });
  if (result.error || result.timedOut) return null;
  const match = /^\s*config\s+(.+?)\s*$/m.exec(result.stdout);
  const dir = match?.[1]?.trim();
  return dir && isAbsolute(dir) ? dir : null;
}

export class OpenCodeAdapter implements HarnessAdapter {
  readonly cliVersionRange = "1.19.x";
  readonly targetId = OPENCODE_TARGET_ID;
  readonly readUsage = readUsage;
  readonly displayName = "OpenCode CLI";
  readonly kind = "cli" as const;
  readonly capabilities = OPENCODE_CAPABILITIES;
  readonly loginSharing = "link" as const;
  resolveLocation = openCodeLocation;
  discoverNativeAssets = discoverOpenCodeNativeAssets;
  shareLogin = shareOpenCodeLogin;
  loginStatus = openCodeLoginStatus;
  authStart = startOpenCodeAuth;
  authLogout = logoutOpenCode;
  // The host owns the interactive terminal.
  authCancel = async () => ({ cancelled: false });

  async discover(): Promise<HarnessInstallation[]> {
    const executables = await findPathExecutables(["opencode"]);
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
    const output = `${result.stdout}\n${result.stderr}`;
    const version = result.code === 0 ? parseOpenCodeVersion(output) : null;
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

    const configDir = await detectOpenCodeConfigDir(target);
    return {
      targetId: this.targetId,
      displayName: this.displayName,
      kind: this.kind,
      entryPath: target,
      version,
      available: version.split(".").slice(0, 2).join(".") === "1.19",
      ...(version.split(".").slice(0, 2).join(".") !== "1.19" ? { reason: "Supported CLI versions: " + this.cliVersionRange } : {}),
      configDir,
    };
  }

  async readHistory(options: HarnessReadHistoryOptions) {
    const nativeSessionId = checkNativeSessionId(options.nativeSessionId);
    if (nativeSessionId.startsWith("-")) throw invalidArgument("Invalid OpenCode session ID.");
    const { cwd } = options;
    const directory = cwd && (await stat(cwd).catch(() => undefined))?.isDirectory() ? cwd : tmpdir();
    const exported = await runProcess(options.entryPath, ["export", nativeSessionId, "--pure"], {
      cwd: directory, env: historyEnv(options.environment), timeoutMs: 10_000, maxOutputBytes: 32 * 1024 * 1024,
    });
    if (exported.timedOut) throw timeoutError("OpenCode export timed out.");
    if (exported.stdoutTruncated) throw unavailable("OpenCode 离线导出超过 32 MiB，请打开活跃会话查看该记录。");
    if (exported.code !== 0 || !exported.stdout.trim()) throw unavailable("OpenCode could not export session history.");
    const data = asRecord(JSON.parse(exported.stdout));
    if (!Array.isArray(data?.messages)) throw unavailable("OpenCode export did not return session messages.");
    return pageHistory(mapOpenCodeMessages(data.messages), options);
  }

  async listNativeSessions(options: HarnessListNativeSessionsOptions) {
    const { cwd, limit = 50 } = options;
    // A project may also contain sessions outside the requested workspace subtree.
    const listed = await runProcess(options.entryPath, ["session", "list", "--format", "json", `--max-count=${cwd ? -1 : limit}`, "--pure"], {
      cwd, env: historyEnv(options.environment), timeoutMs: 5_000, ...(cwd ? { maxOutputBytes: 32 * 1024 * 1024 } : {}),
    });
    if (listed.timedOut) throw timeoutError("OpenCode session listing timed out.");
    if (listed.code !== 0 || listed.stdoutTruncated) throw unavailable("OpenCode could not list native sessions.");
    if (!listed.stdout.trim()) return [];
    const rows: unknown = JSON.parse(listed.stdout);
    if (!Array.isArray(rows)) throw unavailable("OpenCode session listing was invalid.");
    return rows.flatMap((item) => {
      const row = asRecord(item), nativeSessionId = asString(row?.id), directory = asString(row?.directory) ?? undefined;
      if (!nativeSessionId || !row || (cwd && (!directory || !isAbsolute(directory) || !isPathWithin(cwd, directory)))) return [];
      return [{
        targetId: this.targetId, nativeSessionId, title: asString(row.title) ?? undefined, cwd: directory,
        updatedAt: typeof row.updated === "number" ? new Date(row.updated).toISOString() : undefined,
        createdAt: typeof row.created === "number" ? new Date(row.created).toISOString() : undefined,
      }];
    }).slice(0, limit);
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    const port = await chooseLoopbackPort();
    const password = randomBytes(24).toString("hex");
    const envOverrides: Record<string, string | undefined> = {
      ...options.environment?.env,
      OPENCODE_SERVER_USERNAME: SERVER_USERNAME,
      OPENCODE_SERVER_PASSWORD: password,
    };

    if (options.environment?.homeDir) {
      envOverrides.HOME = await ensureDir(options.environment.homeDir);
    }
    if (options.environment?.configDir) {
      envOverrides.XDG_CONFIG_HOME = await ensureDir(options.environment.configDir);
    }
    if (options.environment?.dataDir) {
      envOverrides.XDG_DATA_HOME = await ensureDir(options.environment.dataDir);
    }
    if (options.environment?.stateDir) {
      envOverrides.XDG_STATE_HOME = await ensureDir(options.environment.stateDir);
    }
    if (options.environment?.cacheDir) {
      envOverrides.XDG_CACHE_HOME = await ensureDir(options.environment.cacheDir);
    }
    if (options.environment?.tempDir) {
      envOverrides.TMPDIR = await ensureDir(options.environment.tempDir);
    }

    const configContent = buildOpenCodeConfigContent(options, envOverrides);
    if (configContent) {
      envOverrides.OPENCODE_CONFIG_CONTENT = JSON.stringify(configContent);
    }

    return {
      command: resolve(options.entryPath),
      args: ["serve", "--hostname", LOOPBACK_HOST, "--port", String(port)],
      cwd: resolve(options.cwd),
      env: buildIsolatedEnv(process.env, envOverrides),
    };
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const { accountDir, dataDir } = options.environment ?? {};
    if (accountDir && dataDir) await reconcileOpenCodeAccountAuth(accountDir, dataDir);
    const launch = await this.prepareLaunch(options);
    const portArgIndex = launch.args.indexOf("--port");
    const port = Number(launch.args[portArgIndex + 1]);
    const password = launch.env.OPENCODE_SERVER_PASSWORD;
    const baseUrl = `http://${LOOPBACK_HOST}:${port}`;
    const authHeader = `Basic ${Buffer.from(`${SERVER_USERNAME}:${password}`, "utf8").toString("base64")}`;

    const child = await spawnOwned(launch.command, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      stdio: ["ignore", "ignore", "pipe"],
    });

    let stderrLog = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrLog = (stderrLog + chunk).slice(-4096);
    });

    const startTimeoutMs = options.timeoutMs ?? 12_000;
    const deadline = Date.now() + startTimeoutMs;

    try {
      while (Date.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null) {
          throw unavailable(
            `OpenCode server exited before becoming healthy (code=${child.exitCode}): ${stderrLog.trim()}`,
          );
        }
        try {
          const healthRes = await fetch(`${baseUrl}/global/health`, {
            headers: { authorization: authHeader, accept: "application/json" },
            signal: AbortSignal.timeout(1_500),
          });
          if (healthRes.ok) {
            const payload = asRecord(await healthRes.json().catch(() => null));
            if (payload?.healthy !== false) break;
          }
        } catch {
          // keep polling until ready
        }
        await new Promise((r) => setTimeout(r, 120));
      }

      if (Date.now() >= deadline) {
        throw timeoutError(`OpenCode server did not become healthy within ${startTimeoutMs}ms.`);
      }

      let sessionId: string;
      if (options.action === "resume") {
        if (!options.nativeSessionId?.trim()) {
          throw invalidArgument("Resuming an OpenCode session requires nativeSessionId.");
        }
        const requested = options.nativeSessionId.trim();
        const res = await fetch(`${baseUrl}/session/${encodeURIComponent(requested)}`, {
          headers: { authorization: authHeader, accept: "application/json" },
          signal: AbortSignal.timeout(startTimeoutMs),
        });
        if (!res.ok) {
          throw unavailable(`Could not resume OpenCode session "${requested}" (HTTP ${res.status}).`);
        }
        const data = asRecord(await res.json());
        sessionId = asString(data?.id) ?? requested;
      } else {
        const res = await fetch(`${baseUrl}/session`, {
          method: "POST",
          headers: {
            authorization: authHeader,
            accept: "application/json",
            "content-type": "application/json",
          },
          body: "{}",
          signal: AbortSignal.timeout(startTimeoutMs),
        });
        if (!res.ok) {
          throw unavailable(`Could not create OpenCode session (HTTP ${res.status}).`);
        }
        const data = asRecord(await res.json());
        const id = asString(data?.id);
        if (!id) throw unavailable("OpenCode did not return a session id.");
        sessionId = id;
      }

      const session = new OpenCodeHttpSession({
        child,
        baseUrl,
        username: SERVER_USERNAME,
        password,
        nativeSessionId: sessionId,
        requestTimeoutMs: options.timeoutMs ?? 30_000,
        systemPrompt: options.systemPrompt,
        reasoningEffort: options.reasoningEffort,
        reconcileAuth: accountDir && dataDir ? () => reconcileOpenCodeAccountAuth(accountDir, dataDir, true) : undefined,
        model: asString(asRecord(JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT ?? '{}'))?.model) ?? undefined,
      });
      await session.discoverCommands();
      return session;
    } catch (error) {
      await stopOwned(child);
      throw error;
    }
  }
}

export function createOpenCodeAdapter(): OpenCodeAdapter {
  return new OpenCodeAdapter();
}

export const openCodeAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.opencode",
    name: "OpenCode CLI Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for OpenCode CLI via loopback `opencode serve`.",
    kind: "harness-adapter",
    capabilities: [
      {
        name: HARNESS_ADAPTER_CAPABILITY,
        version: 1,
        methods: [...adapterMethods, "adapter.usage.read", "adapter.session.command"],
      },
    ],
  },
  activate(context) { return serveHarnessAdapter(createOpenCodeAdapter(), context); },
};

export default openCodeAdapterPlugin;
