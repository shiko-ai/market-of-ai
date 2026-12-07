import { isAbsolute } from "node:path";
import { runProcess } from "@vortex-of-ai/ai-tide-core";

export type TraeWizardStep = "preflight" | "window" | "login" | "models" | "destination" | "fill" | "readback";
type FallbackReason = "unavailable" | "login-required" | "unsafe-destination" | "ambiguous-window" | "cancelled" | "unknown-save";
export type TraeWizardResult =
  | { state: "manual"; experimental: true; copyFallback: true; reason: FallbackReason; step: TraeWizardStep }
  | { state: "saved" | "connected" | "probed"; experimental: true; step: TraeWizardStep };
export interface TraeWizardWindow {
  id: string;
  title: string;
  subrole: string;
  hasSheet: boolean;
  focused: boolean;
}

export function selectDesktopWizardWindow(windows: TraeWizardWindow[]) {
  const eligible = windows.filter(window => window.subrole === "AXStandardWindow" && !window.hasSheet);
  const agent = eligible.filter(window => /^(?:Agent|智能体)(?:$|[ :—-])/i.test(window.title));
  const choices = agent.length ? agent : eligible;
  const focused = choices.filter(window => window.focused);
  return focused.length === 1 ? focused[0] : choices.length === 1 ? choices[0] : undefined;
}

export async function enableManualAccessibility(helper: string, target: { pid: number; bundleId: string }, signal?: AbortSignal) {
  const { pid, bundleId } = target;
  if (process.platform !== "darwin" || !isAbsolute(helper) || !Number.isSafeInteger(pid) || pid < 1 || !bundleId) return false;
  const result = await runProcess(helper, ["enable", String(pid), bundleId], { timeoutMs: 5000, signal });
  return result.code === 0 && result.stdout.trim() === "ready";
}

async function writeWizardCredential(helper: string, target: { pid: number; bundleId: string }, key: Buffer,
  metadata: Pick<TraeWizardInput, "baseUrl" | "model">, method: "set" | "paste", signal?: AbortSignal) {
  const { pid, bundleId } = target;
  if (process.platform !== "darwin" || !isAbsolute(helper) || !Number.isSafeInteger(pid) || pid < 1 || !bundleId) return false;
  if (signal?.aborted || !key.length || key.length > 4096 || key.some(byte => byte < 0x21 || byte > 0x7e)) return false;
  // Allow the native helper to finish restoring the clipboard even after user cancellation.
  const result = await runProcess(helper, [method, String(pid), bundleId], {
    stdin: JSON.stringify({ baseUrl: metadata.baseUrl, model: metadata.model, key: key.toString("ascii") }), timeoutMs: 3000,
  });
  return result.code === 0 && result.stdout.trim() === "ready" && !signal?.aborted;
}

export function setWizardCredential(helper: string, target: { pid: number; bundleId: string }, key: Buffer,
  metadata: Pick<TraeWizardInput, "baseUrl" | "model">, signal?: AbortSignal) {
  return writeWizardCredential(helper, target, key, metadata, "set", signal);
}

export function pasteWizardCredential(helper: string, target: { pid: number; bundleId: string }, key: Buffer,
  metadata: Pick<TraeWizardInput, "baseUrl" | "model">, signal?: AbortSignal) {
  return writeWizardCredential(helper, target, key, metadata, "paste", signal);
}

export interface TraeWizardInput {
  model: string;
  baseUrl: string;
  keyId: string;
  testConnection?: boolean;
  phase?: "probe" | "commit";
  signal?: AbortSignal;
}
export interface TraeWizardDriver {
  preflight(input: TraeWizardInput, signal: AbortSignal): Promise<(() => Promise<void>) | undefined>;
  enable(bundleIds: readonly string[], signal: AbortSignal): Promise<boolean>;
  windows(signal: AbortSignal): Promise<TraeWizardWindow[]>;
  focus(window: TraeWizardWindow, signal: AbortSignal): Promise<boolean>;
  focused(window: TraeWizardWindow, signal: AbortSignal): Promise<boolean>;
  signedIn(window: TraeWizardWindow, signal: AbortSignal): Promise<boolean>;
  openModels(window: TraeWizardWindow, options: { shortcut: "Cmd+,"; labels: readonly ["Models", "模型"] }, signal: AbortSignal): Promise<boolean>;
  inspect(window: TraeWizardWindow, input: TraeWizardInput, signal: AbortSignal): Promise<"direct" | "rejected" | "unknown" | "exists">;
  getKey(keyId: string, signal: AbortSignal): Promise<Buffer>;
  fill(window: TraeWizardWindow, input: TraeWizardInput, key: Buffer, signal: AbortSignal): Promise<boolean>;
  submitOnce(window: TraeWizardWindow, signal: AbortSignal): Promise<void>;
  readback(window: TraeWizardWindow, input: TraeWizardInput, signal: AbortSignal): Promise<"saved" | "absent" | "unknown">;
  probe?(keyId: string, input: TraeWizardInput, signal: AbortSignal): Promise<boolean>;
  clearDraft(window: TraeWizardWindow): Promise<void>;
}

