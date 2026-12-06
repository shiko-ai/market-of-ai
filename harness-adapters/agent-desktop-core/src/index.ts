import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  failedPrecondition, notSupported, unavailable,
  type HarnessAdapter, type HarnessCapabilities, type HarnessInstallation, type HarnessLaunchPlan,
  type HarnessOpenDesktopOptions, type HarnessOpenDesktopResult, type HarnessRecoverOptions,
  type HarnessRecoverResult, type HarnessSession, type HarnessSessionOptions, type HarnessSessionStatus,
  type HarnessTurnEvent, type HarnessTurnResult,
} from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, runProcess } from "@vortex-of-ai/ai-tide-core";
import {
  dispatchDesktopPrompt, focusDesktopWindow, listDesktopWindows, listProcesses, openDesktopApp, quitDesktopApp,
} from "./macos.js";
import { prepareDesktopMcpConfig } from "./mcp-config.js";
import { loadDesktopProfile } from "./profile.js";

export interface DesktopAppProfile {
  targetId: string;
  displayName: string;
  /** Absolute or ~-relative .app candidates, most specific first. */
  appPaths: string[];
  /** Process names exposed by System Events. */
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

class DesktopSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId: string;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly nativeListeners = new Set<(nativeSessionId: string) => void>();
  private closed = false;
  private readonly promptPrefix: string;
  private cleanupPromise?: Promise<void>;

  constructor(
    private readonly profile: DesktopAppProfile,
    private readonly processName: string,
    private readonly windowTitle: string,
    readonly nativeSessionId: string,
    options: HarnessSessionOptions,
    private readonly cleanup: () => Promise<void> = async () => {},
  ) {
    this.targetId = profile.targetId;
    this.promptPrefix = [options.systemPrompt?.trim(), skillPrompt(options)].filter(Boolean).join("\n\n");
    queueMicrotask(() => { for (const listener of this.nativeListeners) listener(this.nativeSessionId); });
  }

  async status(): Promise<HarnessSessionStatus> {
    return { state: this.closed ? "exited" : "idle", nativeSessionId: this.nativeSessionId };
  }

