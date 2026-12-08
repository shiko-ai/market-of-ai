import { randomUUID } from "node:crypto";
import { chmod, lstat, readdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  failedPrecondition,
  type HarnessAuthCancelOptions,
  type HarnessAuthEvent,
  type HarnessAuthStartResult,
} from "@vortex-of-ai/ai-law-contracts";
import { isPathWithin, runProcess } from "@vortex-of-ai/ai-tide-core";
import { connectAcpStdio, isolatedAuthDirectory } from "@vortex-of-ai/ai-tide-core/adapter";

const DEFAULT_READY_TIMEOUT_MS = 15_000;
const DEFAULT_ACP_READY_TIMEOUT_MS = 5_000;
const DEFAULT_FLOW_TIMEOUT_MS = 300_000;
const DEFAULT_POLL_INTERVAL_MS = 500;
const MAX_CAPTURE_BYTES = 32_768;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const URL_TOKEN_RE = /https?:\/\/[^\s<>"'`)\]]+/g;
const TRAILING_PUNCT_RE = /[.,;:!?)]+$/;
const LABELED_DEVICE_CODE_RE = /(?:user_code=|enter code:\s*|code:\s*)([A-Z0-9]{3,8}-[A-Z0-9]{3,8})\b/i;
const GENERIC_DEVICE_CODE_RE = /\b([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\b/;
const EXPIRES_IN_SEC_RE = /\bexpires?\s+in\s+(\d{1,6})\s*s(?:ec(?:onds?)?)?\b/i;

function isMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function isUnsupportedChmodError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOSYS" || code === "EOPNOTSUPP" || code === "ENOENT";
}

async function chmodBestEffort(path: string, mode: number): Promise<void> {
  if (process.platform === "win32") return;
  try {
    await chmod(path, mode);
  } catch (error) {
    if (!isUnsupportedChmodError(error)) throw error;
  }
}

export function normalizeSafeAuthUrl(raw: string | undefined, allowHttpLoopback = false): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().replace(TRAILING_PUNCT_RE, "");
  if (!cleaned) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return undefined;
  }
  if (parsed.username || parsed.password) return undefined;
  if (parsed.protocol === "https:") return parsed.href;
  if (allowHttpLoopback && parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return parsed.href;
  }
  return undefined;
}

export interface DeviceCodeParseOptions {
  urlPattern?: RegExp;
  codePattern?: RegExp;
  expiresPattern?: RegExp;
}

export function parseDeviceCodeOutput(
  raw: string,
  options: DeviceCodeParseOptions = {},
): Omit<HarnessAuthStartResult, "flowId"> | undefined {
  const output = stripVTControlCharacters(raw);
  const urls = (output.match(URL_TOKEN_RE) ?? [])
    .map((candidate) => normalizeSafeAuthUrl(candidate, false))
    .filter((url): url is string => Boolean(url));
  const verificationUri = options.urlPattern
    ? urls.find((url) => options.urlPattern!.test(url))
    : urls[0];
  if (!verificationUri) return undefined;

  let userCode: string | undefined;
  if (options.codePattern) {
    const match = options.codePattern.exec(output);
    userCode = (match?.[1] ?? match?.[0])?.trim();
  } else {
    const labeled = LABELED_DEVICE_CODE_RE.exec(output);
    userCode = (labeled?.[1] ?? GENERIC_DEVICE_CODE_RE.exec(output)?.[1])?.trim();
  }
  if (!userCode) return undefined;

  const expiresMatch = (options.expiresPattern ?? EXPIRES_IN_SEC_RE).exec(output);
  const parsedExpires = expiresMatch?.[1] ? Number.parseInt(expiresMatch[1], 10) : NaN;
  const expiresInSec = Number.isSafeInteger(parsedExpires) && parsedExpires > 0 ? parsedExpires : undefined;

  return {
    kind: "device-code",
    verificationUri,
    userCode,
    ...(expiresInSec !== undefined ? { expiresInSec } : {}),
  };
}

export interface BrowserAuthUrlParseOptions {
  urlPattern?: RegExp;
  allowHttpLoopback?: boolean;
}

