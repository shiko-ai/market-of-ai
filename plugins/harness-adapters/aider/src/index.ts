import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, lstat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  failedPrecondition,
  unavailable,
  type HarnessAdapter,
  type HarnessCapabilities,
  type HarnessEnvironmentSpec,
  type HarnessHistoryOptions,
  type HarnessHistoryResult,
  type HarnessInstallation,
  type HarnessLaunchPlan,
  type HarnessListModelsOptions,
  type HarnessListModelsResult,
  type HarnessLocationOptions,
  type HarnessLoginStatus,
  type HarnessMessage,
  type HarnessSendOptions,
  type HarnessSession,
  type HarnessSessionOptions,
  type HarnessTuiPrepareOptions,
  type HarnessSessionStatus,
  type HarnessTurnEvent,
  type HarnessTurnResult,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, ensureDir, findPathExecutables, isExecutableFile, runProcess } from "@vortex-of-ai/ai-tide-core";
import {
  adapterMethods,
  commonCliExtraDirs,
  discoverStandardNativeAssets,
  gatewayBaseUrl,
  pageHistory,
  serveHarnessAdapter,
  prepareStandardCliTuiLaunch,
} from "@vortex-of-ai/ai-tide-core/adapter";

export const AIDER_TARGET_ID = "aider-cli" as const;

const DISPLAY_NAME = "Aider";
const BINARIES = ["aider"];
const CLI_VERSION_RANGE = ">=0.70.0";

const CAPABILITIES: HarnessCapabilities = Object.freeze<HarnessCapabilities>({
  openTui: true,
  tuiResume: true,
  releaseTier: "beta",
  detect: true,
  launch: true,
  resume: true,
  interrupt: true,
  history: true,
  mcp: false,
  skills: true,
  skillInjection: "prompt",
  modelOverride: true,
  isolatedProfile: true,
  identityLogin: false,
  subscriptionOAuth: false,
  steer: false,
  supportedModelProtocols: ["openai-chat", "anthropic-messages"],
});

export function parseAiderVersion(output: string): string | null {
  if (/\b(?:codex(?:-cli)?|claude|opencode|codebuddy|qwen|trae|kimi|zcode|gemini|copilot)\b/i.test(output)) {
    return null;
  }
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(output);
  return match?.[1] ?? null;
}

export function isSupportedAiderVersion(version: string): boolean {
  const [major, minor] = version.split(".").map((part) => Number.parseInt(part, 10));
  return Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 70);
}

export function isSupportedAiderHelp(helpOutput: string): boolean {
  return /\baider\b/i.test(helpOutput) && /(?:^|\s)--message(?:\s|,|$)/m.test(helpOutput) && /(?:^|\s)--yes-always(?:\s|,|$)/m.test(helpOutput);
}

export function parseAiderModels(output: string): Array<{ id: string }> {
  const models: Array<{ id: string }> = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^[-*]\s+([A-Za-z0-9._:/-]+)\s*$/.exec(line);
    if (!match) continue;
    if (!seen.has(match[1])) {
      seen.add(match[1]);
      models.push({ id: match[1] });
    }
  }
  return models;
}

function nativeAiderDir(): string {
  return join(homedir(), ".aider");
}

function aiderEnv(environment?: HarnessEnvironmentSpec): Record<string, string> {
  const home = resolve(environment?.homeDir ?? environment?.env?.HOME ?? environment?.configDir ?? homedir());
  return buildIsolatedEnv(process.env, {
    ...environment?.env,
    HOME: home,
    TMPDIR: environment?.env?.TMPDIR ?? environment?.tempDir,
  });
}

function qualifyAiderModel(model: string, protocol: "openai-chat" | "anthropic-messages"): string {
  if (model.includes("/")) return model;
  return protocol === "anthropic-messages" ? `anthropic/${model}` : `openai/${model}`;
}

class AiderHeadlessSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId = AIDER_TARGET_ID;
  readonly nativeSessionId: string;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly nativeListeners = new Set<(nativeSessionId: string) => void>();
  private readonly messages: HarnessMessage[] = [];
  private activeChild?: ChildProcessWithoutNullStreams;
  private running = false;
  private closed = false;
  private hasHistory: boolean;

  constructor(
    private readonly plan: HarnessLaunchPlan,
    private readonly historyFile: string,
    nativeSessionId: string,
    hasExistingHistory: boolean,
    private readonly systemPrompt?: string,
  ) {
    this.nativeSessionId = nativeSessionId;
    this.hasHistory = hasExistingHistory;
    queueMicrotask(() => {
      for (const listener of this.nativeListeners) listener(this.nativeSessionId);
    });
  }

  async status(): Promise<HarnessSessionStatus> {
    return {
      state: this.closed ? "exited" : this.running ? "running" : "idle",
      nativeSessionId: this.nativeSessionId,
    };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    const trimmed = text.trim();
    if (!trimmed) throw failedPrecondition("Message text must not be empty.");
    if (this.closed) throw unavailable("Aider session is closed.");
    if (this.running) throw failedPrecondition("Aider session already has an active turn.");

    const messageId = options.messageId ?? randomUUID();
    const promptText = !this.hasHistory && this.systemPrompt?.trim()
      ? `${this.systemPrompt.trim()}\n\n${trimmed}`
      : trimmed;

    const args = [
      ...this.plan.args,
      "--chat-history-file",
      this.historyFile,
      ...(this.hasHistory ? ["--restore-chat-history"] : []),
      "--message",
      promptText,
    ];

    this.running = true;
    this.emit({ type: "turn-started", messageId });
    this.messages.push({
      id: `${messageId}:user`,
      role: "user",
      createdAt: new Date().toISOString(),
      parts: [{ type: "text", text: trimmed }],
    });

    let stdout = "";
    let stderr = "";
    try {
      const code = await new Promise<number | null>((resolveExit, rejectExit) => {
        const child = spawn(this.plan.command, args, {
          cwd: this.plan.cwd,
          env: this.plan.env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        this.activeChild = child;
        child.stdin.end();
        child.stdout.on("data", (chunk: Buffer) => {
          const delta = chunk.toString("utf8");
          stdout += delta;
          if (delta) this.emit({ type: "text-delta", messageId, delta });
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString("utf8")).slice(-8192);
        });
        const onAbort = () => child.kill("SIGTERM");
        options.signal?.addEventListener("abort", onAbort, { once: true });
        child.on("error", (err) => {
          options.signal?.removeEventListener("abort", onAbort);
          rejectExit(err);
        });
        child.on("close", (exitCode) => {
          options.signal?.removeEventListener("abort", onAbort);
          resolveExit(exitCode);
        });
      });

      this.hasHistory = true;
      const finalText = stdout.trim();
      if (code !== 0) {
        const err = stderr.trim() || `Aider exited with code ${code ?? "signal"}.`;
        this.emit({ type: "turn-failed", messageId, error: err });
        return {
          messageId,
          nativeSessionId: this.nativeSessionId,
          accepted: true,
          complete: false,
          error: err,
        };
      }
      const assistantMessage: HarnessMessage = {
        id: `${messageId}:assistant`,
        role: "assistant",
        createdAt: new Date().toISOString(),
        parts: [{ type: "text", text: finalText }],
      };
      this.messages.push(assistantMessage);
      const result: HarnessTurnResult = {
        messageId,
        nativeSessionId: this.nativeSessionId,
        accepted: true,
        complete: true,
        text: finalText,
        messages: [assistantMessage],
      };
      this.emit({ type: "turn-completed", result });
      return result;
    } finally {
      this.activeChild = undefined;
      this.running = false;
    }
  }

  async interrupt(): Promise<void> {
    this.activeChild?.kill("SIGTERM");
  }

  async fileSize(): Promise<number | null> {
    if (this.closed) return null;
    const info = await lstat(this.historyFile).catch(() => undefined);
    return !this.closed && info?.isFile() ? info.size : null;
  }

  async history(options: HarnessHistoryOptions = {}): Promise<HarnessHistoryResult> {
    return pageHistory(this.messages, options);
  }

  onEvent(listener: (event: HarnessTurnEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onNativeSession(listener: (nativeSessionId: string) => void): () => void {
    this.nativeListeners.add(listener);
    listener(this.nativeSessionId);
    return () => this.nativeListeners.delete(listener);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.activeChild?.kill("SIGTERM");
    this.activeChild = undefined;
    this.emit({ type: "session-closed" });
    this.listeners.clear();
    this.nativeListeners.clear();
  }

  private emit(event: HarnessTurnEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures.
      }
    }
  }
}

