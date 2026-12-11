import { buildSessionMetrics, mergeSessionMetrics, pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import {
  asRecord,
  asString,
  extractOpenCodeUsage,
  mapOpenCodeParts,
  mapOpenCodeMessages,
  OpenCodeTurnStream,
  parseProviderContextWindows,
  type OpenCodeUsageSample,
} from "./transcript.js";
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import {
  HARNESS_STEER_REASONS,
  VortexError,
  conflict,
  failedPrecondition,
  invalidArgument,
  isVortexError,
  notSupported,
  timeoutError,
  unavailable,
  type HarnessHistoryOptions,
  type HarnessHistoryResult,
  type HarnessNativeCommand,
  type HarnessSendOptions,
  type HarnessSession,
  type HarnessSessionMetrics,
  type HarnessSessionStatus,
  type HarnessSteerOptions,
  type HarnessSteerResult,
  type HarnessTurnEvent,
  type HarnessTurnResult,
  type HarnessTuiConnection,
} from "@vortex-of-ai/ai-law-contracts";
import { stopOwned } from "@vortex-of-ai/ai-tide-core";
import { OPENCODE_TARGET_ID } from "./location.js";
import { openCodeSessionSize } from "./file-size.js";

const METRICS_THROTTLE_MS = 500;

function stripSpeed(metrics: HarnessSessionMetrics | undefined): HarnessSessionMetrics | undefined {
  if (!metrics || (metrics.tokensPerSec === undefined && metrics.speedBasis === undefined)) return metrics;
  const { tokensPerSec: _t, speedBasis: _b, ...rest } = metrics;
  return rest.model !== undefined || rest.contextUsedTokens !== undefined || rest.contextWindowTokens !== undefined ? rest : undefined;
}

function rollbackSpeed(current: HarnessSessionMetrics | undefined, snapshot: HarnessSessionMetrics | undefined) {
  if (!current) return snapshot;
  const base = stripSpeed(current);
  const sameModel = !current.model || !snapshot?.model || current.model === snapshot.model;
  return sameModel && snapshot?.tokensPerSec !== undefined
    ? { ...base, tokensPerSec: snapshot.tokensPerSec, ...(snapshot.speedBasis !== undefined && { speedBasis: snapshot.speedBasis }) }
    : base;
}

function buildOpenCodePatch(
  usage: OpenCodeUsageSample,
  streamDurationMs: number | undefined,
  nativeWindow: number | undefined,
): HarnessSessionMetrics | undefined {
  const model = usage.providerId && usage.model ? `${usage.providerId}/${usage.model}` : usage.model;
  const base = {
    model,
    inputTokens: usage.inputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    cacheAccounting: "separate" as const,
    contextWindowTokens: nativeWindow,
    outputTokens: usage.outputTokens,
    reasoningTokens: usage.reasoningTokens,
    reasoningAccounting: "separate" as const,
  };
  if (streamDurationMs !== undefined) {
    const streamed = buildSessionMetrics({ ...base, durationMs: streamDurationMs, speedBasis: "stream" });
    if (streamed?.tokensPerSec !== undefined) return streamed;
  }
  return buildSessionMetrics({
    ...base,
    ...(usage.turnDurationMs !== undefined ? { durationMs: usage.turnDurationMs, speedBasis: "turn" as const } : {}),
  });
}

function postTurn(url: URL, headers: Record<string, string>, payload: string | undefined, signal: AbortSignal) {
  return new Promise<{ status: number; raw: string }>((resolve, reject) => {
    // Skip the global agent's socket timeout for this long-running request.
    const request = httpRequest(url, { method: "POST", headers, signal, agent: false }, response => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        response.destroy();
        reject(unavailable(`OpenCode HTTP ${status} on POST ${url.pathname}: unexpected redirect.`));
        return;
      }
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { raw += chunk; });
      response.once("end", () => resolve({ status, raw }));
      response.once("error", error => {
        if (signal.aborted) reject(signal.reason);
        else if (status < 200 || status >= 300) resolve({ status, raw: "" });
        else reject(error);
      });
    });
    request.once("error", reject);
    request.end(payload);
  });
}