export function parseBrowserAuthUrl(
  raw: string,
  options: BrowserAuthUrlParseOptions = {},
): Omit<HarnessAuthStartResult, "flowId"> | undefined {
  const output = stripVTControlCharacters(raw);
  const urls = (output.match(URL_TOKEN_RE) ?? [])
    .map((candidate) => normalizeSafeAuthUrl(candidate, options.allowHttpLoopback === true))
    .filter((url): url is string => Boolean(url));
  const authUrl = options.urlPattern
    ? urls.find((url) => options.urlPattern!.test(url))
    : urls[0];
  if (!authUrl) return undefined;
  return { kind: "browser", authUrl };
}

/** Validates an isolated non-native account directory and enforces 0700 permissions on POSIX. */
export async function ensureIsolatedAuthDir(dir: string | undefined, nativeDir: string): Promise<string> {
  const verified = await isolatedAuthDirectory(dir, nativeDir);
  await chmodBestEffort(verified, 0o700);
  return verified;
}

async function hardenEntry(root: string, target: string, depth: number): Promise<void> {
  if (depth > 5 || !isPathWithin(root, target)) return;
  const info = await lstat(target).catch((error) => {
    if (isMissingError(error)) return undefined;
    throw error;
  });
  if (!info || info.isSymbolicLink()) return;
  if (info.isFile()) {
    await chmodBestEffort(target, 0o600);
    return;
  }
  if (info.isDirectory()) {
    await chmodBestEffort(target, 0o700);
    const entries = await readdir(target).catch(() => []);
    for (const entry of entries) {
      await hardenEntry(root, join(target, entry), depth + 1);
    }
  }
}

/** Recursively enforces 0700 on directories and 0600 on regular files within an isolated auth root. */
export async function hardenSecretFiles(rootDir: string, relPaths: readonly string[]): Promise<void> {
  if (process.platform === "win32") return;
  const canonicalRoot = await realpath(rootDir).catch(() => undefined);
  if (!canonicalRoot) return;
  await chmodBestEffort(canonicalRoot, 0o700);
  for (const rel of relPaths) {
    const target = resolve(canonicalRoot, rel);
    if (!isPathWithin(canonicalRoot, target)) continue;
    await hardenEntry(canonicalRoot, target, 0);
  }
}

/** Atomically removes specific credential files/directories strictly inside a validated isolated directory. */
export async function clearIsolatedAuthArtifacts(
  dir: string | undefined,
  nativeDir: string,
  relPaths: readonly string[],
): Promise<string> {
  const verified = await ensureIsolatedAuthDir(dir, nativeDir);
  const canonicalRoot = await realpath(verified);
  for (const rel of relPaths) {
    const target = resolve(canonicalRoot, rel);
    if (target === canonicalRoot || !isPathWithin(canonicalRoot, target)) {
      throw failedPrecondition("Isolated logout path escaped its private profile.");
    }
    await rm(target, { recursive: true, force: true });
  }
  return verified;
}

export function withBrowserEnv(
  env: Record<string, string>,
  browserLauncherPath?: string,
): Record<string, string> {
  return browserLauncherPath?.trim()
    ? { ...env, BROWSER: browserLauncherPath }
    : { ...env };
}

export async function launchAuthBrowser(browserLauncherPath: string | undefined, url: string): Promise<void> {
  if (!browserLauncherPath?.trim()) return;
  await runProcess(browserLauncherPath, [url], { timeoutMs: 10_000 }).catch(() => undefined);
}

export interface CliProcessAuthSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  mode: "device-code" | "browser" | "web-watcher";
  parse: (output: string) => Omit<HarnessAuthStartResult, "flowId"> | undefined;
  browserLauncherPath?: string;
  openCapturedUrl?: boolean;
  requireUrl?: boolean;
  readyTimeoutMs?: number;
  timeoutMs?: number;
  isAuthenticated?: () => Promise<boolean>;
  pollIntervalMs?: number;
  onCompleted?: () => Promise<void>;
}

export interface CliAcpAuthSpec {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  label: string;
  methodId: string;
  authUrlNotification?: string;
  browserLauncherPath?: string;
  openCapturedUrl?: boolean;
  readyTimeoutMs?: number;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  onCompleted?: () => Promise<void>;
}

export interface CliTerminalAuthSpec {
  dir: string | undefined;
  nativeDir: string;
  terminalArgs: string[];
}

interface ActiveFlow {
  cancel(): Promise<void>;
}

/** Shared high-cohesion manager for isolated CLI authentication flows with zero-orphan teardown. */
export class CliAuthManager {
  private readonly flows = new Map<string, ActiveFlow>();
  private readonly listeners = new Set<(event: HarnessAuthEvent) => void>();

