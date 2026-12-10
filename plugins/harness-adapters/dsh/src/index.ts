import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { splitFrontmatter } from "@vortex-of-ai/ai-scroll-spec";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  failedPrecondition,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessListNativeSessionsOptions,
  type HarnessReadHistoryOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { findPathExecutables, isExecutableFile, runProcess } from "@vortex-of-ai/ai-tide-core";
import { adapterMethods, captureAcpCommands, discoverStandardNativeAssets, extractAcpUsageUpdate, serveHarnessAdapter, type AcpUsageUpdate } from "@vortex-of-ai/ai-tide-core/adapter";
import { DshAuthController } from "./auth.js";
import { connectDshAcp } from "./connection.js";
import { dshSessionId, listDshSessions, readDshHistory } from "./history.js";
import { prepareDshLaunch } from "./launch.js";
import { dshLocation, dshLoginStatus, shareDshLogin } from "./location.js";
import { DshAcpSession } from "./session.js";
import { asRecord, asString, DSH_TARGET_ID, dshEnv, dshExtraDirs, nativeDshHome } from "./shared.js";
import { readUsage } from "./usage.js";

export { DSH_TARGET_ID };

const CLI_VERSION_RANGE = ">=0.2.0";

const DSH_CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  openTui: false,
  permissionModes: ["full-access"],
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
});

export function parseDshVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|GitHub Copilot CLI)\b/i.test(output)) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedDshVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((n) => Number.parseInt(n, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 2);
}

function findModelOptionValue(configOptions: unknown[], target: { provider?: string; model: string }): string | undefined {
  const modelOption = configOptions.map(asRecord).find((opt) => opt?.id === "model");
  if (!modelOption || !Array.isArray(modelOption.options)) return undefined;
  const exactTuple = target.provider ? JSON.stringify([target.provider, target.model]) : undefined;
  const candidates: Array<{ value: string; name?: string }> = [];
  for (const entry of modelOption.options) {
    const rec = asRecord(entry);
    if (!rec) continue;
    if (Array.isArray(rec.options)) {
      for (const nested of rec.options) {
        const item = asRecord(nested);
        const val = asString(item?.value);
        if (val) candidates.push({ value: val, name: asString(item?.name) ?? undefined });
      }
    } else {
      const val = asString(rec.value);
      if (val) candidates.push({ value: val, name: asString(rec.name) ?? undefined });
    }
  }
  if (exactTuple && candidates.some((c) => c.value === exactTuple)) return exactTuple;
  const byName = candidates.find((c) => c.name === target.model || c.value === target.model);
  return byName?.value;
}

function mapReasoningEffort(effort: string | undefined): string | undefined {
  if (!effort || effort === "default") return undefined;
  if (effort === "none") return "off";
  if (effort === "medium") return "high";
  return effort;
}

export class DshAdapter implements HarnessAdapter {
  readUsage(options?: Parameters<typeof readUsage>[2]) {
    return readUsage(this.targetId, nativeDshHome(), options);
  }
  discoverNativeAssets() {
    const nativeDir = nativeDshHome();
    return discoverStandardNativeAssets({
      skillDirs: [join(nativeDir, "skills"), join(homedir(), ".agents", "skills")],
      mcpFiles: [join(nativeDir, "mcp.json")],
    });
  }
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = DSH_TARGET_ID;
  readonly displayName = "DeepSeek Harness (dsh)";
  readonly kind = "cli" as const;
  readonly capabilities = { ...DSH_CAPABILITIES, workspaceSandboxLaunch: true };
  readonly loginSharing = "link" as const;

  private readonly auth = new DshAuthController();
  resolveLocation = dshLocation;
  shareLogin = shareDshLogin;
  loginStatus = dshLoginStatus;
  authStart = (options: Parameters<DshAuthController["start"]>[0]) => this.auth.start(options);
  authCancel = (options: Parameters<DshAuthController["cancel"]>[0]) => this.auth.cancel(options);
  authLogout = (options: Parameters<DshAuthController["logout"]>[0]) => this.auth.logout(options);
  onAuthEvent = (listener: Parameters<DshAuthController["onEvent"]>[0]) => this.auth.onEvent(listener);
  readHistory = readDshHistory;
  listNativeSessions = listDshSessions;

