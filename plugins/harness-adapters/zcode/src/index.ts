import { tuiMcpServers, tuiMcpUnsupported } from "@shiko-ai/cli-tui-core";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  failedPrecondition,
  invalidArgument,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessListNativeSessionsOptions,
  type HarnessNativeSessionSummary,
  type HarnessReadHistoryOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTuiPrepareOptions,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, findPathExecutables, isExecutableFile, isPathWithin, runProcess } from "@vortex-of-ai/ai-tide-core";
import { adapterMethods, checkNativeSessionId, composeTuiCleanups, discoverStandardNativeAssets, mountHarnessSkills, pageHistory, serveHarnessAdapter, prepareStandardCliTuiLaunch } from "@vortex-of-ai/ai-tide-core/adapter";
import { ZcodeAuthController } from "./auth.js";
import { prepareZcodeProfile, shareZcodeLogin, zcodeLocation, zcodeLoginStatus } from "./location.js";
import { connectZcodeAppServer } from "./protocol.js";
import { zcodeProtocolMcpServers } from "./mcp.js";
import { listZcodeModels, prepareZcodeCliConfig, prepareZcodeGatewayConfig, prepareZcodeTuiModelFile, seedZcodeCliConfig } from "./provider.js";
import { ZcodeSession } from "./session.js";
import { mapZcodeMessages } from "./transcript.js";
import { readZcodeUsage } from "./usage.js";
import {
  asRecord,
  asString,
  isZcodeScript,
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
  openTui: true,
  tuiResume: false,
  releaseTier: "ga",
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  history: true,
  mcp: true,
  skills: true,
  skillInjection: "native-directory",
  modelOverride: true,
  reasoningEfforts: ["off", "low", "high", "max"],
  isolatedProfile: true,
  identityLogin: true,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: ["openai-chat", "openai-responses", "anthropic-messages"],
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

function selectModel(result: Record<string, unknown> | null, { model, reasoningEffort }: HarnessSessionOptions) {
  const requested = model?.trim();
  const effort = reasoningEffort && reasoningEffort !== "default" ? reasoningEffort : undefined;
  if (!requested && !effort) return undefined;
  const settings = asRecord(asRecord(result?.settings)?.model);
  const current = asRecord(settings?.current);
  const choices = (Array.isArray(settings?.available) ? settings.available : []).flatMap((entry: unknown) => {
    const row = asRecord(entry);
    const ref = asRecord(row?.ref);
    const providerId = asString(ref?.providerId);
    const modelId = asString(ref?.modelId);
    return providerId && modelId ? [{ providerId, modelId, reasoning: asRecord(row?.reasoning) }] : [];
  });
  const qualified = choices.filter(row => `${row.providerId}/${row.modelId}` === requested);
  const matches = qualified.length ? qualified : choices.filter(row => requested
    ? row.modelId === requested : row.modelId === current?.modelId && row.providerId === current?.providerId);
  const picked = matches.length === 1 ? matches[0] : undefined;
  if (!picked) throw invalidArgument("Select an available, unambiguous ZCode model.");
  const levels = Array.isArray(picked.reasoning?.levels) ? picked.reasoning.levels : [];
  if (effort && !levels.some((entry: unknown) => asRecord(entry)?.value === effort)) {
    throw invalidArgument("The selected ZCode model does not support this reasoning level.");
  }
  const reasoningLevel = effort ?? asString(picked.reasoning?.defaultLevel);
  const alreadySelected = picked.providerId === current?.providerId && picked.modelId === current?.modelId
    && (!effort || effort === asString(picked.reasoning?.currentLevel));
  if (alreadySelected) return undefined;
  return { providerId: picked.providerId, modelId: picked.modelId, ...(reasoningLevel && { options: { reasoningLevel } }) };
}

export class ZcodeAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = ZCODE_TARGET_ID;
  readonly displayName = "ZCode (Desktop / CLI)";
  readonly kind = "cli" as const;
  readonly capabilities = { ...ZCODE_CAPABILITIES, workspaceSandboxLaunch: true };
  readonly loginSharing = "link" as const;

  private readonly auth = new ZcodeAuthController();
  resolveLocation = zcodeLocation;
  shareLogin = shareZcodeLogin;
  loginStatus = zcodeLoginStatus;
  readUsage = readZcodeUsage;
  authStart = (options: Parameters<ZcodeAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<ZcodeAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<ZcodeAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<ZcodeAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);

  discoverNativeAssets() {
    const nativeDir = join(homedir(), ".zcode");
    return discoverStandardNativeAssets({
      skillDirs: [join(nativeDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(nativeDir, "mcp.json"), join(nativeDir, "cli", "mcp.json"), join(nativeDir, "v2", "mcp.json")],
    });
  }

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

  async listModels({ entryPath, environment }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    return { models: await listZcodeModels(zcodeEnv(entryPath, environment).ZCODE_STORAGE_DIR), source: "config" };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    const environment = options.environment;
    for (const dir of new Set([environment?.homeDir, environment?.configDir, environment?.dataDir, environment?.tempDir])) {
      if (dir) await ensureDir(dir);
    }
    const cwd = resolve(options.cwd);
    const { command, args } = zcodeCommandAndArgs(options.entryPath, ["app-server", "--stdio"]);
    const env = zcodeEnv(options.entryPath, environment);
    if (options.modelEndpoint && (env.HOME === homedir() || !isPathWithin(env.HOME, env.ZCODE_STORAGE_DIR))) {
      throw failedPrecondition("ZCode gateway sessions require an isolated profile.");
    }
    if (env.HOME !== homedir()) await prepareZcodeProfile(env.ZCODE_STORAGE_DIR);
    const { SHIKO_SANDBOX_EXEC: launcher, SHIKO_SANDBOX_WRITE_BOUNDARY: _writeBoundary, SHIKO_SANDBOX_TMP_ROOT: _tempRoot, ...childEnv } = env;
    return { command: launcher ?? command, args: launcher ? [command, ...args] : args, cwd, env: childEnv };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const entry = await realpath(options.entryPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return options.entryPath;
      throw error;
    });
    if ([options.entryPath, entry].some(path => isZcodeScript(path) || path.toLowerCase().endsWith(".app")))
      throw failedPrecondition("Select the standalone zcode launcher instead of the bundled Agent script.");
    const { env } = await this.prepareLaunch(options);
    const storage = env.ZCODE_STORAGE_DIR;
    const servers = options.mcpServers?.length ? tuiMcpServers(prepareOptions) : undefined;
    const identityRoots = [options.environment?.homeDir, options.environment?.dataDir, options.environment?.configDir];
    if (servers && !identityRoots.some(root => root && resolve(root) !== homedir() && isPathWithin(root, storage)))
      throw tuiMcpUnsupported();
    const mcp = (config: Record<string, unknown>) => {
      if (!servers) return {};
      const existing = asRecord(config.mcp);
      return { mcp: { ...existing, servers: { ...asRecord(existing?.servers), ...servers } },
        features: { ...asRecord(config.features), mcp: true } };
    };
    const cleanups: (() => Promise<void>)[] = [];
    try {
      if (options.modelEndpoint) {
        const gateway = await prepareZcodeGatewayConfig(storage, options.modelEndpoint, options.model, mcp);
        cleanups.push(gateway.restore);
      } else {
        await seedZcodeCliConfig(storage, [storage, join(homedir(), ".zcode")]);
        const model = options.model?.trim();
        if (model) {
          const selected = await prepareZcodeTuiModelFile(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, model,
            prepareOptions.sandboxTempRoot ?? options.environment?.tempDir);
          env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = selected.file;
          cleanups.push(selected.cleanup);
        }
        if (servers || model) {
          const { restore } = await prepareZcodeCliConfig(storage, config => ({
            ...mcp(config), ...(model && { model: { ...asRecord(config.model), main: model } }),
          }));
          cleanups.push(restore);
        }
      }
      return await prepareStandardCliTuiLaunch({ prepareOptions, env, skillMountDir: join(storage, "skills"), cleanups });
    } catch (error) {
      await composeTuiCleanups(cleanups)?.().catch(() => undefined);
      throw error;
    }
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const gateway = options.modelEndpoint
      ? await prepareZcodeGatewayConfig(plan.env.ZCODE_STORAGE_DIR, options.modelEndpoint, options.model)
      : undefined;
    let skillCleanup: (() => Promise<void>) | undefined;
    let shortTmpDir: string | undefined;
    const cleanup = async () => {
      await skillCleanup?.();
      if (shortTmpDir) await rm(shortTmpDir, { recursive: true, force: true }).catch(() => undefined);
      await gateway?.restore();
    };
    try {
      // macOS Unix socket paths (sun_path) cap at 104 bytes; ZCode binds `$TMPDIR/znr-<uuid>.sock` (~46 bytes).
      const candidateTmp = plan.env.TMPDIR || tmpdir();
      if (process.platform === "darwin" && !options.environment?.env?.SHIKO_SANDBOX_TMP_ROOT && Buffer.byteLength(candidateTmp) > 54) {
        shortTmpDir = await mkdtemp("/tmp/shiko-zc-");
        plan.env.TMPDIR = shortTmpDir;
      }
      if (options.skills?.length) {
        skillCleanup = await mountHarnessSkills(join(plan.env.ZCODE_STORAGE_DIR, "skills"), options.skills);
      }
      if (!gateway) await seedZcodeCliConfig(plan.env.ZCODE_STORAGE_DIR, [plan.env.ZCODE_STORAGE_DIR, join(homedir(), ".zcode")]);
    } catch (error) {
      await cleanup();
      throw error;
    }
    const client = await connectZcodeAppServer(plan, options.timeoutMs ?? 15_000).catch(async (error) => {
      await cleanup();
      throw error;
    });
    try {
      const workspace = { workspacePath: plan.cwd, workspaceKey: plan.cwd };
      const mcpServers = zcodeProtocolMcpServers(options.mcpServers);
      const resume = options.action === "resume" && Boolean(options.nativeSessionId?.trim());
      const res = asRecord(
        resume
          ? await client.call("session/resume", { sessionId: options.nativeSessionId!.trim(), workspace, ...(mcpServers.length && { mcpServers }) })
          : await client.call("session/create", { workspace, mode: "yolo", ...(mcpServers.length && { mcpServers }) }),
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
      return new ZcodeSession(client, nativeSessionId, selectModel(res, options), cleanup, async () => {
        try {
          const root = await realpath(join(plan.env.ZCODE_STORAGE_DIR, "cli", "rollout"));
          const file = join(root, `model-io-${checkNativeSessionId(nativeSessionId)}.jsonl`);
          return await realpath(file) === file ? file : undefined;
        } catch { return undefined; }
      });
    } catch (error) {
      await client.stop();
      await cleanup();
      throw error;
    }
  }

  async listNativeSessions(options: HarnessListNativeSessionsOptions): Promise<HarnessNativeSessionSummary[]> {
    const cwd = resolve(options.cwd ?? homedir());
    const plan = await this.prepareLaunch({ ...options, cwd, action: "new" });
    const client = await connectZcodeAppServer(plan, 12_000);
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
    const plan = await this.prepareLaunch({ ...options, cwd, action: "resume" });
    const client = await connectZcodeAppServer(plan, 12_000);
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
        methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.usage.read", "adapter.session.fileSize"],
      },
    ],
  },
  activate(context) {
    return serveHarnessAdapter(createZcodeAdapter(), context);
  },
};

export default zcodeAdapterPlugin;
