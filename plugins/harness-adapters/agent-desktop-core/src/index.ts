import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  failedPrecondition, notSupported, unavailable,
  type GatewayProtocol, type HarnessAdapter, type HarnessCapabilities, type HarnessDiscoverNativeAssetsOptions,
  type HarnessInstallation, type HarnessLaunchPlan, type HarnessLocationOptions, type HarnessOpenDesktopOptions,
  type HarnessOpenDesktopResult, type HarnessRecoverOptions, type HarnessRecoverResult, type HarnessReleaseTier,
  type HarnessSession, type HarnessSessionOptions, type HarnessSessionStatus, type HarnessTurnEvent, type HarnessTurnResult,
} from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, isExecutableFile, runProcess } from "@vortex-of-ai/ai-tide-core";
import { discoverStandardNativeAssets, mountHarnessSkills, openCodebuddyHeadlessSession } from "@vortex-of-ai/ai-tide-core/adapter";
import {
  dispatchDesktopPrompt, focusDesktopWindow, findDesktopProcess, listDesktopWindows, openDesktopApp, quitDesktopApp,
} from "./macos.js";
import { prepareDesktopMcpConfig } from "./mcp-config.js";
import { loadDesktopProfile } from "./profile.js";
import { enableManualAccessibility } from "./trae-wizard.js";

const AX_HELPER_PATH = fileURLToPath(new URL("./shiko-ax-helper", import.meta.url));

export interface DesktopAppProfile {
  targetId: string;
  displayName: string;
  /** Absolute or ~-relative .app candidates, most specific first. */
  appPaths: string[];
  bundleIds?: string[];
  legacyConfig?: { bundleId: string; nativeDir: string; mcpConfigPaths: string[] };
  externalKeyConfig?: HarnessCapabilities["externalKeyConfig"];
  /** Process names for apps without a bundle identifier. */
  processNames: string[];
  /** Application names accepted by `tell application` for quit/open. */
  appNames: string[];
  nativeDir: string;
  submitKey?: "return" | "cmd-enter";
  /** Use the only open window when the requested title does not match. */
  allowSingleWindowFallback?: boolean;
  /** Return focus to the app that was frontmost before dispatch. */
  restoreFocus?: boolean;
  /** How to match the requested title against native window titles. */
  windowMatch?: "contains" | "exact" | "regex";
  /** Optional pattern that overrides the host-provided member title. */
  windowPattern?: string;
  /** Extra instructions prepended to every dispatched prompt. */
  promptPreamble?: string;
  /** Delay between pasting and pressing Return. */
  submitDelayMs?: number;
  /** App user-level MCP config files. Existing files win; otherwise the first is created. */
  mcpConfigPaths?: string[];
  /** Top-level JSON key used for MCP servers (defaults to `"mcpServers"`, e.g. `"context_servers"` for Zed). */
  mcpConfigKey?: "mcpServers" | "context_servers";
  /** Extra native user skills directories to scan in discoverNativeAssets (besides `<nativeDir>/skills`). */
  nativeSkillDirs?: string[];
  /** Primary native user skills directory mounted during sessions via `mountHarnessSkills`. */
  nativeSkillMountDir?: string;
  /** Optional environment variable used to isolate app configuration directory (e.g. `WORKBUDDY_CONFIG_DIR`). */
  configDirEnv?: string;
  /** Whether the Electron app accepts `--user-data-dir <dir>` for isolated profile launches. */
  supportsUserDataDir?: boolean;
  /** Whether the app handles an explicit directory launch request. */
  openDesktopDirectory?: boolean;
  /** Optional relative path inside the `.app` bundle to an embedded headless CLI (e.g. WorkBuddy `@genie/agent-cli`). */
  bundledCliRelPath?: string;
  /** Extra environment variables required when invoking the embedded headless CLI. */
  bundledCliEnv?: Record<string, string>;
  /** Config dir env variable passed to the embedded headless CLI. */
  bundledCliConfigEnv?: "WORKBUDDY_CONFIG_DIR" | "CODEBUDDY_CONFIG_DIR";
  /** Direct gateway protocols supported via the embedded headless CLI. */
  supportedModelProtocols?: GatewayProtocol[];
  /** Reasoning efforts supported when driving the embedded headless CLI. */
  reasoningEfforts?: readonly string[];
  /** Public release tier for this desktop adapter. Defaults to `"beta"`. */
  releaseTier?: HarnessReleaseTier;
  description?: string;
}