export class AiderAdapter implements HarnessAdapter {
  readonly cliVersionRange = CLI_VERSION_RANGE;
  readonly targetId = AIDER_TARGET_ID;
  readonly displayName = DISPLAY_NAME;
  readonly kind = "cli" as const;
  readonly capabilities = CAPABILITIES;
  readonly loginSharing = "relogin" as const;

  discoverNativeAssets() {
    return discoverStandardNativeAssets({
      skillDirs: [join(homedir(), ".agents", "skills")],
    });
  }

  async resolveLocation({ harnessDir, identityProfileDir }: HarnessLocationOptions) {
    const isolated = Boolean(identityProfileDir || harnessDir);
    const homeDir = resolve(identityProfileDir ?? harnessDir ?? homedir());
    const tempDir = isolated ? join(homeDir, "tmp") : undefined;
    return {
      nativeDir: nativeAiderDir(),
      environment: {
        homeDir,
        configDir: homeDir,
        ...(isolated ? { dataDir: homeDir, tempDir } : {}),
        env: { HOME: homeDir, ...(tempDir ? { TMPDIR: tempDir } : {}) },
      },
    };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus({ environment }: { installation?: HarnessInstallation; environment?: HarnessEnvironmentSpec } = {}): Promise<HarnessLoginStatus> {
    if (
      environment?.env?.OPENAI_API_KEY?.trim() ||
      environment?.env?.ANTHROPIC_API_KEY?.trim() ||
      environment?.env?.GEMINI_API_KEY?.trim() ||
      environment?.env?.DEEPSEEK_API_KEY?.trim()
    ) {
      return { state: "logged-in" };
    }
    const home = environment?.homeDir ?? environment?.env?.HOME;
    if (!home) return { state: "unknown" };
    const envFile = await readFile(join(resolve(home), ".env"), "utf8").catch(() => "");
    if (/^\s*(?:OPENAI|ANTHROPIC|GEMINI|DEEPSEEK)_API_KEY\s*=\s*\S+/m.test(envFile)) {
      return { state: "logged-in" };
    }
    return { state: "logged-out" };
  }

  async discover(): Promise<HarnessInstallation[]> {
    const executables = await findPathExecutables(BINARIES, { extraDirs: commonCliExtraDirs() });
    return Promise.all(executables.map((entryPath) => this.probe(entryPath)));
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    const target = resolve(entryPath);
    const base = { targetId: this.targetId, displayName: this.displayName, kind: this.kind, entryPath: target };
    if (!(await isExecutableFile(target))) {
      return { ...base, version: null, available: false, reason: "ENTRY_NOT_EXECUTABLE" };
    }
    const result = await runProcess(target, ["--version"], { timeoutMs: 4_000 });
    const version = result.code === 0 ? parseAiderVersion(`${result.stdout}\n${result.stderr}`) : null;
    if (!version) {
      return {
        ...base,
        version: null,
        available: false,
        reason: result.timedOut ? "VERSION_PROBE_TIMEOUT" : "VERSION_NOT_RECOGNIZED",
      };
    }
    if (!isSupportedAiderVersion(version)) {
      return {
        ...base,
        configDir: nativeAiderDir(),
        version,
        available: false,
        reason: "Supported CLI versions: " + this.cliVersionRange,
      };
    }
    const help = await runProcess(target, ["--help"], { timeoutMs: 5_000 });
    const helpText = `${help.stdout}\n${help.stderr}`;
    if (help.timedOut) {
      return { ...base, configDir: nativeAiderDir(), version, available: false, reason: "HELP_PROBE_TIMEOUT" };
    }
    if (help.code !== 0 || !isSupportedAiderHelp(helpText)) {
      return {
        ...base,
        configDir: nativeAiderDir(),
        version,
        available: false,
        reason: "Executable is not a supported Aider CLI.",
      };
    }
    return { ...base, configDir: nativeAiderDir(), version, available: true };
  }

  async listModels({ entryPath, environment, timeoutMs = 5_000 }: HarnessListModelsOptions): Promise<HarnessListModelsResult> {
    const env = aiderEnv(environment);
    const result = await runProcess(resolve(entryPath), ["--list-models", ""], { cwd: env.HOME, env, timeoutMs });
    if (result.code !== 0 || result.timedOut) throw unavailable("Aider could not list models.");
    return { models: parseAiderModels(result.stdout), source: "cli" };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    for (const dir of new Set([
      options.environment?.homeDir,
      options.environment?.configDir,
      options.environment?.dataDir,
      options.environment?.tempDir,
    ])) {
      if (dir) await ensureDir(dir);
    }
    const env = aiderEnv(options.environment);
    const args = ["--yes-always", "--no-pretty", "--no-auto-commits", "--no-check-update"];
    const model =
      options.model?.trim() ||
      options.modelEndpoint?.defaultModelId?.trim() ||
      options.modelEndpoint?.models?.[0]?.id?.trim();
    const endpoint = options.modelEndpoint;

    if (endpoint) {
      const protocol = endpoint.protocol === "anthropic-messages" ? "anthropic-messages" : "openai-chat";
      if (protocol === "anthropic-messages") {
        env.ANTHROPIC_API_KEY = endpoint.apiKey;
        const anthropicRoot = gatewayBaseUrl(endpoint.baseUrl, false);
        env.ANTHROPIC_API_BASE = anthropicRoot;
        env.ANTHROPIC_BASE_URL = anthropicRoot;
      } else {
        env.OPENAI_API_KEY = endpoint.apiKey;
        env.OPENAI_API_BASE = gatewayBaseUrl(endpoint.baseUrl, true);
      }
      if (model) {
        args.push("--model", qualifyAiderModel(model, protocol));
      }
    } else if (model) {
      args.push("--model", model);
    }

    for (const skill of options.skills ?? []) {
      const file = resolve(skill.entryFile || join(skill.dirPath, "SKILL.md"));
      args.push("--read", file);
    }
    return { command: resolve(options.entryPath), args, cwd: resolve(options.cwd), env };
  }

  async prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions) {
    const { options } = prepareOptions;
    const { env, args: launchArgs } = await this.prepareLaunch(options);
    const args = launchArgs.filter(arg => arg !== "--yes-always" && arg !== "--no-pretty");
    const sessionsDir = join(env.HOME, ".aider", "shiko-sessions");
    const nativeSessionId = options.nativeSessionId?.trim().replace(/[^A-Za-z0-9._-]/g, "_") ?? `aider-${randomUUID()}`;
    args.push("--chat-history-file", join(sessionsDir, nativeSessionId + ".md"));
    if (options.nativeSessionId) args.push("--restore-chat-history");
    if (options.permissionMode === "read-only") args.push("--chat-mode", "ask");
    if (options.permissionMode === "full-access") args.push("--yes-always");
    return prepareStandardCliTuiLaunch({ prepareOptions, env, args, nativeSessionId, ensureDirs: [sessionsDir] });
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    const plan = await this.prepareLaunch(options);
    const sessionsDir = join(plan.env.HOME, ".aider", "shiko-sessions");
    await ensureDir(sessionsDir);
    const isResume = options.action === "resume" && Boolean(options.nativeSessionId?.trim());
    const nativeSessionId = isResume
      ? options.nativeSessionId!.trim().replace(/[^A-Za-z0-9._-]/g, "_")
      : `aider-${randomUUID()}`;
    const historyFile = join(sessionsDir, `${nativeSessionId}.md`);
    return new AiderHeadlessSession(plan, historyFile, nativeSessionId, isResume, options.systemPrompt);
  }
}

export function createAiderAdapter(): AiderAdapter {
  return new AiderAdapter();
}

export const aiderAdapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.aider",
    name: "Aider Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Aider open-source CLI (aider) with OpenAI/Anthropic gateway and chat-history session support.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.tui.prepare", "adapter.tui.cleanup", "adapter.models.list", "adapter.session.fileSize"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createAiderAdapter(), context);
  },
};

export default aiderAdapterPlugin;