export class OpenCodeHttpSession implements HarnessSession {
  readonly id: string;
  readonly targetId = OPENCODE_TARGET_ID;
  readonly nativeSessionId: string;

  private readonly child: ChildProcess;
  private readonly baseUrl: string;
  private readonly username: string;
  private readonly password: string;
  private readonly authHeader: string;
  private readonly requestTimeoutMs: number;
  private readonly reconcileAuth?: () => Promise<void>;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly systemPrompt?: string;
  private readonly reasoningEffort?: string;
  private readonly model?: { providerID: string; modelID: string };
  private readonly activeRequests = new Set<AbortController>();
  private activeTurn?: { controller: AbortController; submitted?: boolean; abort?: Promise<void> };
  private tuiCandidate = false;
  private tuiStatus?: { expiresAt: number; pending: Promise<HarnessSessionStatus["state"]> };
  private providerWindows?: Promise<Map<string, number>>;
  private cachedProviderWindows?: Map<string, number>;
  private lastMetrics?: HarnessSessionMetrics;
  private lastMetricsEmitAt = 0;
  private metricsDirty = false;
  private metricsTimer?: NodeJS.Timeout;
  private metricsPendingMessageId?: string;
  private closed = false;
  private readonly sizeEnv: Record<string, string>;
  private commands?: HarnessNativeCommand[];

  constructor(params: {
    child: ChildProcess;
    baseUrl: string;
    username: string;
    password: string;
    nativeSessionId: string;
    sizeEnv: Record<string, string>;
    requestTimeoutMs: number;
    systemPrompt?: string;
    reasoningEffort?: string;
    model?: string;
    reconcileAuth?: () => Promise<void>;
  }) {
    this.id = `opencode-${randomUUID()}`;
    this.child = params.child;
    this.baseUrl = params.baseUrl;
    this.username = params.username;
    this.password = params.password;
    this.authHeader = `Basic ${Buffer.from(`${params.username}:${params.password}`, "utf8").toString("base64")}`;
    this.nativeSessionId = params.nativeSessionId;
    this.sizeEnv = params.sizeEnv;
    this.requestTimeoutMs = params.requestTimeoutMs;
    this.reconcileAuth = params.reconcileAuth;
    this.systemPrompt = params.systemPrompt;
    this.reasoningEffort = params.reasoningEffort;
    if (params.model) {
      const separator = params.model.indexOf('/');
      if (separator < 1 || separator === params.model.length - 1) throw invalidArgument('OpenCode model must include its provider and model ID.');
      this.model = { providerID: params.model.slice(0, separator), modelID: params.model.slice(separator + 1) };
    }

    this.child.once("exit", (code, signal) => {
      this.activeTurn = undefined;
      this.flushMetrics();
      this.abortAll();
      void stopOwned(this.child).catch(() => {});
      this.emit({
        type: "session-closed",
        reason: `OpenCode server exited (code=${String(code)}, signal=${String(signal)})`,
      });
    });
  }

  private clearMetricsThrottle(): void {
    this.metricsDirty = false;
    this.metricsPendingMessageId = undefined;
    if (this.metricsTimer) {
      clearTimeout(this.metricsTimer);
      this.metricsTimer = undefined;
    }
  }

  private flushMetrics(): void {
    if (!this.metricsDirty || !this.lastMetrics) {
      this.clearMetricsThrottle();
      return;
    }
    const messageId = this.metricsPendingMessageId;
    this.clearMetricsThrottle();
    this.lastMetricsEmitAt = Date.now();
    this.emit({ type: "metrics", messageId, metrics: this.lastMetrics });
  }

  private scheduleMetricsEmit(messageId?: string): void {
    if (!this.lastMetrics) return;
    this.metricsDirty = true;
    this.metricsPendingMessageId = messageId;
    const elapsed = Date.now() - this.lastMetricsEmitAt;
    if (elapsed >= METRICS_THROTTLE_MS) {
      this.flushMetrics();
    } else if (!this.metricsTimer) {
      this.metricsTimer = setTimeout(() => {
        this.metricsTimer = undefined;
        this.flushMetrics();
      }, METRICS_THROTTLE_MS - elapsed);
      this.metricsTimer.unref();
    }
  }