  async discover(): Promise<HarnessInstallation[]> {
    const executables = await findPathExecutables(["dsh"], { extraDirs: dshExtraDirs() });
    return Promise.all(executables.map((entryPath) => this.probe(entryPath)));
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolve(entryPath);
    const base = { targetId: this.targetId, displayName: this.displayName, kind: this.kind, entryPath: target };
    if (!(await isExecutableFile(target))) {
      return { ...base, version: null, available: false, reason: "ENTRY_NOT_EXECUTABLE" };
    }
    const result = await runProcess(target, ["--version"], { timeoutMs: 4_000 });
    const output = `${result.stdout}\n${result.stderr}`;
    const version = result.code === 0 ? parseDshVersion(output) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    if (!isSupportedDshVersion(version)) {
      return {
        ...base,
        version,
        available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange,
        configDir: nativeDshHome(),
      };
    }
    const acp = await runProcess(target, ["--profile", "acp", "--help"], { timeoutMs: 4_000 });
    const acpText = `${acp.stdout}\n${acp.stderr}`;
    if (acp.timedOut) {
      return { ...base, version, available: false, reason: "ACP_PROBE_TIMEOUT", configDir: nativeDshHome() };
    }
    if (acp.code !== 0 || !/\bacp\b/i.test(acpText)) {
      return { ...base, version, available: false, reason: "ACP_UNSUPPORTED", configDir: nativeDshHome() };
    }
    return {
      ...base,
      version,
      available: true,
      configDir: nativeDshHome(),
    };
  }

