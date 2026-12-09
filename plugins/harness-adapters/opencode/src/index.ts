import { prepareTuiLaunch } from "./tui.js";
import { discoverOpenCodeNativeAssets } from "./native.js";
import { OpenCodeV2 } from "./v2/index.js";
import { logoutOpenCodeV2, openCodeV2LoginStatus, shareOpenCodeV2Login, startOpenCodeV2Auth } from "./v2/auth.js";
import { nativeOpenCodeEnv, openCodeV2Location } from "./v2/location.js";
import { openCodeEnv } from "./shared.js";
import { logoutOpenCode, startOpenCodeAuth } from "./auth.js";
import { adapterMethods, checkNativeSessionId, commonCliExtraDirs, pageHistory, serveHarnessAdapter } from "@vortex-of-ai/ai-tide-core/adapter";
import { asRecord, asString, mapOpenCodeMessages } from "./transcript.js";
import { OPENCODE_TARGET_ID, openCodeLocation, openCodeLoginStatus, shareOpenCodeLogin } from "./location.js";
import { reconcileOpenCodeAccountAuth } from "./account-auth.js";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  invalidArgument,
  notSupported,
  timeoutError,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessAuthLogoutOptions,
  type HarnessAuthStartOptions,
  type HarnessAuthStartResult,
  type HarnessLocationOptions,
  type HarnessLoginShareOptions,
  type HarnessLoginStatusOptions,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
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
  openTui: true,
  tuiResume: true,
  releaseTier: "ga",
  nativeCommands: [{ name: "compact", description: "压缩当前 OpenCode 会话", dispatch: "rpc", source: "builtin" }],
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

const CLI_VERSION_RANGE = "1.19.x || >=2.3.2 <3.0.0";

function supportedMajor(version: string | null) {
  const parts = /^(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z.-]+)?$/.exec(version ?? "");
  if (!parts) return;
  const [, major, minor, patch] = parts.map(Number);
  if (major === 1 && minor === 19) return 1;
  if (major === 2 && (minor > 3 || (minor === 3 && patch >= 2))) return 2;
}

async function readVersion(entryPath: string, timeoutMs = 4_000, env?: Record<string, string>) {
  const result = await runProcess(entryPath, ["--version"], { timeoutMs, env });
  return { version: result.code === 0 ? parseOpenCodeVersion(result.stdout + "\n" + result.stderr) : null, timedOut: result.timedOut };
}

async function runtimeMajor(entryPath: string, installedVersion?: string | null) {
  const version = installedVersion ?? (await readVersion(entryPath)).version;
  const major = supportedMajor(version);
  if (version && !major) throw notSupported(`OpenCode ${version} is unsupported. Supported CLI versions: ${CLI_VERSION_RANGE}.`);
  return major;
}

function installationMajor(installation?: HarnessInstallation) {
  if (installation?.targetId !== OPENCODE_TARGET_ID) return;
  return runtimeMajor(installation.entryPath, installation.version);
}

async function detectOpenCodeConfigDir(entryPath: string, major: 1 | 2): Promise<string | null> {
  const args = major === 2 ? ["debug", "paths", "config"] : ["debug", "paths"];
  const result = await runProcess(entryPath, args, { timeoutMs: 4_000, ...(major === 2 ? { env: nativeOpenCodeEnv() } : {}) });
  if (result.code !== 0 || result.timedOut) return null;
  const dir = major === 2 ? result.stdout.trim() : /^\s*config\s+(.+?)\s*$/m.exec(result.stdout)?.[1]?.trim();
  return dir && isAbsolute(dir) && !/[\r\n]/.test(dir) ? dir : null;
}

