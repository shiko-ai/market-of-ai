import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { readUsage } from "./usage.js";
import {
  HARNESS_ADAPTER_CAPABILITY, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR,
  type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { adapterMethods, serveHarnessAdapter } from "@vortex-of-ai/ai-tide-core/adapter";
import { createAgentDesktopAdapter, type DesktopAppProfile } from "@shiko-ai/agent-desktop-core";

export const profile: DesktopAppProfile = {
  targetId: "workbuddy-desktop",
  displayName: "WorkBuddy",
  appPaths: ["/Applications/WorkBuddy.app", "~/Applications/WorkBuddy.app"],
  bundleIds: ["com.tencent.workbuddy.mac"],
  externalKeyConfig: "workbuddy-models-json",
  processNames: ["WorkBuddy"],
  appNames: ["WorkBuddy"],
  nativeDir: "~/.workbuddy",
  mcpConfigPaths: ["~/.workbuddy/mcp.json", "~/.workbuddy/.mcp.json"],
  submitKey: "return",
  restoreFocus: true,
  promptPreamble: "你正在通过 Shiko 桌面适配器接收成员指令。完成任务后请使用已配置的 Shiko MCP 工具（send_message / write_doc / ack_message 等）回群，不要只在当前窗口回答。",
};

export function createWorkbuddyAdapter() {
  return Object.assign(createAgentDesktopAdapter(profile), {
    readUsage: (options?: Parameters<typeof readUsage>[2]) =>
      readUsage(profile.targetId, process.env.WORKBUDDY_CONFIG_DIR?.trim() || join(homedir(), ".workbuddy"), options),
  });
}

export const adapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.workbuddy",
    name: "WorkBuddy Desktop Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Tencent WorkBuddy desktop (launch, MCP, models.json & local usage).",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.usage.read"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createWorkbuddyAdapter(), context);
  },
};

export default adapterPlugin;