  private loadProviderWindows(): Promise<Map<string, number>> {
    if (!this.providerWindows) {
      const timeout = Math.min(this.requestTimeoutMs, 2_000);
      this.providerWindows = this.request("GET", "/provider", undefined, undefined, timeout)
        .catch(() => this.request("GET", "/config/providers", undefined, undefined, timeout))
        .then(
          (raw) => {
            const parsed = parseProviderContextWindows(raw);
            this.cachedProviderWindows = parsed;
            return parsed;
          },
          () => {
            const empty = new Map<string, number>();
            this.cachedProviderWindows = empty;
            return empty;
          },
        );
    }
    return this.providerWindows;
  }

  private lookupWindow(map: Map<string, number> | undefined, providerId?: string, modelId?: string): number | undefined {
    if (!map || !modelId) return undefined;
    return providerId ? map.get(`${providerId}/${modelId}`) : map.get(modelId);
  }

  tuiConnection(): HarnessTuiConnection | null {
    if (this.closed || this.child.exitCode !== null || this.child.signalCode !== null) return null;
    this.tuiCandidate = true;
    this.tuiStatus = undefined;
    return { mode: "attach", url: this.baseUrl, env: {
      OPENCODE_SERVER_USERNAME: this.username, OPENCODE_SERVER_PASSWORD: this.password,
    } };
  }