  onEvent(listener: (event: HarnessAuthEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: HarnessAuthEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures from flow cleanup.
      }
    }
  }

  async cancel(target: string | HarnessAuthCancelOptions): Promise<{ cancelled: boolean }> {
    const flowId = typeof target === "string" ? target : target?.flowId;
    const flow = flowId ? this.flows.get(flowId) : undefined;
    if (!flow) return { cancelled: false };
    await flow.cancel();
    return { cancelled: true };
  }

  async dispose(): Promise<void> {
    await Promise.allSettled(Array.from(this.flows.values(), (flow) => flow.cancel()));
    this.flows.clear();
  }

  async startTerminalFlow(spec: CliTerminalAuthSpec): Promise<HarnessAuthStartResult> {
    await ensureIsolatedAuthDir(spec.dir, spec.nativeDir);
    return {
      flowId: randomUUID(),
      kind: "terminal",
      terminalArgs: [...spec.terminalArgs],
    };
  }

  async startProcessFlow(spec: CliProcessAuthSpec): Promise<HarnessAuthStartResult> {
    const flowId = randomUUID();
    const controller = new AbortController();
    let output = "";
    let cancelled = false;
    let watcherAuthenticated = false;
    let emitted = false;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let polling = false;
    let readySettled = false;
    let resolveReady: (value?: Omit<HarnessAuthStartResult, "flowId">) => void = () => {};
    const readyPromise = new Promise<Omit<HarnessAuthStartResult, "flowId"> | undefined>((resolvePrompt) => {
      resolveReady = (value) => {
        if (readySettled) return;
        readySettled = true;
        resolvePrompt(value);
      };
    });

    const stopPolling = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
    };

    const emitOnce = (state: HarnessAuthEvent["state"], reason?: string) => {
      if (emitted) return;
      emitted = true;
      this.emit({ flowId, state, ...(reason ? { reason } : {}) });
    };

    const stopped = runProcess(spec.command, spec.args, {
      cwd: spec.cwd ?? homedir(),
      env: spec.env,
      signal: controller.signal,
      timeoutMs: spec.timeoutMs ?? DEFAULT_FLOW_TIMEOUT_MS,
      maxOutputBytes: MAX_CAPTURE_BYTES,
      onOutput: (chunk: Buffer) => {
        if (readySettled) return;
        output = (output + chunk.toString("utf8")).slice(-MAX_CAPTURE_BYTES);
        const parsed = spec.parse(output);
        if (parsed) resolveReady(parsed);
      },
    }).then(async (result) => {
      stopPolling();
      this.flows.delete(flowId);
      resolveReady(undefined);
      if (watcherAuthenticated) {
        await spec.onCompleted?.().catch(() => undefined);
        emitOnce("completed");
        return;
      }
      if (cancelled || controller.signal.aborted) {
        emitOnce("cancelled");
        return;
      }
      if (result.timedOut) {
        emitOnce("failed", "LOGIN_EXPIRED");
        return;
      }
      if (result.code === 0) {
        await spec.onCompleted?.().catch(() => undefined);
        emitOnce("completed");
        return;
      }
      emitOnce("failed", "LOGIN_FAILED");
    });

    this.flows.set(flowId, {
      cancel: async () => {
        cancelled = true;
        stopPolling();
        controller.abort();
        await stopped;
      },
    });

    const readyTimeoutMs = spec.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    const readyTimer = setTimeout(() => resolveReady(undefined), readyTimeoutMs).unref();
    const info = await readyPromise;
    clearTimeout(readyTimer);

    if (!info) {
      if (spec.mode === "browser" && spec.requireUrl === false && this.flows.has(flowId)) {
        return { flowId, kind: "browser" };
      }
      await this.cancel(flowId);
      throw failedPrecondition(
        spec.mode === "device-code"
          ? "The CLI did not provide a device code."
          : "The CLI did not provide a sign-in URL.",
        { code: "LOGIN_FAILED" },
      );
    }

    const launchUrl = info.authUrl ?? (info.kind === "browser" ? info.verificationUri : undefined);
    if (spec.openCapturedUrl && launchUrl && spec.browserLauncherPath) {
      await launchAuthBrowser(spec.browserLauncherPath, launchUrl);
    }

    if (spec.mode === "web-watcher" && spec.isAuthenticated) {
      const checkAuth = async () => {
        if (polling || cancelled || watcherAuthenticated || !this.flows.has(flowId)) return;
        polling = true;
        try {
          if (await spec.isAuthenticated!()) {
            watcherAuthenticated = true;
            stopPolling();
            controller.abort();
          }
        } catch {
          // Keep polling until deadline or cancellation.
        } finally {
          polling = false;
        }
      };
      pollTimer = setInterval(() => {
        void checkAuth();
      }, spec.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
      pollTimer.unref();
      void checkAuth();
    }

    return { ...info, flowId };
  }

  async startAcpAuthFlow(spec: CliAcpAuthSpec): Promise<HarnessAuthStartResult> {
    const flowId = randomUUID();
    const connection = await connectAcpStdio(
      {
        command: spec.command,
        args: spec.args,
        cwd: spec.cwd ?? homedir(),
        env: spec.env,
      },
      {
        label: spec.label,
        timeoutMs: spec.connectTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
      },
    ).catch(() => {
      throw failedPrecondition(`Could not start ${spec.label} authentication.`, { code: "LOGIN_FAILED" });
    });

    let cancelled = false;
    let emitted = false;
    let capturedUrl: string | undefined;
    let readySettled = false;
    let resolveReady: (outcome: "url" | "completed" | "failed" | "timeout") => void = () => {};
    const readyPromise = new Promise<"url" | "completed" | "failed" | "timeout">((resolveState) => {
      resolveReady = (outcome) => {
        if (readySettled) return;
        readySettled = true;
        resolveState(outcome);
      };
    });

    const emitOnce = (state: HarnessAuthEvent["state"], reason?: string) => {
      if (emitted) return;
      emitted = true;
      this.emit({ flowId, state, ...(reason ? { reason } : {}) });
    };

    const offAuthUrl = spec.authUrlNotification
      ? connection.peer.onNotification(spec.authUrlNotification, (params) => {
          const rawUrl = typeof params?.authUrl === "string"
            ? params.authUrl
            : typeof params?.url === "string"
              ? params.url
              : undefined;
          const url = normalizeSafeAuthUrl(rawUrl, false);
          if (url) {
            capturedUrl = url;
            resolveReady("url");
          }
        })
      : undefined;

    let stopPromise: Promise<void> | undefined;
    const stopConnection = () => {
      offAuthUrl?.();
      stopPromise ??= connection.stop().catch(() => undefined);
      return stopPromise;
    };

    let authFinished: Promise<void>;
    const authCall = connection.peer.call("authenticate", { methodId: spec.methodId }, spec.timeoutMs ?? DEFAULT_FLOW_TIMEOUT_MS);

    authFinished = authCall.then(
      async () => {
        this.flows.delete(flowId);
        await stopConnection();
        if (cancelled) {
          emitOnce("cancelled");
          return;
        }
        await spec.onCompleted?.().catch(() => undefined);
        resolveReady("completed");
        emitOnce("completed");
      },
      async (error: unknown) => {
        this.flows.delete(flowId);
        await stopConnection();
        if (cancelled) {
          emitOnce("cancelled");
          return;
        }
        const code = (error as { code?: string } | null)?.code;
        resolveReady("failed");
        emitOnce("failed", code === "TIMEOUT" ? "LOGIN_EXPIRED" : "LOGIN_FAILED");
      },
    );

    this.flows.set(flowId, {
      cancel: async () => {
        cancelled = true;
        this.flows.delete(flowId);
        await stopConnection();
        await authFinished.catch(() => undefined);
        emitOnce("cancelled");
      },
    });

    const readyTimer = setTimeout(() => resolveReady("timeout"), spec.readyTimeoutMs ?? DEFAULT_ACP_READY_TIMEOUT_MS).unref();
    const outcome = await readyPromise;
    clearTimeout(readyTimer);

    if (outcome === "failed") {
      await authFinished;
      throw failedPrecondition(`${spec.label} authentication failed.`, { code: "LOGIN_FAILED" });
    }

    if (spec.openCapturedUrl && capturedUrl && spec.browserLauncherPath) {
      await launchAuthBrowser(spec.browserLauncherPath, capturedUrl);
    }

    return {
      flowId,
      kind: "browser",
      ...(capturedUrl ? { authUrl: capturedUrl } : {}),
    };
  }
}