const uncertain = new Set<string>();

export async function runTraeWizard(bundleIds: readonly string[], input: TraeWizardInput, driver: TraeWizardDriver,
  onStep: (step: TraeWizardStep) => void = () => undefined): Promise<TraeWizardResult> {
  let step: TraeWizardStep = "preflight";
  const fail = (reason: FallbackReason): TraeWizardResult =>
    ({ state: "manual" as const, experimental: true as const, copyFallback: true as const, reason, step });
  const budget = (next: TraeWizardStep, ms: number) => {
    step = next;
    onStep(next);
    const timeout = AbortSignal.timeout(ms);
    const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
    signal.throwIfAborted();
    return signal;
  };
  const url = URL.parse(input.baseUrl);
  if (!url || url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.pathname !== "/v1"
      || url.username || url.password || url.search || url.hash || !input.model || input.model.trim() !== input.model
      || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(input.model)) return fail("unsafe-destination");
  let release: (() => Promise<void>) | undefined, window: TraeWizardWindow | undefined, filled = false;
  const item = JSON.stringify([bundleIds, input.model, input.baseUrl]);
  const saved = async (): Promise<TraeWizardResult> => {
    let connected = false;
    if (input.testConnection && driver.probe && !input.signal?.aborted) {
      try { connected = await driver.probe(input.keyId, input, budget("readback", 15_000)); } catch { /* Saved configuration stays valid. */ }
    }
    return { state: connected ? "connected" as const : "saved" as const, experimental: true as const, step };
  };
  try {
    release = await driver.preflight(input, budget("preflight", 5000));
    if (!release) return fail("unavailable");
    const windowCheck = budget("window", 5000);
    if (!await driver.enable(bundleIds, windowCheck)) return fail("unavailable");
    window = selectDesktopWizardWindow(await driver.windows(windowCheck));
    if (!window || !await driver.focus(window, windowCheck) || !await driver.focused(window, windowCheck))
      return fail("ambiguous-window");
    if (!await driver.signedIn(window, budget("login", 5000))) return fail("login-required");
    if (!await driver.openModels(window, { shortcut: "Cmd+,", labels: ["Models", "模型"] }, budget("models", 5000)))
      return fail("unavailable");
    if (uncertain.has(item)) {
      const previous = await driver.readback(window, input, budget("readback", 5000));
      if (previous === "unknown") return fail("unknown-save");
      uncertain.delete(item);
      if (previous === "saved") return input.phase === "probe" ? fail("unknown-save") : await saved();
    }
    const safety = budget("destination", 5000);
    const destination = await driver.inspect(window, input, safety);
    if (destination === "exists") return fail("unknown-save");
    if (destination !== "direct") return fail("unsafe-destination");
    if (input.phase === "probe") return { state: "probed", experimental: true, step };
    const fill = budget("fill", 5000);
    if (!await driver.focused(window, fill)) return fail("ambiguous-window");
    fill.throwIfAborted();
    const key = await driver.getKey(input.keyId, fill);
    try {
      fill.throwIfAborted();
      if (!key.length || key.some(byte => byte < 0x21 || byte > 0x7e)) return fail("unavailable");
      filled = true;
      if (!await driver.fill(window, input, key, fill)) return fail("unavailable");
    } finally {
      key.fill(0);
    }
    if (!await driver.focused(window, fill)) return fail("ambiguous-window");
    const readback = budget("readback", 60_000);
    uncertain.add(item);
    try { await driver.submitOnce(window, readback); } catch { /* Resolve from the reopened settings. */ }
    if (await driver.readback(window, input, readback) !== "saved") return fail("unknown-save");
    uncertain.delete(item);
    filled = false;
    return await saved();
  } catch {
    return fail(input.signal?.aborted ? "cancelled" : uncertain.has(item) ? "unknown-save" : "unavailable");
  } finally {
    if (filled && window) await driver.clearDraft(window).catch(() => undefined);
    await release?.().catch(() => undefined);
  }
}