  async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<T> {
    if (this.closed || this.child.exitCode !== null) {
      throw unavailable("消息没发出，因为 OpenCode 服务已退出。请先重启该成员或会话，再重新发送。", {
        code: "PROCESS_EXITED",
        engineName: "OpenCode",
        deliveryUncertain: false,
      });
    }
    signal?.throwIfAborted();
    const url = new URL(path, `${this.baseUrl}/`);
    const controller = new AbortController();
    this.activeRequests.add(controller);

    const onExternalAbort = () => controller.abort();
    signal?.addEventListener("abort", onExternalAbort, { once: true });

    let timedOut = false;
    const timer = timeoutMs === 0 ? undefined : setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer?.unref();

    try {
      const headers: Record<string, string> = {
        authorization: this.authHeader,
        accept: "application/json",
      };
      let payload: string | undefined;
      if (body !== undefined) {
        headers["content-type"] = "application/json";
        payload = JSON.stringify(body);
      }
      let status: number, raw: string;
      if (timeoutMs === 0 && method === "POST") {
        ({ status, raw } = await postTurn(url, headers, payload, controller.signal));
      } else {
        const response = await fetch(url, {
          method,
          headers,
          body: payload,
          signal: controller.signal,
          redirect: "error",
        });
        status = response.status;
        raw = response.ok ? await response.text() : await response.text().catch(() => "");
      }
      if (status < 200 || status >= 300) {
        throw unavailable(`OpenCode HTTP ${status} on ${method} ${path}: ${raw.slice(0, 200)}`);
      }
      if (!raw.trim()) return undefined as T;
      return JSON.parse(raw) as T;
    } catch (error) {
      if (timedOut) {
        throw timeoutError(`OpenCode request timed out: ${method} ${path}`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
      this.activeRequests.delete(controller);
    }
  }

  async fileSize(): Promise<number | null> {
    if (this.closed || this.child.exitCode !== null || this.child.signalCode !== null) return null;
    const size = await openCodeSessionSize(this.sizeEnv, this.nativeSessionId, 1);
    return this.closed || this.child.exitCode !== null || this.child.signalCode !== null ? null : size;
  }

  async status(): Promise<HarnessSessionStatus> {
    const exited = () => this.closed || this.child.exitCode !== null || this.child.signalCode !== null;
    let state: HarnessSessionStatus["state"] = "idle";
    if (!exited() && !this.activeTurn && this.tuiCandidate) {
      if (this.tuiStatus && this.tuiStatus.expiresAt <= Date.now()) this.tuiStatus = undefined;
      const probe = this.tuiStatus ??= {
        expiresAt: Infinity,
        pending: this.request<Record<string, unknown>>("GET", "/session/status", undefined, undefined, Math.min(this.requestTimeoutMs, 2_000))
          .then(statuses => {
            const type = asString(asRecord(statuses?.[this.nativeSessionId])?.type);
            return type === "busy" || type === "retry" ? "running" : "idle";
          }, () => "unknown" as const),
      };
      state = await probe.pending;
      if (probe.expiresAt === Infinity) probe.expiresAt = Date.now() + 300;
      if (this.tuiStatus === probe && state === "idle") this.tuiCandidate = false;
      else if (this.tuiStatus !== probe && this.tuiCandidate) state = "unknown";
    }
    return {
      state: exited() ? "exited" : this.activeTurn ? "running" : state,
      nativeSessionId: this.nativeSessionId,
      ...(this.commands && { availableCommands: this.commands }),
      ...(this.lastMetrics ? { metrics: this.lastMetrics } : {}),
    };
  }

  async discoverCommands() {
    const list = await this.request<unknown>("GET", "/command", undefined, undefined, Math.min(this.requestTimeoutMs, 3_000))
      .catch(() => undefined);
    if (!Array.isArray(list)) return;
    const commands: HarnessNativeCommand[] = [];
    for (const raw of list) {
      const item = asRecord(raw);
      const name = asString(item?.name)?.replace(/^\//, "");
      if (!name || /[\s/]/.test(name) || name === "compact") continue;
      const description = asString(item?.description);
      const argHint = Array.isArray(item?.hints) ? item.hints.filter((hint): hint is string => typeof hint === "string").join(" ") : "";
      const source = item?.source === "skill" ? "skill" : item?.source === "command" ? "project" : undefined;
      commands.push({ name, dispatch: "rpc", ...(description && { description }), ...(argHint && { argHint }), ...(source && { source }) });
    }
    this.commands = commands;
  }

  private buildPromptBody(text: string): Record<string, unknown> {
    return {
      ...(this.model ? { model: this.model } : {}),
      ...(this.systemPrompt ? { system: this.systemPrompt } : {}),
      ...(this.reasoningEffort ? { variant: this.reasoningEffort } : {}),
      parts: [{ type: "text", text }],
    };
  }

  private async subscribeTurn(stream: OpenCodeTurnStream, signal: AbortSignal) {
    const controller = new AbortController();
    this.activeRequests.add(controller);
    const stop = () => {
      controller.abort();
      this.activeRequests.delete(controller);
    };
    const timeout = setTimeout(stop, Math.min(this.requestTimeoutMs, 3_000));
    try {
      const response = await fetch(this.baseUrl + "/event", {
        headers: { authorization: this.authHeader, accept: "text/event-stream" },
        signal: AbortSignal.any([signal, controller.signal]),
        redirect: "error",
      });
      if (!response.ok || !response.body) { stop(); return; }
      const reader = response.body.getReader();
      const done = (async () => {
        const decoder = new TextDecoder();
        let buffer = "";
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
              if (!line.startsWith("data:")) continue;
              try { stream.handle(JSON.parse(line.slice(5))); } catch {}
            }
          }
        } finally { reader.releaseLock(); }
      })().catch(() => {});
      return async () => {
        void reader.cancel().catch(() => {});
        stop();
        await done;
      };
    } catch {
      stop();
    } finally { clearTimeout(timeout); }
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    const trimmed = text.trim();
    if (!trimmed) throw invalidArgument("Message text must not be empty.");
    return this.executeTurn("message", this.buildPromptBody(trimmed), options);
  }

  async invokeCommand(name: string, args = "", options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    if (name === "compact") {
      if (args.trim()) throw invalidArgument("OpenCode /compact does not accept arguments.");
      return this.executeTurn("summarize", this.model, options);
    }
    if (!this.commands?.some(command => command.name === name)) throw notSupported("Unknown OpenCode native command.");
    const model = this.model && this.model.providerID + "/" + this.model.modelID;
    return this.executeTurn("command", { command: name, arguments: args, ...(model && { model }) }, options);
  }

