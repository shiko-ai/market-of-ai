import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { readUsage } from "./usage.js";
import {
  HARNESS_ADAPTER_CAPABILITY, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR,
  type HarnessConfigureGatewayOptions, type HarnessConfigureGatewayResult, type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { adapterMethods, configureModelsJsonGateway, serveHarnessAdapter } from "@vortex-of-ai/ai-tide-core/adapter";
import { createAgentDesktopAdapter, type DesktopAppProfile } from "@shiko-ai/agent-desktop-core";

export const profile: DesktopAppProfile = {
  targetId: "workbuddy-ai-desktop",
  displayName: "WorkBuddy AI",
  releaseTier: "beta",
  appPaths: ["/Applications/WorkBuddy AI.app", "~/Applications/WorkBuddy AI.app"],
  bundleIds: ["com.workbuddy.workbuddy-ai"],
  externalKeyConfig: "workbuddy-models-json",
  processNames: ["WorkBuddy AI"],
  appNames: ["WorkBuddy AI"],
  nativeDir: "~/.workbuddy-ai",
  configDirEnv: "WORKBUDDY_AI_CONFIG_DIR",
  mcpConfigPaths: ["~/.workbuddy-ai/mcp.json", "~/.workbuddy-ai/.mcp.json"],
  nativeSkillMountDir: "~/.workbuddy-ai/skills",
  bundledCliRelPath: "Contents/Resources/app.asar.unpacked/cli/bin/codebuddy",
  bundledCliEnv: { CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1" },
  bundledCliConfigEnv: "WORKBUDDY_CONFIG_DIR",
  supportedModelProtocols: ["openai-chat", "openai-responses"],
  reasoningEfforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
  allowSingleWindowFallback: true,
  submitKey: "return",
  restoreFocus: true,
  promptPreamble: "你正在通过 Shiko 桌面适配器接收成员指令。完成任务后请使用已配置的 Shiko MCP 工具（send_message / write_doc / ack_message 等）回群，不要只在当前窗口回答。",
};

const activeConfigDir = () => process.env.WORKBUDDY_AI_CONFIG_DIR?.trim() || join(homedir(), ".workbuddy-ai");

export function createWorkbuddyAiAdapter() {
  return Object.assign(createAgentDesktopAdapter(profile), {
    readUsage: (options?: Parameters<typeof readUsage>[2]) =>
      readUsage(profile.targetId, activeConfigDir(), options),
    configureGateway: (options: HarnessConfigureGatewayOptions): Promise<HarnessConfigureGatewayResult> =>
      configureModelsJsonGateway(activeConfigDir(), options),
  });
}

export const adapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.workbuddy-ai",
    name: "WorkBuddy AI Desktop Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for Tencent WorkBuddy AI desktop (macOS AX, MCP, native skills, models.json, bundled CLI & local usage).",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.session.fileSize", "adapter.usage.read", "adapter.gateway.configure"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createWorkbuddyAiAdapter(), context);
  },
};

export default adapterPlugin;