  async send(text: string, options: { messageId?: string } = {}): Promise<HarnessTurnResult> {
    const trimmed = text.trim();
    if (!trimmed) throw failedPrecondition("Message text must not be empty.");
    if (this.closed) throw unavailable("Desktop session is closed.");
    const messageId = options.messageId ?? randomUUID();
    this.emit({ type: "turn-started", messageId });
    const payload = [this.profile.promptPreamble, this.promptPrefix, trimmed].filter(Boolean).join("\n\n");
    await dispatchDesktopPrompt(this.processName, this.windowTitle, payload, this.profile.submitKey ?? "return", {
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

  constructor(private readonly defaults: DesktopAppProfile) {
    this.profile = defaults;
    this.targetId = defaults.targetId;
    this.displayName = defaults.displayName;
    this.capabilities = Object.freeze<HarnessCapabilities>({
      detect: true,
      launch: true,
      resume: true,
      interrupt: false,
      history: false,
      mcp: Boolean(defaults.mcpConfigPaths?.length),
      skills: true,
      modelOverride: false,
      dispatchOnly: true,
      isolatedProfile: false,
      identityLogin: false,
      subscriptionOAuth: false,
      steer: false,
      openDesktop: process.platform === "darwin",
      openDesktopPlatforms: ["darwin"],
      openDesktopDirectory: false,
      recoveryActions: Object.freeze(["reopen-desktop"] as const),
      supportedModelProtocols: [],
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

  async resolveLocation() {
    await this.ensureProfile();
    return { nativeDir: expand(this.profile.nativeDir),
      environment: { homeDir: homedir(), env: { HOME: homedir() } } };
  }

  async shareLogin(): Promise<void> {}

  async loginStatus() {
    await this.ensureProfile();
    return { state: "unknown" as const };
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
    return { ...base, version: await appVersion(target), available: true, configDir: expand(this.profile.nativeDir) };
  }

  async prepareLaunch(options: HarnessSessionOptions): Promise<HarnessLaunchPlan> {
    await this.ensureProfile();
    const app = await this.appPath(options.entryPath);
    return { command: "/usr/bin/open", args: ["-a", app], cwd: resolve(options.cwd),
      env: buildIsolatedEnv(process.env, { HOME: homedir(), ...options.environment?.env }) };
  }

  async openSession(options: HarnessSessionOptions): Promise<HarnessSession> {
    if (process.platform !== "darwin")
      throw notSupported("The Agent Desktop adapter currently requires macOS Accessibility automation.");
    if (options.omitTools)
      throw notSupported("A closed desktop app cannot guarantee a tool-free native session.", { code: "ADAPTER_TOOL_FREE_UNSUPPORTED" });
    await this.ensureProfile();
    const mcp = await prepareDesktopMcpConfig(this.profile, options.mcpServers);
    try {
      return await this.openPreparedSession(options, mcp.cleanup);
    } catch (error) {
      await mcp.cleanup().catch(() => undefined);
      throw error;
    }
  }

  private async openPreparedSession(options: HarnessSessionOptions, cleanup: () => Promise<void>) {
    await this.appPath(options.entryPath);
    await this.ensureRunning();
    const requested = options.action === "resume" ? options.nativeSessionId?.trim()
      : this.profile.windowPattern ? undefined : options.title?.trim();
    const desktop = await listDesktopWindows(this.profile.processNames);
    const selected = selectDesktopWindow(desktop?.windows ?? [], this.profile, requested);
    if (!desktop || !await focusDesktopWindow(desktop.processName, selected)) {
      throw failedPrecondition(`Could not focus the ${this.displayName} window "${selected}".`, { code: "DESKTOP_WINDOW_NOT_FOCUSED" });
    }
    return new DesktopSession(this.profile, desktop.processName, selected, selected, options, cleanup);
  }

  async openDesktop(options: HarnessOpenDesktopOptions): Promise<HarnessOpenDesktopResult> {
    await this.ensureProfile();
    await openDesktopApp(await this.appPath(options.installation.entryPath));
    return { opened: true };
  }

  async recover({ action, installation }: HarnessRecoverOptions): Promise<HarnessRecoverResult> {
    await this.ensureProfile();
    if (!this.capabilities.recoveryActions?.includes(action))
      throw notSupported("Host recovery unavailable.");
    if (action === "reopen-desktop") {
      await quitDesktopApp(this.profile.appNames[0] ?? this.displayName);
      await delay(500);
      await openDesktopApp(await this.appPath(installation.entryPath));
      return { recovered: true, action };
    }
    return { recovered: false, action };
  }

  async listNativeSessions({ limit = 50 }: { limit?: number } = {}) {
    await this.ensureProfile();
    const windows = (await listDesktopWindows(this.profile.processNames))?.windows ?? [];
    return windows.slice(0, limit).map((title) => ({ targetId: this.targetId, nativeSessionId: title,
      title, cwd: undefined as string | undefined }));
  }

  private async appPath(entryPath: string) {
    if (entryPath.endsWith(".app") && await exists(expand(entryPath))) return expand(entryPath);
    const candidates = [entryPath, ...this.profile.appPaths].map(expand);
    for (const candidate of candidates) if (await exists(candidate)) return candidate;
    throw failedPrecondition(`${this.displayName} is not installed.`, { code: "DESKTOP_APP_NOT_INSTALLED" });
  }

  private async ensureRunning() {
    if ((await listProcesses()).some((name) => this.profile.processNames.includes(name))) return;
    await openDesktopApp(await this.appPath(this.profile.appPaths[0]));
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      await delay(300);
      if ((await listProcesses()).some((name) => this.profile.processNames.includes(name))) return;
    }
    throw unavailable(`${this.displayName} did not start.`);
  }
}

export function createAgentDesktopAdapter(profile: DesktopAppProfile) {
  return new AgentDesktopAdapter(profile);
}
