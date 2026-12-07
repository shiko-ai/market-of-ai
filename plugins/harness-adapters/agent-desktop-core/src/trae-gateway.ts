import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessConfigureGatewayOptions, HarnessConfigureGatewayResult } from "@vortex-of-ai/ai-law-contracts";
import { isExecutableFile, runProcess } from "@vortex-of-ai/ai-tide-core";
import { acquireDesktopDispatch, findDesktopProcess } from "./macos.js";
import { enableManualAccessibility, pasteWizardCredential, runTraeWizard, setWizardCredential,
  type TraeWizardDriver, type TraeWizardStep, type TraeWizardWindow } from "./trae-wizard.js";

type GatewayOptions = HarnessConfigureGatewayOptions & { phase?: "probe" | "commit"; probeToken?: string };
export type TraeGatewayRuntime = { helper: string; findProcess: typeof findDesktopProcess };
type Target = { pid: number; bundleId: string };
const nativeRuntime: TraeGatewayRuntime = {
  helper: fileURLToPath(new URL("./shiko-ax-helper", import.meta.url)), findProcess: findDesktopProcess,
};
const permits = new Map<string, { binding: string; expires: number; target?: Target }>();

function nativeDriver(options: GatewayOptions, runtime: TraeGatewayRuntime, previous?: Target) {
  const { helper } = runtime;
  let target: Target | undefined;
  const invoke = async (method: string, signal: AbortSignal, input?: object) => {
    if (!target) return;
    const timeoutMs = method === "inspect" || method === "readback" ? 8_000 : 3_500;
    return runProcess(helper, [method, String(target.pid), target.bundleId],
      { signal, stdin: input && JSON.stringify(input), timeoutMs, maxOutputBytes: 64 * 1024 });
  };
  const windows = async (signal: AbortSignal): Promise<TraeWizardWindow[]> => {
    const result = await invoke("snapshot", signal);
    if (result?.code !== 0 || result.stdoutTruncated) return [];
    const rows: unknown = JSON.parse(result.stdout);
    return Array.isArray(rows) ? rows : [];
  };
  const metadata = { baseUrl: options.baseUrl, model: options.modelId };
  const driver: TraeWizardDriver = {
    async preflight(_input, signal) {
      signal.throwIfAborted();
      if (process.platform !== "darwin" || !await isExecutableFile(helper)) return;
      return acquireDesktopDispatch(signal);
    },
    async enable(ids, signal) {
      for (const bundleId of ids) {
        const pid = await runtime.findProcess([bundleId], []);
        signal.throwIfAborted();
        if (pid > 0) {
          if (previous && (pid !== previous.pid || bundleId !== previous.bundleId)) return false;
          target = { pid, bundleId };
          return enableManualAccessibility(helper, target, signal);
        }
      }
      return false;
    },
    windows,
    async focus(window, signal) { return (await invoke("focus", signal, { title: window.title }))?.code === 0; },
    async focused(window, signal) { return (await windows(signal)).some(item => item.id === window.id && item.focused && !item.hasSheet); },
    async signedIn(_window, signal) { return (await invoke("login", signal))?.code === 0; },
    async openModels(_window, _options, signal) {
      if ((await invoke("select-models", signal))?.code === 0) return true;
      if ((await invoke("models", signal))?.code !== 0) return false;
      for (let attempt = 0; attempt < 5; attempt++) {
        if ((await invoke("select-models", signal))?.code === 0) return true;
        await delay(150, undefined, { signal });
      }
      return false;
    },
    async inspect(_window, _input, signal) {
      const result = await invoke("inspect", signal, { ...metadata, probeToken: options.phase === "probe" ? options.probeToken : undefined });
      const disposition = result?.code === 0 ? result.stdout.trim() : "unknown";
      return disposition === "direct" || disposition === "rejected" || disposition === "exists" ? disposition : "unknown";
    },
    async getKey() { return Buffer.alloc(0); },
    async fill(_window, _input, key, signal) {
      if (!target || options.phase !== "commit") return false;
      return await setWizardCredential(helper, target, key, metadata, signal) ||
        await pasteWizardCredential(helper, target, key, metadata, signal);
    },
    async submitOnce(_window, signal) {
      if (options.phase !== "commit" || (await invoke("submit", signal, metadata))?.code !== 0)
        throw new Error("Model was not submitted.");
    },
    async readback(_window, _input, signal) {
      const result = await invoke("readback", signal, { model: options.modelId });
      const status = result?.code === 0 ? result.stdout.trim() : "unknown";
      return status === "saved" || status === "absent" ? status : "unknown";
    },
    async clearDraft() { await invoke("clear-draft", AbortSignal.timeout(2000), metadata); },
  };
  return { driver, target: () => target };
}