  private async executeTurn(method: "message" | "command" | "summarize", body: unknown, options: HarnessSendOptions): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    if (this.activeTurn) throw conflict("OpenCode session already has an active turn.");
    const messageId = options.messageId ?? `msg_${randomBytes(13).toString("hex")}`;
    const turn: NonNullable<OpenCodeHttpSession["activeTurn"]> = { controller: new AbortController() };
    this.activeTurn = turn;
    const signal = options.signal ? AbortSignal.any([options.signal, turn.controller.signal]) : turn.controller.signal;
    const onAbort = () => { void this.interrupt().catch(() => {}); };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const prevMetrics = this.lastMetrics;
    let turnHasSpeed = false;
    const stream = new OpenCodeTurnStream(this.nativeSessionId, messageId, (event) => this.emit(event), (usage, streamDurationMs) => {
      if (!this.providerWindows) void this.loadProviderWindows();
      const win = this.lookupWindow(this.cachedProviderWindows, usage.providerId, usage.model);
      const patch = buildOpenCodePatch(usage, streamDurationMs, win);
      if (!patch) return;
      if (patch.tokensPerSec !== undefined) turnHasSpeed = true;
      this.lastMetrics = mergeSessionMetrics(this.lastMetrics, patch, win !== undefined ? "native" : "static");
      this.scheduleMetricsEmit(messageId);
    });
    let unsubscribe: Awaited<ReturnType<OpenCodeHttpSession["subscribeTurn"]>>;
    try {
      const path = `/session/${encodeURIComponent(this.nativeSessionId)}`;
      if (method === "summarize" && !body) {
        const history = await this.request<unknown>("GET", path + "/message?limit=20", undefined, signal);
        const latest = Array.isArray(history) && [...history].reverse().map(row => asRecord(asRecord(row)?.info)).find(row => row?.role === "assistant");
        const providerID = latest && asString(latest.providerID), modelID = latest && asString(latest.modelID);
        if (!providerID || !modelID) throw failedPrecondition("OpenCode needs a selected model or an earlier assistant turn for /compact.");
        body = { providerID, modelID };
      }
      unsubscribe = await this.subscribeTurn(stream, turn.controller.signal);
      if (signal.aborted) {
        const error = "Turn interrupted.";
        this.emit({ type: "turn-failed", messageId, error });
        return { messageId, nativeSessionId: this.nativeSessionId, accepted: false, complete: false, error };
      }
      turn.submitted = true;
      const raw = await this.request("POST", path + "/" + method, body, signal, 0);
      if (method === "summarize" && raw === true && !signal.aborted) {
        const result = { messageId, nativeSessionId: this.nativeSessionId, accepted: true, complete: true,
          ...(this.lastMetrics && { metrics: stripSpeed(this.lastMetrics) }) };
        this.emit({ type: "notice", messageId, level: "info", text: "原生会话已压缩。" });
        this.emit({ type: "turn-completed", result });
        return result;
      }
      const response = asRecord(raw);
      const parts = mapOpenCodeParts(response?.parts);
      const replyText = parts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n");
      const info = asRecord(response?.info);
      if (info?.role === "assistant") stream.finish(response?.parts);
      await unsubscribe?.();
      unsubscribe = undefined;
      const interrupted = turn.abort ? await turn.abort.then(() => true, () => false) : false;
      const failure = interrupted ? "Turn interrupted." : info?.error || info?.role !== "assistant"
        ? asString(asRecord(asRecord(info?.error)?.data)?.message) ?? "OpenCode did not return a completed assistant response." : undefined;
      const servedModel = asString(info?.modelID) ?? undefined;
      if (failure) {
        this.lastMetrics = rollbackSpeed(this.lastMetrics, prevMetrics);
        this.flushMetrics();
      } else {
        const finalUsage = extractOpenCodeUsage(info);
        let finalPatch: HarnessSessionMetrics | undefined;
        if (finalUsage) {
          const map = await this.loadProviderWindows();
          const win = this.lookupWindow(map, finalUsage.providerId, finalUsage.model);
          finalPatch = buildOpenCodePatch(finalUsage, stream.streamDurationMs(finalUsage.messageId), win);
          if (finalPatch?.tokensPerSec !== undefined) turnHasSpeed = true;
          this.lastMetrics = mergeSessionMetrics(this.lastMetrics, finalPatch, win !== undefined ? "native" : "static");
        }
        if (!turnHasSpeed) this.lastMetrics = stripSpeed(this.lastMetrics);
        this.clearMetricsThrottle();
      }
      const result: HarnessTurnResult = {
        messageId,
        nativeSessionId: this.nativeSessionId,
        accepted: true,
        complete: !failure,
        ...(failure ? {error:failure} : {}),
        ...(replyText && info?.role === "assistant" ? { text: replyText } : {}),
        ...(servedModel ? { servedModel } : {}),
        ...(!failure && info?.role === "assistant" && servedModel ? { observedModel: servedModel } : {}),
        ...(!failure && this.lastMetrics ? { metrics: this.lastMetrics } : {}),
      };
      this.emit(failure ? {type:"turn-failed",messageId,error:failure} : { type: "turn-completed", result });
      return result;
    } catch (error) {
      this.lastMetrics = rollbackSpeed(this.lastMetrics, prevMetrics);
      this.flushMetrics();
      const wrapped = isVortexError(error)
        ? new VortexError(error.code, error.message, {
          ...error.details,
          ...(turn.submitted
            ? error.details?.deliveryUncertain === false
              ? {}
              : { code: error.details?.code ?? "DELIVERY_UNVERIFIED", engineName: "OpenCode", deliveryUncertain: true }
            : { deliveryUncertain: false }),
        })
        : unavailable(
          turn.submitted
            ? "OpenCode 没有返回确认，暂时无法判断消息是否送达。请先查看 OpenCode 会话记录，确认没收到再重发。"
            : "消息没发出，OpenCode 服务未能接收请求。请先检查或重启该成员，再重新发送。",
          turn.submitted
            ? { code: "DELIVERY_UNVERIFIED", engineName: "OpenCode", deliveryUncertain: true }
            : { deliveryUncertain: false },
        );
      this.emit({ type: "turn-failed", messageId, error: wrapped.message });
      throw wrapped;
    } finally {
      try {
        await unsubscribe?.();
        await turn.abort?.catch(() => {});
        await this.reconcileAuth?.().catch(() => undefined);
      } finally {
        options.signal?.removeEventListener("abort", onAbort);
        if (this.activeTurn === turn) this.activeTurn = undefined;
      }
    }
  }

  async steer(text: string, options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    options.signal?.throwIfAborted();
    const trimmed = text.trim();
    if (!trimmed) throw invalidArgument("Message text must not be empty.");
    const ended = { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.TURN_ENDED } as const;
    const turn = this.activeTurn;
    if (!turn || this.closed || this.child.exitCode !== null) return ended;

    let statuses: Record<string, unknown> | null;
    try {
      statuses = asRecord(await this.request("GET", "/session/status", undefined, options.signal));
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (this.activeTurn !== turn || this.closed || this.child.exitCode !== null) return ended;
      return { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.STATE_UNKNOWN };
    }
    const state = asString(asRecord(statuses?.[this.nativeSessionId])?.type);
    if (this.activeTurn !== turn || this.closed || (state !== "busy" && state !== "retry")) return ended;

    await this.request(
      "POST",
      `/session/${encodeURIComponent(this.nativeSessionId)}/prompt_async`,
      this.buildPromptBody(trimmed),
      options.signal,
    );
    return { accepted: true, mode: "native" };
  }

  async interrupt(): Promise<void> {
    const turn = this.activeTurn;
    if (!turn || this.closed || this.child.exitCode !== null) return;
    if (!turn.submitted) turn.controller.abort();
    turn.abort ??= this.request<boolean>("POST", `/session/${encodeURIComponent(this.nativeSessionId)}/abort`, {}).then(ack => {
      if (ack !== true) throw failedPrecondition("OpenCode did not acknowledge the interruption.");
      turn.controller.abort();
    }).catch(error => { turn.abort = undefined; throw error; });
    return turn.abort;
  }

  async history(options: HarnessHistoryOptions = {}): Promise<HarnessHistoryResult> {
    const raw = await this.request("GET", `/session/${encodeURIComponent(this.nativeSessionId)}/message`);
    return pageHistory(mapOpenCodeMessages(raw), options);
  }

  onEvent(listener: (event: HarnessTurnEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.flushMetrics();
    this.abortAll();
    await stopOwned(this.child);
    await this.reconcileAuth?.().catch(() => undefined);
  }

  private abortAll(): void {
    for (const controller of this.activeRequests) controller.abort();
    this.activeRequests.clear();
  }

  private emit(event: HarnessTurnEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }
}
