import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  conflict, failedPrecondition, HARNESS_STEER_REASONS, invalidArgument, unavailable,
  type HarnessHistoryOptions, type HarnessLaunchPlan, type HarnessSendOptions, type HarnessSession,
  type HarnessSessionMetrics, type HarnessSessionStatus, type HarnessSteerResult, type HarnessTurnEvent, type HarnessTurnResult,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, spawnOwned, stopOwned } from "@vortex-of-ai/ai-tide-core";
import { buildSessionMetrics, pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import { daimonContextWindow, daimonHasLogin, daimonRunConfig, readDaimonConfig } from "./daimon-config.js";
import { daimonConversations, openDaimonFile, type DaimonConversation } from "./daimon-store.js";
import { readDaimonWire, type DaimonTurn, type DaimonWire } from "./daimon-wire.js";
import { KIMI_TARGET_ID } from "./shared.js";

type ActiveTurn = { child?: ChildProcess; cancelled: boolean };

export async function readDaimonHistory(conversation: DaimonConversation, options: HarnessHistoryOptions) {
  const wire = await readDaimonWire(conversation);
  return pageHistory(wire?.turns.flatMap(turn => turn.messages) ?? [], options);
}

function findSubmittedTurn(wire: DaimonWire, prompt: string, previous?: DaimonWire): DaimonTurn | undefined {
  const added = wire.turns.filter(turn => turn.line > (previous?.cursor.lines ?? 0));
  const [turn] = added;
  if (added.length !== 1 || turn.prompt !== prompt || !turn.complete || !turn.text
      || previous?.turns.some(old => old.promptId === turn.promptId)) return;
  return turn;
}

export class KimiDaimonSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId = KIMI_TARGET_ID;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private readonly nativeListeners = new Set<(key: string) => void>();
  private active?: ActiveTurn;
  private closed = false;
  private metrics?: HarnessSessionMetrics;

  constructor(
    private readonly plan: HarnessLaunchPlan,
    private conversation: DaimonConversation | undefined,
    private readonly model?: string,
    private readonly thinking?: string,
    private readonly managedTempRoot?: string,
    private readonly cleanup?: () => Promise<void>,
  ) {}

  get nativeSessionId(): string | null {
    return this.conversation?.key ?? null;
  }

  async fileSize(): Promise<number | null> {
    if (this.closed || !this.conversation) return null;
    const file = await openDaimonFile(this.conversation.root, this.conversation.wire).catch(() => undefined);
    if (!file) return null;
    try { const info = await file.stat(); return this.closed ? null : info.size; }
    finally { await file.close(); }
  }

  async status(): Promise<HarnessSessionStatus> {
    return { state: this.closed ? "exited" : this.active ? "running" : "idle", nativeSessionId: this.nativeSessionId,
      ...(this.metrics && { metrics: this.metrics }) };
  }

  private async run(active: ActiveTurn, args: string[], configPath: string) {
    if (active.cancelled || this.closed) throw unavailable("Kimi Daimon turn was cancelled before sending.", { deliveryUncertain: false });
    const child = await spawnOwned(this.plan.command, args, {
      cwd: this.plan.cwd,
      env: { ...this.plan.env, DAIMON_CONFIG_PATH: configPath },
      stdio: ["ignore", "pipe", "pipe"],
    });
    active.child = child;
    // The standalone runtime writes logs to stdout alongside its answer. Project text from the wire log.
    child.stdout?.resume();
    child.stderr?.resume();
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    if (active.cancelled || this.closed) void stopOwned(child).catch(() => {});
    const code = await exited;
    if (active.cancelled || this.closed) throw unavailable("Kimi Daimon turn was interrupted.");
    if (code !== 0) {
      throw unavailable(`kimi-daimon run exited with code ${code ?? "unknown"}.`, {
        code: "PROCESS_EXITED",
        engineName: "Kimi",
        exitCode: code,
      });
    }
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    const prompt = text.trim();
    if (!prompt) throw invalidArgument("Message text must not be empty.");
    if (this.closed) throw unavailable("Kimi session is closed.", { code: "PROCESS_EXITED", engineName: "Kimi", deliveryUncertain: false });
    if (this.active) throw conflict("Kimi session already has an active turn.");
    const messageId = options.messageId ?? randomUUID();
    const active: ActiveTurn = { cancelled: false };
    this.active = active;
    const onAbort = () => { void this.interrupt(); };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    let promptDir: string | undefined;
    let configPath: string | undefined;
    this.emit({ type: "turn-started", messageId });
    try {
      const { env, cwd } = this.plan;
      const config = await readDaimonConfig(env.DAIMON_CONFIG_PATH);
      const modelSection = config && typeof config.model === "object" && config.model !== null
        ? config.model as { current?: unknown }
        : null;
      const hasModel = Boolean(this.model || (typeof modelSection?.current === "string" && modelSection.current.trim()));
      if (!config || !daimonHasLogin(config, env, this.model)) {
        throw failedPrecondition(
          "Configure the selected Kimi Desktop model before sending.",
          { code: hasModel ? "LOGIN_REQUIRED" : "MODEL_REQUIRED", engineName: "Kimi", deliveryUncertain: false },
        );
      }
      const previous = this.conversation && await readDaimonWire(this.conversation);
      if (this.conversation && !previous) throw unavailable("Could not confirm the existing Kimi Daimon turn history.");
      const prior = new Set(this.conversation ? [] : (await daimonConversations(env.KIMI_SHARE_DIR, cwd)).map(item => item.key));
      const managed = this.managedTempRoot;
      if (managed && (!env.TMPDIR || !(await lstat(managed)).isDirectory() || await realpath(managed) !== managed ||
          await realpath(env.TMPDIR) !== managed))
        throw failedPrecondition("Kimi prompt files require the workspace temporary directory.");
      configPath = await daimonRunConfig(config, env, cwd);
      promptDir = await mkdtemp(join(managed ?? await ensureDir(env.TMPDIR ?? tmpdir()), "shiko-kimi-prompt-"));
      const promptFile = join(promptDir, "prompt.txt");
      await writeFile(promptFile, prompt, { mode: 0o600, flag: "wx" });
      await this.run(active, [
        ...this.plan.args, "--config", configPath, "--prompt-file", promptFile,
        ...(this.conversation ? ["--session", this.conversation.key] : []),
        ...(this.model ? ["--model", this.model] : []),
        ...(this.thinking && this.thinking !== "default" ? ["--thinking", this.thinking] : []),
      ], configPath);
      const candidates = this.conversation ? [this.conversation]
        : (await daimonConversations(env.KIMI_SHARE_DIR, cwd)).filter(item => !prior.has(item.key));
      const matches = [];
      for (const conversation of candidates) {
        const wire = await readDaimonWire(conversation, previous?.cursor);
        const turn = wire && findSubmittedTurn(wire, prompt, previous);
        if (turn) matches.push({ conversation, turn });
      }
      if (matches.length !== 1) {
        throw unavailable("Could not confirm a single completed reply for this Kimi Daimon prompt.", {
          code: "REPLY_UNVERIFIED",
          engineName: "Kimi",
          deliveryUncertain: true,
        });
      }
      if (active.cancelled || this.closed) throw unavailable("Kimi Daimon turn was interrupted.");
      const [{ conversation, turn }] = matches;
      if (!this.conversation) {
        this.conversation = conversation;
        for (const listener of this.nativeListeners) {
          try { listener(conversation.key); } catch {}
        }
      }
      this.metrics = buildSessionMetrics({ model: turn.observedModel, contextUsedTokens: turn.contextUsedTokens,
        contextWindowTokens: daimonContextWindow(config, turn.observedModel, this.model) });
      const result: HarnessTurnResult = { messageId, nativeSessionId: conversation.key, nativeTurnId: turn.promptId,
        accepted: true, complete: true, text: turn.text, messages: turn.messages,
        ...(turn.observedModel && { observedModel: turn.observedModel, servedModel: turn.observedModel }),
        ...(turn.turnUsage && { turnUsage: turn.turnUsage }),
        ...(turn.toolCalls && { toolObservable: true, toolCalls: turn.toolCalls }),
        ...(this.metrics && { metrics: this.metrics }),
      };
      for (const message of turn.messages) {
        for (const part of message.parts) {
          if (part.type === "tool") this.emit({ ...part, type: "tool-update", messageId, status: part.status ?? "running" });
        }
      }
      if (result.text) this.emit({ type: "text-delta", messageId, delta: result.text });
      if (this.metrics) this.emit({ type: "metrics", messageId, metrics: this.metrics });
      this.emit({ type: "turn-completed", result });
      return result;
    } catch (error) {
      this.emit({ type: "turn-failed", messageId, error: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      if (configPath) await rm(configPath, { force: true }).catch(() => {});
      if (promptDir) await rm(promptDir, { recursive: true, force: true }).catch(() => {});
      this.active = undefined;
    }
  }

  async steer(text: string, options: HarnessSendOptions = {}): Promise<HarnessSteerResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    return { accepted: false, outcome: "not-sent",
      reason: this.active ? HARNESS_STEER_REASONS.STATE_UNKNOWN : HARNESS_STEER_REASONS.TURN_ENDED };
  }

  async interrupt() {
    if (!this.active) return;
    this.active.cancelled = true;
    if (this.active.child) await stopOwned(this.active.child).catch(() => {});
  }

  async history(options: HarnessHistoryOptions = {}) {
    return this.conversation ? readDaimonHistory(this.conversation, options) : pageHistory([], options);
  }

  onEvent(listener: (event: HarnessTurnEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  onNativeSession(listener: (key: string) => void) {
    this.nativeListeners.add(listener);
    return () => { this.nativeListeners.delete(listener); };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.interrupt();
    await this.cleanup?.().catch(() => undefined);
    this.emit({ type: "session-closed" });
    this.listeners.clear();
    this.nativeListeners.clear();
  }

  private emit(event: HarnessTurnEvent) {
    for (const listener of this.listeners) {
      try { listener(event); } catch {}
    }
  }
}