export async function configureTraeGateway(
  bundleIds: readonly string[], options: GatewayOptions, driver?: TraeWizardDriver, runtimeOverrides?: Partial<TraeGatewayRuntime>,
): Promise<HarnessConfigureGatewayResult> {
  const runtime = { ...nativeRuntime, ...runtimeOverrides };
  const unavailable: HarnessConfigureGatewayResult = { ok: false, saved: false, stage: "preflight", stages: [], errorCode: "DRIVER_UNAVAILABLE" };
  if (!driver && (process.platform !== "darwin" || !await isExecutableFile(runtime.helper))) return unavailable;
  if (options.protocol && options.protocol !== "openai-chat") return { ...unavailable, errorCode: "UNSUPPORTED" };
  const now = Date.now();
  for (const [token, permit] of permits) if (permit.expires <= now) permits.delete(token);
  const token = options.probeToken;
  const binding = JSON.stringify([bundleIds, options.baseUrl, options.modelId, options.protocol ?? "openai-chat"]);
  const previous = token ? permits.get(token) : undefined;
  if (!driver || options.phase) {
    if (!token || !/^shiko-loopback-probe-[a-f0-9]{24}$/.test(token)
      || (options.phase === "probe" ? options.apiKey !== undefined :
        options.phase !== "commit" || !options.apiKey || previous?.binding !== binding)) {
      return { ...unavailable, errorCode: "LOOPBACK_ABORT" };
    }
    if (options.phase === "commit") permits.delete(token);
  }
  const steps: TraeWizardStep[] = [];
  const native = driver ? undefined : nativeDriver(options, runtime, previous?.target);
  const selected = driver ?? native!.driver;
  const result = await runTraeWizard(bundleIds, {
    baseUrl: options.baseUrl, model: options.modelId, keyId: token ?? options.modelId, phase: options.phase,
    signal: AbortSignal.timeout(Math.max(1000, Math.min(30_000, Number.isFinite(options.timeoutMs) ? options.timeoutMs! : 30_000))),
  }, {
    ...selected,
    async getKey(keyId, signal) {
      signal.throwIfAborted();
      return options.apiKey ? Buffer.from(options.apiKey, "ascii") : selected.getKey(keyId, signal);
    },
  }, step => { if (!steps.includes(step)) steps.push(step); });
  const saved = result.state === "saved" || result.state === "connected";
  const probed = result.state === "probed";
  if (probed && token) permits.set(token, { binding, expires: Date.now() + 45_000, target: native?.target() });
  const reason = result.state === "manual" ? result.reason : undefined;
  const requiresLogin = reason === "login-required";
  const errorCode = requiresLogin ? "LOGIN_REQUIRED" as const : reason === "unsafe-destination" ? "LOOPBACK_ABORT" as const
    : result.step === "preflight" || result.step === "window" ? "DRIVER_UNAVAILABLE" as const : "FAILED" as const;
  return {
    ok: saved || probed, saved, stage: result.step,
    stages: steps.map(stage => ({ stage, status: saved || probed || stage !== result.step ? "done" : requiresLogin ? "waiting-login"
      : reason === "unsafe-destination" || reason === "cancelled" ? "aborted" : "failed" })),
    ...(requiresLogin && { requiresLogin }), ...(!saved && !probed && { errorCode }),
  };
}