  async listModels({ environment }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const env = dshEnv(environment);
    const root = env.DSH_HOME ?? nativeDshHome();
    const byProvider = new Map<string, unknown[]>();
    for (const file of [join(root, "profiles", "acp", "cordis.patch.yml"), join(root, "cordis.patch.yml")]) {
      const content = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      // DSH's patch document is a sequence. Nest it in a mapping for the shared YAML reader.
      const body = content.replace(/^\uFEFF?(?:---[ \t]*\r?\n)?/, "").replace(/\r?\n\.\.\.[ \t]*\s*$/, "");
      const indented = body.split(/\r?\n/).map(line => "  " + line).join("\n");
      const patches = splitFrontmatter(`---\npatches:\n${indented}\n---\n`, {
        strict: true, label: "DSH patch", maxAliasCount: 100,
      })?.data.patches;
      if (!Array.isArray(patches)) continue;
      for (const value of patches) {
        const patch = asRecord(value);
        if (patch?.id !== "llm-pi-ai") continue;
        if (patch.op === "remove") {
          byProvider.clear();
          continue;
        }
        for (const [providerId, provider] of Object.entries(asRecord(asRecord(patch.config)?.providers) ?? {})) {
          const configured = asRecord(provider);
          if (configured?.enabled === false) byProvider.delete(providerId);
          else if (Array.isArray(configured?.models)) byProvider.set(providerId, configured.models);
        }
      }
    }
    const models = [...byProvider].flatMap(([providerId, rows]) => rows.flatMap(value => {
      const row = asRecord(value);
      const id = asString(row?.id);
      const label = asString(row?.name);
      return id ? [{ id: `${providerId}/${id}`, providerId, ...(label && { label }) }] : [];
    }));
    return { models, source: "config" };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    const prepared = await prepareDshLaunch(options, false);
    return prepared.plan;
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const resume = options.action === "resume";
    const requested = resume ? dshSessionId(options.nativeSessionId?.trim()) : undefined;
    const prepared = await prepareDshLaunch(options, true);
    let connection;
    try {
      connection = await connectDshAcp(prepared.plan, options.timeoutMs ?? 15_000, prepared.cleanup);
    } catch (error) {
      await prepared.cleanup();
      throw error;
    }

    const { peer } = connection;
    const commands = captureAcpCommands(peer);
    try {
      const params = {
        cwd: prepared.plan.cwd,
        mcpServers: prepared.mcpServers,
      };
      let initialUsage: AcpUsageUpdate | undefined;
      let sessionResponse: unknown;
      if (resume && requested) {
        const offReplay = peer.onNotification("session/update", (notif) => {
          if (notif.sessionId !== requested) return;
          const extracted = extractAcpUsageUpdate(notif.update);
          if (extracted) initialUsage = { ...initialUsage, ...extracted };
        });
        try {
          sessionResponse = await peer.call("session/resume", { ...params, sessionId: requested });
        } finally {
          offReplay();
        }
      } else {
        sessionResponse = await peer.call("session/new", params);
      }
      const attached = asRecord(sessionResponse);
      const nativeSessionId = requested ?? asString(attached?.sessionId);
      if (!attached || !nativeSessionId || !Array.isArray(attached.configOptions)) {
        throw unavailable("DeepSeek Harness (dsh) returned an invalid ACP session response.");
      }

      let configOptions = attached.configOptions;
      const setOption = async (configId: string, value?: string) => {
        if (!value) return;
        const option = configOptions.map(asRecord).find((item) => item?.id === configId);
        if (option?.currentValue === value) return;
        if (!option) throw failedPrecondition(`DeepSeek Harness does not expose the ${configId} setting.`);
        const updated = asRecord(await peer.call("session/set_config_option", {
          sessionId: nativeSessionId,
          configId,
          value,
        }));
        if (!Array.isArray(updated?.configOptions)) {
          throw unavailable(`DeepSeek Harness could not configure ${configId}.`);
        }
        configOptions = updated.configOptions;
      };

      try {
        if (prepared.targetModel) {
          const matched = findModelOptionValue(configOptions, prepared.targetModel);
          if (matched) {
            const before = configOptions.map(asRecord).find((item) => item?.id === "model")?.currentValue;
            await setOption("model", matched);
            if (before !== matched) initialUsage = undefined;
          }
        }
        const effort = mapReasoningEffort(options.reasoningEffort);
        if (effort) {
          const effortOption = configOptions.map(asRecord).find((item) => item?.id === "reasoning_effort");
          if (effortOption) await setOption("reasoning_effort", effort);
        }
      } catch (error) {
        if (connection.closeSession && !peer.isClosed) {
          await peer.call("session/close", { sessionId: nativeSessionId }, 3_000).catch(() => undefined);
        }
        throw error;
      }

      const configuredMcpServers = new Set((options.mcpServers ?? []).map((s) => s.name).filter(Boolean));
      return new DshAcpSession(
        connection,
        nativeSessionId,
        {
          entryPath: prepared.plan.command,
          cwd: prepared.plan.cwd,
          environment: options.environment,
          nativeSessionId,
        },
        configOptions,
        configuredMcpServers,
        initialUsage,
        commands.read(nativeSessionId, attached),
      );
    } catch (error) {
      await connection.stop();
      throw error;
    } finally {
      commands.dispose();
    }
  }
}

export function createDshAdapter(): DshAdapter {
  return new DshAdapter();
}

export const dshAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.dsh",
    name: "DeepSeek Harness (dsh) Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for DeepSeek Harness (dsh) via ACP stdio.",
    kind: "harness-adapter",
    capabilities: [
      {
        name: HARNESS_ADAPTER_CAPABILITY,
        version: 1,
        methods: [...adapterMethods, "adapter.models.list", "adapter.session.fileSize", "adapter.usage.read"],
      },
    ],
  },
  activate(context) {
    return serveHarnessAdapter(createDshAdapter(), context);
  },
};

export default dshAdapterPlugin;