export class OpenCodeAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  private readonly v2 = new OpenCodeV2();
  readonly targetId = OPENCODE_TARGET_ID;
  readonly readUsage = readUsage;
  readonly displayName = "OpenCode CLI";
  readonly kind = "cli" as const;
  readonly capabilities = { ...OPENCODE_CAPABILITIES, workspaceSandboxLaunch: true };
  readonly prepareTuiLaunch = prepareTuiLaunch;
  readonly loginSharing = "link" as const;
  discoverNativeAssets = discoverOpenCodeNativeAssets;

  async resolveLocation(options: HarnessLocationOptions) {
    return await installationMajor(options.installation) === 2
      ? openCodeV2Location(options) : openCodeLocation(options);
  }

  async shareLogin(options: HarnessLoginShareOptions) {
    const installation = options.installation;
    return installation && await installationMajor(installation) === 2
      ? shareOpenCodeV2Login(options, installation) : shareOpenCodeLogin(options);
  }

  async loginStatus(options: HarnessLoginStatusOptions) {
    const installation = options.installation;
    return installation && await installationMajor(installation) === 2
      ? openCodeV2LoginStatus(installation.entryPath, options.environment) : openCodeLoginStatus(options);
  }

  async authStart(options: HarnessAuthStartOptions): Promise<HarnessAuthStartResult> {
    return await installationMajor(options.installation) === 2
      ? startOpenCodeV2Auth(options) : startOpenCodeAuth(options);
  }

  async authLogout(options: HarnessAuthLogoutOptions) {
    const installation = options.installation;
    return installation && await installationMajor(installation) === 2
      ? logoutOpenCodeV2(installation, options.environment) : logoutOpenCode(options);
  }

  // The host owns the interactive terminal.
  authCancel = async () => ({ cancelled: false });

  async listModels({ entryPath, environment, timeoutMs = 5_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const target = resolve(entryPath);
    const env = openCodeEnv(environment);
    const deadline = Date.now() + timeoutMs;
    const { version, timedOut } = await readVersion(target, timeoutMs, env);
    if (timedOut) throw timeoutError("OpenCode model discovery timed out.");
    if (supportedMajor(version) !== 1) throw notSupported("Standalone model discovery requires OpenCode v1.");
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeoutError("OpenCode model discovery timed out.");
    const result = await runProcess(target, ["models"], { cwd: env.HOME ?? homedir(), env, timeoutMs: remaining });
    if (result.timedOut) throw timeoutError("OpenCode model discovery timed out.");
    if (result.code !== 0) throw unavailable("OpenCode could not list models.");
    const models = result.stdout.split(/\r?\n/).flatMap(line => {
      const id = line.trim();
      const match = /^([^/\s]+)\/\S+$/.exec(id);
      return match ? [{ id, providerId: match[1] }] : [];
    });
    return { models, source: "cli" };
  }

  async discover(): Promise<HarnessInstallation[]> {
    const extraDirs = process.platform === "win32" ? [] : [join(homedir(), ".opencode", "bin"), ...commonCliExtraDirs()];
    const executables = await findPathExecutables(["opencode"], { extraDirs });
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

    const { version, timedOut } = await readVersion(target);
    const major = supportedMajor(version);
    return {
      targetId: this.targetId,
      displayName: this.displayName,
      kind: this.kind,
      entryPath: target,
      version,
      available: major !== undefined,
      ...(major ? { configDir: await detectOpenCodeConfigDir(target, major) } :
        { reason: version ? "Supported CLI versions: " + this.cliVersionRange : timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED" }),
    };
  }

  async readHistory(options: HarnessReadHistoryOptions) {
    if (await runtimeMajor(options.entryPath) === 2) return this.v2.readHistory(options);
    const nativeSessionId = checkNativeSessionId(options.nativeSessionId);
    if (nativeSessionId.startsWith("-")) throw invalidArgument("Invalid OpenCode session ID.");
    const { cwd } = options;
    const directory = cwd && (await stat(cwd).catch(() => undefined))?.isDirectory() ? cwd : tmpdir();
    const exported = await runProcess(options.entryPath, ["export", nativeSessionId, "--pure"], {
      cwd: directory, env: openCodeEnv(options.environment), timeoutMs: 10_000, maxOutputBytes: 32 * 1024 * 1024,
    });
    if (exported.timedOut) throw timeoutError("OpenCode export timed out.");
    if (exported.stdoutTruncated) throw unavailable("OpenCode 离线导出超过 32 MiB，请打开活跃会话查看该记录。");
    if (exported.code !== 0 || !exported.stdout.trim()) throw unavailable("OpenCode could not export session history.");
    const data = asRecord(JSON.parse(exported.stdout));
    if (!Array.isArray(data?.messages)) throw unavailable("OpenCode export did not return session messages.");
    return pageHistory(mapOpenCodeMessages(data.messages), options);
  }

  async listNativeSessions(options: HarnessListNativeSessionsOptions) {
    if (await runtimeMajor(options.entryPath) === 2) return this.v2.listNativeSessions(options);
    const { cwd, limit = 50 } = options;
    // A project may also contain sessions outside the requested workspace subtree.
    const listed = await runProcess(options.entryPath, ["session", "list", "--format", "json", `--max-count=${cwd ? -1 : limit}`, "--pure"], {
      cwd, env: openCodeEnv(options.environment), timeoutMs: 5_000, ...(cwd ? { maxOutputBytes: 32 * 1024 * 1024 } : {}),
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
    if (options.omitTools) throw notSupported("OpenCode cannot guarantee a tool-free session.", { code: "ADAPTER_TOOL_FREE_UNSUPPORTED" });
    if (await runtimeMajor(options.entryPath) === 2) return this.v2.prepareLaunch(options);
    return this.prepareHttpLaunch(options);
  }

  private async prepareHttpLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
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
    if (!envOverrides.TMPDIR && options.environment?.tempDir) {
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
    if (options.omitTools) throw notSupported("OpenCode cannot guarantee a tool-free session.", { code: "ADAPTER_TOOL_FREE_UNSUPPORTED" });
    const major = await runtimeMajor(options.entryPath);
    if (major === 2) return this.v2.openSession(options);
    const { accountDir, dataDir } = options.environment ?? {};
    if (accountDir && dataDir) await reconcileOpenCodeAccountAuth(accountDir, dataDir);
    const launch = await this.prepareHttpLaunch(options);
    const portArgIndex = launch.args.indexOf("--port");
    const port = Number(launch.args[portArgIndex + 1]);
    const password = launch.env.OPENCODE_SERVER_PASSWORD;
    const baseUrl = `http://${LOOPBACK_HOST}:${port}`;
    const authHeader = `Basic ${Buffer.from(`${SERVER_USERNAME}:${password}`, "utf8").toString("base64")}`;

    const { command, args, cwd, env: { SHIKO_SANDBOX_EXEC: launcher, SHIKO_SANDBOX_WRITE_BOUNDARY: _writeBoundary, SHIKO_SANDBOX_TMP_ROOT: _tempRoot, ...env } } = launch;
    const child = await spawnOwned(launcher ?? command, launcher ? [command, ...args] : args, {
      cwd,
      env,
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
    description: "Harness adapter plugin for OpenCode CLI via v1 HTTP and v2 ACP.",
    kind: "harness-adapter",
    capabilities: [
      {
        name: HARNESS_ADAPTER_CAPABILITY,
        version: 1,
        methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.usage.read", "adapter.session.command"],
      },
    ],
  },
  activate(context) { return serveHarnessAdapter(createOpenCodeAdapter(), context); },
};

export default openCodeAdapterPlugin;