function expand(path: string) {
  return resolve(path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
}

async function exists(path: string) {
  return Boolean(await lstat(path).catch(() => undefined));
}

async function appVersion(appPath: string) {
  const result = await runProcess("/usr/bin/defaults", ["read", join(appPath, "Contents", "Info.plist"), "CFBundleShortVersionString"], { timeoutMs: 3_000 });
  return result.code === 0 ? result.stdout.trim() || null : null;
}

function skillPrompt(options: HarnessSessionOptions) {
  if (!options.skills?.length) return "";
  return ["[Mounted Skills]", ...options.skills.map((skill) =>
    `- ${skill.name} (${resolve(skill.entryFile || join(skill.dirPath, "SKILL.md"))})`)].join("\n");
}

export function selectDesktopWindow(
  windows: readonly string[],
  profile: Pick<DesktopAppProfile, "displayName" | "windowPattern" | "windowMatch" | "allowSingleWindowFallback">,
  requested?: string,
): string {
  const title = requested || profile.windowPattern;
  let matches = title ? windows.filter(window => window === title) : windows;
  if (title && !requested && profile.windowMatch === "regex") {
    let pattern: RegExp;
    try { pattern = new RegExp(title); }
    catch { throw failedPrecondition("Invalid desktop window pattern.", { code: "DESKTOP_WINDOW_PATTERN_INVALID" }); }
    if (!matches.length) matches = windows.filter(window => pattern.test(window));
  } else if (title && !requested && !matches.length && profile.windowMatch !== "exact") {
    matches = windows.filter(window => window.includes(title));
  }
  if (matches.length > 1) {
    throw failedPrecondition(`Ambiguous ${profile.displayName} window.`, { code: "DESKTOP_WINDOW_AMBIGUOUS", windows: matches.slice(0, 8) });
  }
  if (matches.length === 1) return matches[0];
  if (profile.allowSingleWindowFallback === true && windows.length === 1) return windows[0];
  throw failedPrecondition(title ? `Could not find the ${profile.displayName} window "${title}".`
    : `Could not find an open ${profile.displayName} window.`, { code: "DESKTOP_WINDOW_NOT_FOUND" });
}

export class DesktopSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId: string;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly nativeListeners = new Set<(nativeSessionId: string) => void>();
  private closed = false;
  private readonly promptPrefix: string;
  private cleanupPromise?: Promise<void>;

  constructor(
    private readonly profile: DesktopAppProfile,
    private readonly processId: number,
    private readonly windowTitle: string,
    readonly nativeSessionId: string,
    options: HarnessSessionOptions,
    private readonly cleanup: () => Promise<void> = async () => {},
    private readonly bundleId?: string,
  ) {
    this.targetId = profile.targetId;
    this.promptPrefix = [options.systemPrompt?.trim(), profile.nativeSkillMountDir ? "" : skillPrompt(options)].filter(Boolean).join("\n\n");
    queueMicrotask(() => { for (const listener of this.nativeListeners) listener(this.nativeSessionId); });
  }

  async status(): Promise<HarnessSessionStatus> {
    return { state: this.closed ? "exited" : "idle", nativeSessionId: this.nativeSessionId };
  }

  async fileSize(): Promise<null> {
    return null;
  }

  async send(text: string, options: { messageId?: string } = {}): Promise<HarnessTurnResult> {
    const trimmed = text.trim();
    if (!trimmed) throw failedPrecondition("Message text must not be empty.");
    if (this.closed) throw unavailable("Desktop session is closed.");
    const messageId = options.messageId ?? randomUUID();
    this.emit({ type: "turn-started", messageId });
    if (this.bundleId && await isExecutableFile(AX_HELPER_PATH)) {
      await enableManualAccessibility(AX_HELPER_PATH, { pid: this.processId, bundleId: this.bundleId }).catch(() => undefined);
    }
    const payload = [this.profile.promptPreamble, this.promptPrefix, trimmed].filter(Boolean).join("\n\n");
    await dispatchDesktopPrompt(this.processId, this.windowTitle, payload, this.profile.submitKey ?? "return", {
      restoreFocus: this.profile.restoreFocus !== false,
      submitDelayMs: this.profile.submitDelayMs,
    });
    const replyText = `已派发到 ${this.profile.displayName} 桌面窗口。`;
    this.emit({ type: "notice", messageId, level: "info", text: replyText });
    const result: HarnessTurnResult = { messageId, nativeSessionId: this.nativeSessionId,
      accepted: true, complete: true, text: replyText };
    this.emit({ type: "turn-completed", result });
    return result;
  }

  async history() {
    return { messages: [], truncated: false };
  }

  onEvent(listener: (event: HarnessTurnEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  onNativeSession(listener: (nativeSessionId: string) => void) {
    this.nativeListeners.add(listener);
    listener(this.nativeSessionId);
    return () => { this.nativeListeners.delete(listener); };
  }

  async close() {
    this.closed = true;
    this.listeners.clear();
    this.nativeListeners.clear();
    this.cleanupPromise ??= this.cleanup();
    await this.cleanupPromise;
  }

  private emit(event: HarnessTurnEvent) {
    for (const listener of this.listeners) {
      try { listener(event); } catch {}
    }
  }
}

export class AgentDesktopAdapter implements HarnessAdapter {
  readonly cliVersionRange = ">=1.0.0";
  readonly targetId: string;
  readonly displayName: string;
  readonly kind = "desktop" as const;
  readonly capabilities: HarnessCapabilities;
  readonly loginSharing = "relogin" as const;

  private profile: DesktopAppProfile;
  private ready?: Promise<void>;

  constructor(private readonly defaults: DesktopAppProfile, private readonly runDesktopProcess = runProcess) {
    this.profile = defaults;
    this.targetId = defaults.targetId;
    this.displayName = defaults.displayName;
    const hasNativeSkills = Boolean(defaults.nativeSkillMountDir);
    const hasIsolation = Boolean(defaults.configDirEnv || defaults.supportsUserDataDir);
    const protocols = defaults.supportedModelProtocols ?? [];
    this.capabilities = Object.freeze<HarnessCapabilities>({
      releaseTier: defaults.releaseTier ?? "beta",
      detect: true,
      launch: true,
      resume: true,
      interrupt: Boolean(defaults.bundledCliRelPath),
      history: false,
      mcp: Boolean(defaults.mcpConfigPaths?.length),
      skills: hasNativeSkills,
      ...(hasNativeSkills ? { skillInjection: "native-directory" as const } : {}),
      ...(defaults.externalKeyConfig && { externalKeyConfig: defaults.externalKeyConfig }),
      modelOverride: protocols.length > 0,
      ...(defaults.reasoningEfforts?.length ? { reasoningEfforts: defaults.reasoningEfforts } : {}),
      dispatchOnly: true,
      isolatedProfile: hasIsolation,
      identityLogin: false,
      subscriptionOAuth: false,
      steer: false,
      openDesktop: process.platform === "darwin",
      openDesktopPlatforms: ["darwin"],
      openDesktopDirectory: defaults.openDesktopDirectory === true,
      recoveryActions: Object.freeze(["reopen-desktop"] as const),
      supportedModelProtocols: protocols,
      toolFreeSessions: false,
      assessmentWorkspace: false,
    });
  }

  private ensureProfile() {
    return this.ready ??= loadDesktopProfile(this.defaults).then((profile) => { this.profile = profile; }).catch(error => {
      this.ready = undefined;
      throw error;
    });
  }

  async resolveLocation(options?: HarnessLocationOptions) {
    await this.ensureProfile();
    const bundleId = await this.bundleIdFor(options?.installation.entryPath);
    const active = this.configFor(bundleId);
    const nativeDir = expand(active.nativeDir);
    const envOverride = this.profile.configDirEnv ? process.env[this.profile.configDirEnv]?.trim() : undefined;
    const baseDir = envOverride ? expand(envOverride) : nativeDir;
    if (options?.isolatedConfig && options.harnessDir && (this.profile.configDirEnv || this.profile.supportsUserDataDir)) {
      const isolatedDir = resolve(options.harnessDir);
      const env: Record<string, string> = { HOME: homedir() };
      if (this.profile.configDirEnv) {
        env[this.profile.configDirEnv] = isolatedDir;
        if (this.profile.bundledCliConfigEnv) env[this.profile.bundledCliConfigEnv] = isolatedDir;
      }
      return {
        nativeDir: baseDir,
        environment: { homeDir: homedir(), configDir: isolatedDir, dataDir: isolatedDir, tempDir: join(isolatedDir, "tmp"), env },
      };
    }
    return {
      nativeDir: baseDir,
      environment: {
        homeDir: homedir(),
        configDir: baseDir,
        env: { HOME: homedir(), ...(this.profile.configDirEnv ? { [this.profile.configDirEnv]: baseDir } : {}) },
      },
    };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus() {
    await this.ensureProfile();
    return { state: "unknown" as const };
  }

  async discoverNativeAssets(options?: HarnessDiscoverNativeAssetsOptions) {
    await this.ensureProfile();
    const bundleId = await this.bundleIdFor(options?.entryPath);
    const active = this.configFor(bundleId);
    const nativeDir = expand(active.nativeDir);
    const skillDirs = [join(nativeDir, "skills"), ...(this.profile.nativeSkillDirs ?? []).map(expand)];
    const mcpKeys = [...new Set([...(this.profile.mcpConfigKey ? [this.profile.mcpConfigKey] : []), "mcpServers", "servers"])];
    const mcpFiles = (active.mcpConfigPaths ?? []).map(path => ({
      path: expand(path),
      keys: mcpKeys,
    }));
    return discoverStandardNativeAssets({ skillDirs, mcpFiles });
  }

  async discover(): Promise<HarnessInstallation[]> {
    await this.ensureProfile();
    const seen = new Set<string>();
    const rows: HarnessInstallation[] = [];
    for (const candidate of this.profile.appPaths) {
      const path = expand(candidate);
      if (seen.has(path) || !(await exists(path))) continue;
      seen.add(path);
      rows.push(await this.probe(path));
    }
    return rows;
  }

  async probe(entryPath: string): Promise<HarnessInstallation> {
    await this.ensureProfile();
    const target = expand(entryPath);
    const base = { targetId: this.targetId, displayName: this.displayName, kind: this.kind, entryPath: target };
    if (!(await exists(target))) return { ...base, version: null, available: false, reason: "ENTRY_NOT_FOUND" };
    if (!await this.matchesBundle(target))
      return { ...base, version: null, available: false, reason: "DESKTOP_BUNDLE_ID_MISMATCH" };
    const bundleId = await this.bundleIdFor(target);
    return { ...base, version: await appVersion(target), available: true, configDir: expand(this.configFor(bundleId).nativeDir) };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    await this.ensureProfile();
    const app = await this.appPath(options.entryPath);
    const isolatedArgs = this.profile.supportsUserDataDir && options.environment?.configDir
      ? ["-n", "-a", app, "--args", `--user-data-dir=${resolve(options.environment.configDir)}`]
      : ["-a", app];
    return { command: "/usr/bin/open", args: isolatedArgs, cwd: resolve(options.cwd),
      env: buildIsolatedEnv(process.env, { HOME: homedir(), ...options.environment?.env }) };
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    if (options.omitTools)
      throw notSupported("A closed desktop app cannot guarantee a tool-free native session.", { code: "ADAPTER_TOOL_FREE_UNSUPPORTED" });
    await this.ensureProfile();
    const path = await this.appPath(options.entryPath);
    if (options.modelEndpoint && this.profile.bundledCliRelPath) {
      const cliEntry = join(path, this.profile.bundledCliRelPath);
      if (await isExecutableFile(cliEntry)) {
        const configEnvKey = this.profile.bundledCliConfigEnv ?? "WORKBUDDY_CONFIG_DIR";
        const baseConfigDir = options.environment?.configDir
          ?? options.environment?.env?.[configEnvKey]
          ?? (this.profile.configDirEnv ? options.environment?.env?.[this.profile.configDirEnv] : undefined)
          ?? expand(this.profile.nativeDir);
        const profileDir = basename(resolve(baseConfigDir)) === "shiko-profile"
          ? resolve(baseConfigDir)
          : join(resolve(baseConfigDir), "shiko-profile");
        return openCodebuddyHeadlessSession({
          targetId: this.targetId,
          entryPath: cliEntry,
          profileDir,
          configEnvKey,
          extraEnv: this.profile.bundledCliEnv,
          sessionOptions: options,
          endpoint: options.modelEndpoint,
        });
      }
    }
    if (process.platform !== "darwin")
      throw notSupported("The Agent Desktop adapter currently requires macOS Accessibility automation.");
    const bundleId = await this.bundleIdFor(path);
    const activeConfig = this.configFor(bundleId);
    const mcp = await prepareDesktopMcpConfig(activeConfig, options.mcpServers);
    let cleanupSkills: (() => Promise<void>) | undefined;
    try {
      if (this.profile.nativeSkillMountDir && options.skills?.length) {
        const mountDir = options.environment?.configDir && this.profile.configDirEnv
          ? join(resolve(options.environment.configDir), "skills")
          : expand(this.profile.nativeSkillMountDir);
        cleanupSkills = await mountHarnessSkills(mountDir, options.skills);
      }
      const cleanupAll = async () => {
        await cleanupSkills?.().catch(() => undefined);
        await mcp.cleanup().catch(() => undefined);
      };
      return await this.openPreparedSession(options, path, bundleId, cleanupAll);
    } catch (error) {
      await cleanupSkills?.().catch(() => undefined);
      await mcp.cleanup().catch(() => undefined);
      throw error;
    }
  }

  private async openPreparedSession(options: HarnessSessionOptions, path: string, bundleId: string | undefined, cleanup: () => Promise<void>) {
    const processId = await this.ensureRunning(path, bundleId, options.environment);
    if (bundleId && await isExecutableFile(AX_HELPER_PATH)) {
      await enableManualAccessibility(AX_HELPER_PATH, { pid: processId, bundleId }).catch(() => undefined);
    }
    const requested = options.action === "resume" ? options.nativeSessionId?.trim()
      : this.profile.windowPattern ? undefined : options.title?.trim();
    const selected = selectDesktopWindow(await listDesktopWindows(processId), this.profile, requested);
    if (!await focusDesktopWindow(processId, selected)) {
      throw failedPrecondition(`Could not focus the ${this.displayName} window "${selected}".`, { code: "DESKTOP_WINDOW_NOT_FOCUSED" });
    }
    return new DesktopSession(this.profile, processId, selected, selected, options, cleanup, bundleId);
  }

  async openDesktop(options: HarnessOpenDesktopOptions): Promise<HarnessOpenDesktopResult> {
    await this.ensureProfile();
    const app = await this.appPath(options.installation.entryPath);
    const isolatedDir = options.environment?.configDir;
    const args = this.profile.supportsUserDataDir && isolatedDir ? [`--user-data-dir=${resolve(isolatedDir)}`] : undefined;
    const env = options.environment?.env;
    const directory = this.capabilities.openDesktopDirectory && options.openDirectory === true && options.cwd ? resolve(options.cwd) : undefined;
    await openDesktopApp(app, { args, env, newInstance: Boolean(args?.length), directory }, this.runDesktopProcess);
    return { opened: true };
  }

  async recover({ action, installation }: HarnessRecoverOptions): Promise<HarnessRecoverResult> {
    await this.ensureProfile();
    if (!this.capabilities.recoveryActions?.includes(action))
      throw notSupported("Host recovery unavailable.");
    if (action === "reopen-desktop") {
      const path = await this.appPath(installation.entryPath, []);
      const quit = await quitDesktopApp(this.profile.bundleIds?.length ? path : this.profile.appNames[0] ?? this.displayName);
      if (!quit) return { recovered: false, action, reason: "DESKTOP_QUIT_TIMEOUT" };
      await openDesktopApp(path);
      return { recovered: true, action };
    }
    return { recovered: false, action };
  }

  async listNativeSessions({ limit = 50 }: { limit?: number } = {}) {
    await this.ensureProfile();
    const processId = await this.findProcess();
    const windows = processId ? await listDesktopWindows(processId) : [];
    return windows.slice(0, limit).map((title) => ({ targetId: this.targetId, nativeSessionId: title,
      title, cwd: undefined as string | undefined }));
  }

  private async appPath(entryPath: string, alternatives = this.profile.appPaths) {
    const candidates = [entryPath, ...alternatives].map(expand);
    for (const candidate of candidates) if (await exists(candidate) && await this.matchesBundle(candidate)) return candidate;
    throw failedPrecondition(`${this.displayName} is not installed.`, { code: "DESKTOP_APP_NOT_INSTALLED" });
  }

  private async readBundleId(path: string) {
    const result = await runProcess("/usr/bin/defaults", ["read", join(path, "Contents", "Info.plist"), "CFBundleIdentifier"], { timeoutMs: 3_000 });
    return result.code === 0 ? result.stdout.trim() : "";
  }

  private async matchesBundle(path: string) {
    return !this.profile.bundleIds?.length || this.profile.bundleIds.includes(await this.readBundleId(path));
  }

  private bundleIdFor(path?: string) {
    return path && this.profile.bundleIds?.length ? this.readBundleId(expand(path)) : undefined;
  }

  private configFor(bundleId?: string) {
    const { legacyConfig } = this.profile;
    if (!legacyConfig || legacyConfig.bundleId !== bundleId) return this.profile;
    return {
      ...this.profile,
      nativeDir: this.profile.nativeDir === this.defaults.nativeDir ? legacyConfig.nativeDir : this.profile.nativeDir,
      mcpConfigPaths: this.profile.mcpConfigPaths === this.defaults.mcpConfigPaths ? legacyConfig.mcpConfigPaths : this.profile.mcpConfigPaths,
    };
  }

  private findProcess(bundleId?: string) {
    return findDesktopProcess(bundleId ? [bundleId] : this.profile.bundleIds ?? [], this.profile.processNames);
  }

  private async ensureRunning(path: string, bundleId?: string, environment?: HarnessSessionOptions["environment"]) {
    const running = await this.findProcess(bundleId);
    if (running) return running;
    const isolatedDir = environment?.configDir;
    const args = this.profile.supportsUserDataDir && isolatedDir ? [`--user-data-dir=${resolve(isolatedDir)}`] : undefined;
    await openDesktopApp(path, { args, env: environment?.env, newInstance: Boolean(args?.length) });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      await delay(300);
      const processId = await this.findProcess(bundleId);
      if (processId) return processId;
    }
    throw unavailable(`${this.displayName} did not start.`);
  }
}

export function createAgentDesktopAdapter(profile: DesktopAppProfile) {
  return new AgentDesktopAdapter(profile);
}
export { runTraeWizard, enableManualAccessibility, setWizardCredential, pasteWizardCredential, selectDesktopWizardWindow,
  type TraeWizardDriver, type TraeWizardInput, type TraeWizardResult, type TraeWizardStep } from "./trae-wizard.js";
export { configureTraeGateway, type TraeGatewayRuntime } from "./trae-gateway.js";
