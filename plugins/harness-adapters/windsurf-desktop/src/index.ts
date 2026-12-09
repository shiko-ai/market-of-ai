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
  targetId: "windsurf-desktop",
  displayName: "Windsurf",
  releaseTier: "beta",
  openDesktopDirectory: true,
  appPaths: ["/Applications/Windsurf.app", "~/Applications/Windsurf.app"],
  bundleIds: ["com.exafunction.windsurf"],
  processNames: ["Windsurf"],
  appNames: ["Windsurf"],
  nativeDir: "~/Library/Application Support/Windsurf",
  mcpConfigPaths: ["~/.codeium/windsurf/mcp_config.json"],
  nativeSkillDirs: ["~/.codeium/windsurf/skills", "~/.agents/skills"],
  nativeSkillMountDir: "~/.codeium/windsurf/skills",
  supportsUserDataDir: true,
  allowSingleWindowFallback: true,
  submitKey: "return",
  restoreFocus: true,
  promptPreamble: "你正在通过 Shiko 桌面适配器接收成员指令。完成任务后请使用已配置的 Shiko MCP 工具（send_message / write_doc / ack_message 等）回群，不要只在当前窗口回答。",
};

export function createWindsurfDesktopAdapter() {
  return createAgentDesktopAdapter(profile);
}

export const adapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.windsurf-desktop",
    name: "Windsurf Desktop Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Windsurf desktop IDE (launch, recovery, MCP, native skills & AX dispatch).",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods] }],
  },
  activate(context) {
    return serveHarnessAdapter(createWindsurfDesktopAdapter(), context);
  },
};

export default adapterPlugin;
