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
  nativeDir: "~/.workbuddy-ai",
  mcpConfigPaths: ["~/.workbuddy-ai/mcp.json", "~/.workbuddy-ai/.mcp.json"],
  submitKey: "return",
  allowSingleWindowFallback: true,
  restoreFocus: true,
  promptPreamble: "你正在通过 Shiko 桌面适配器接收成员指令。完成任务后请使用已配置的 Shiko MCP 工具（send_message / write_doc / ack_message 等）回群，不要只在当前窗口回答。",
};

export function createWorkbuddyAiAdapter() {
  return createAgentDesktopAdapter(profile);
}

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
    return serveHarnessAdapter(createWorkbuddyAiAdapter(), context);
  },
};

export default adapterPlugin;
