import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessConfigureGatewayOptions, HarnessConfigureGatewayResult } from "@vortex-of-ai/ai-law-contracts";
import { isExecutableFile, runProcess } from "@vortex-of-ai/ai-tide-core";
import { acquireDesktopDispatch, findDesktopProcess } from "./macos.js";
import { enableManualAccessibility, runTraeWizard, type TraeWizardDriver, type TraeWizardStep, type TraeWizardWindow } from "./trae-wizard.js";

const helper = fileURLToPath(new URL("./shiko-ax-helper", import.meta.url));

function nativeDriver(): TraeWizardDriver {
  let target: { pid: number; bundleId: string } | undefined;
  const invoke = async (method: string, signal: AbortSignal) => {
    if (!target) return;
    return runProcess(helper, [method, String(target.pid), target.bundleId], { signal, timeoutMs: 1500, maxOutputBytes: 64 * 1024 });
  };
  const windows = async (signal: AbortSignal): Promise<TraeWizardWindow[]> => {
    const result = await invoke("snapshot", signal);
    if (result?.code !== 0 || result.stdoutTruncated) return [];
    const rows: unknown = JSON.parse(result.stdout);
    return Array.isArray(rows) ? rows : [];
  };
  return {
    async preflight(_input, signal) {
      signal.throwIfAborted();
      if (process.platform !== "darwin" || !await isExecutableFile(helper)) return;
      return acquireDesktopDispatch(signal);
    },
    async enable(ids, signal) {
      for (const bundleId of ids) {
        const pid = await findDesktopProcess([bundleId], []);
        signal.throwIfAborted();
        if (pid > 0) {
          target = { pid, bundleId };
          return enableManualAccessibility(helper, target, signal);
        }
      }
      return false;
    },
    windows,
    async focused(window, signal) { return (await windows(signal)).some(item => item.id === window.id && item.focused && !item.hasSheet); },
    async signedIn(_window, signal) { return (await invoke("login", signal))?.code === 0; },
    async openModels(_window, _options, signal) {
      if ((await invoke("models", signal))?.code !== 0) return false;
      for (let attempt = 0; attempt < 5; attempt++) {
        if ((await invoke("select-models", signal))?.code === 0) return true;
        await delay(150, undefined, { signal });
      }
      return false;
    },
    async inspect() {
      // Accessibility controls cannot establish whether request validation is delegated to a server.
      return "unknown";
    },
    async getKey() { throw new Error("Local destination is unverified."); },
    async fill() { return false; },
    async submitOnce() { throw new Error("Local destination is unverified."); },
    async readback() { return "unknown"; },
    async clearDraft() {},
  };
}

export async function configureTraeGateway(
  bundleIds: readonly string[], options: HarnessConfigureGatewayOptions, driver?: TraeWizardDriver,
): Promise<HarnessConfigureGatewayResult> {
  const unavailable: HarnessConfigureGatewayResult = { ok: false, saved: false, stage: "preflight", stages: [], errorCode: "DRIVER_UNAVAILABLE" };
  if (!driver && (process.platform !== "darwin" || !await isExecutableFile(helper))) return unavailable;
  if (options.protocol && options.protocol !== "openai-chat") return { ...unavailable, errorCode: "UNSUPPORTED" };
  const steps: TraeWizardStep[] = [];
  const selected = driver ?? nativeDriver();
  const result = await runTraeWizard(bundleIds, {
    baseUrl: options.baseUrl, model: options.modelId, keyId: options.modelId,
    signal: AbortSignal.timeout(Math.max(1000, Math.min(30_000, Number.isFinite(options.timeoutMs) ? options.timeoutMs! : 30_000))),
  }, {
    ...selected,
    async getKey(keyId, signal) {
      signal.throwIfAborted();
      return options.apiKey ? Buffer.from(options.apiKey, "ascii") : selected.getKey(keyId, signal);
    },
  }, step => { if (!steps.includes(step)) steps.push(step); });
  const saved = result.state !== "manual";
  const reason = result.state === "manual" ? result.reason : undefined;
  const requiresLogin = reason === "login-required";
  const errorCode = requiresLogin ? "LOGIN_REQUIRED" as const : reason === "unsafe-destination" ? "LOOPBACK_ABORT" as const
    : result.step === "preflight" || result.step === "window" ? "DRIVER_UNAVAILABLE" as const : "FAILED" as const;
  return {
    ok: saved, saved, stage: result.step,
    stages: steps.map(stage => ({ stage, status: saved || stage !== result.step ? "done" : requiresLogin ? "waiting-login"
      : reason === "unsafe-destination" || reason === "cancelled" ? "aborted" : "failed" })),
    ...(requiresLogin && { requiresLogin }), ...(!saved && { errorCode }),
  };
}
