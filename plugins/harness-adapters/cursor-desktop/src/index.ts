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
  targetId: "cursor-desktop",
  displayName: "Cursor",
  releaseTier: "beta",
  openDesktopDirectory: true,
  appPaths: ["/Applications/Cursor.app", "~/Applications/Cursor.app"],
  bundleIds: ["com.todesktop.230313mzl4w4u92"],
  processNames: ["Cursor"],
  appNames: ["Cursor"],
  nativeDir: "~/Library/Application Support/Cursor",
  mcpConfigPaths: ["~/.cursor/mcp.json"],
  nativeSkillDirs: ["~/.cursor/skills", "~/.agents/skills"],
  nativeSkillMountDir: "~/.cursor/skills",
  supportsUserDataDir: true,
  allowSingleWindowFallback: true,
  submitKey: "return",
  restoreFocus: true,
  promptPreamble: "你正在通过 Shiko 桌面适配器接收成员指令。完成任务后请使用已配置的 Shiko MCP 工具（send_message / write_doc / ack_message 等）回群，不要只在当前窗口回答。",
};

export function createCursorDesktopAdapter() {
  return createAgentDesktopAdapter(profile);
}

export const adapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.cursor-desktop",
    name: "Cursor Desktop Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Cursor desktop IDE (launch, recovery, MCP, native skills & AX dispatch).",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods] }],
  },
  activate(context) {
    return serveHarnessAdapter(createCursorDesktopAdapter(), context);
  },
};

export default adapterPlugin;
