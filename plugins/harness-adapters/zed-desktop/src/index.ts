import { createRequire } from "node:module";
import {
  HARNESS_ADAPTER_CAPABILITY,
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { adapterMethods, serveHarnessAdapter } from "@vortex-of-ai/ai-tide-core/adapter";
import { createAgentDesktopAdapter, type DesktopAppProfile } from "@shiko-ai/agent-desktop-core";

export const profile: DesktopAppProfile = {
  targetId: "zed-desktop",
  displayName: "Zed",
  releaseTier: "beta",
  openDesktopDirectory: true,
  appPaths: [
    "/Applications/Zed.app",
    "~/Applications/Zed.app",
    "/Applications/Zed Preview.app",
    "~/Applications/Zed Preview.app",
  ],
  bundleIds: ["dev.zed.Zed", "dev.zed.Zed-Preview"],
  processNames: ["zed", "Zed", "Zed Preview"],
  appNames: ["Zed", "Zed Preview"],
  nativeDir: "~/.config/zed",
  mcpConfigPaths: ["~/.config/zed/settings.json"],
  mcpConfigKey: "context_servers",
  nativeSkillDirs: ["~/.agents/skills"],
  supportsUserDataDir: false,
  allowSingleWindowFallback: true,
  submitKey: "return",
  restoreFocus: true,
  promptPreamble: "你正在通过 Shiko 桌面适配器接收成员指令。完成任务后请使用已配置的 Shiko MCP 工具（send_message / write_doc / ack_message 等）回群，不要只在当前窗口回答。",
};

export function createZedDesktopAdapter() {
  const base = createAgentDesktopAdapter(profile);
  return Object.assign(base, { cliVersionRange: ">=0.150.0" });
}

export const adapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.zed-desktop",
    name: "Zed Desktop Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Zed desktop editor (launch, recovery, context_servers MCP & AX dispatch).",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods] }],
  },
  activate(context) {
    return serveHarnessAdapter(createZedDesktopAdapter(), context);
  },
};

export default adapterPlugin;
