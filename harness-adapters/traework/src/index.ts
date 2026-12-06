import { createRequire } from "node:module";
import {
  HARNESS_ADAPTER_CAPABILITY, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { adapterMethods, serveHarnessAdapter } from "@vortex-of-ai/ai-tide-core/adapter";
import { createAgentDesktopAdapter, type DesktopAppProfile } from "@shiko-ai/agent-desktop-core";

export const profile: DesktopAppProfile = {
  targetId: "traework-desktop",
  displayName: "TraeWork",
  appPaths: ["/Applications/TraeWork.app", "~/Applications/TraeWork.app"],
  processNames: ["TraeWork"],
  appNames: ["TraeWork"],
  nativeDir: "~/Library/Application Support/TRAE SOLO",
  mcpConfigPaths: ["~/Library/Application Support/TRAE SOLO/User/mcp.json",
    "~/Library/Application Support/TraeWork/User/mcp.json"],
  submitKey: "return",
  allowSingleWindowFallback: true,
  restoreFocus: true,
  promptPreamble: "你正在通过 Shiko 桌面适配器接收成员指令。完成任务后请使用已配置的 Shiko MCP 工具（send_message / write_doc / ack_message 等）回群，不要只在当前窗口回答。",
};

export function createTraeworkAdapter() {
  return createAgentDesktopAdapter(profile);
}

export const adapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.traework",
    name: "TraeWork Desktop Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for TraeWork desktop via macOS Accessibility automation.",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: adapterMethods }],
  },
  activate(context) {
    return serveHarnessAdapter(createTraeworkAdapter(), context);
  },
};

export default adapterPlugin;
