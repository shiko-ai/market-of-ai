import { createRequire } from "node:module";
import {
  HARNESS_ADAPTER_CAPABILITY, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { adapterMethods, serveHarnessAdapter } from "@vortex-of-ai/ai-tide-core/adapter";
import { createAgentDesktopAdapter, type DesktopAppProfile } from "@shiko-ai/agent-desktop-core";

export const profile: DesktopAppProfile = {
  targetId: "workbuddy-ai-desktop",
  displayName: "WorkBuddy AI",
  appPaths: ["/Applications/WorkBuddy AI.app", "/Applications/WorkBuddy.app", "~/Applications/WorkBuddy AI.app"],
  processNames: ["WorkBuddy AI", "WorkBuddy"],
  appNames: ["WorkBuddy AI", "WorkBuddy"],
  nativeDir: "~/Library/Application Support/WorkBuddy AI",
  submitKey: "return",
  allowSingleWindowFallback: true,
};

export const adapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.workbuddy-ai",
    name: "WorkBuddy AI Desktop Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Tencent WorkBuddy AI desktop via macOS Accessibility automation.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: adapterMethods }],
  },
  activate(context) {
    return serveHarnessAdapter(createAgentDesktopAdapter(profile), context);
  },
};

export default adapterPlugin;
