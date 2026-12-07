import { createRequire } from "node:module";
import {
  HARNESS_ADAPTER_CAPABILITY, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR,
  type HarnessConfigureGatewayOptions, type HarnessConfigureGatewayResult, type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { adapterMethods, serveHarnessAdapter } from "@vortex-of-ai/ai-tide-core/adapter";
import { configureTraeGateway, createAgentDesktopAdapter, type DesktopAppProfile, type TraeGatewayRuntime, type TraeWizardDriver } from "@shiko-ai/agent-desktop-core";

export const profile: DesktopAppProfile = {
  targetId: "traework-desktop",
  displayName: "TRAE",
  releaseTier: "beta",
  appPaths: ["/Applications/Trae.app", "~/Applications/Trae.app",
    "/Applications/TraeWork.app", "~/Applications/TraeWork.app",
    "/Applications/TRAE SOLO.app", "~/Applications/TRAE SOLO.app"],
  bundleIds: ["com.trae.app", "com.trae.solo.app"],
  externalKeyConfig: "trae-desktop-wizard",
  processNames: ["Trae", "TraeWork", "TRAE SOLO"],
  appNames: ["Trae", "TraeWork", "TRAE SOLO"],
  nativeDir: "~/Library/Application Support/Trae",
  mcpConfigPaths: ["~/Library/Application Support/Trae/User/mcp.json"],
  nativeSkillDirs: ["~/.trae/skills"],
  nativeSkillMountDir: "~/.trae/skills",
  supportsUserDataDir: true,
  windowPattern: "(?:^|[\\s—:-])(?:Agent|智能体)(?:$|[\\s—:-])",
  windowMatch: "regex",
  allowSingleWindowFallback: true,
  legacyConfig: {
    bundleId: "com.trae.solo.app",
    nativeDir: "~/Library/Application Support/TRAE SOLO",
    mcpConfigPaths: ["~/Library/Application Support/TRAE SOLO/User/mcp.json",
      "~/Library/Application Support/TraeWork/User/mcp.json"],
  },
  submitKey: "return",
  restoreFocus: true,
  promptPreamble: "你正在通过 Shiko 桌面适配器接收成员指令。完成任务后请使用已配置的 Shiko MCP 工具（send_message / write_doc / ack_message 等）回群，不要只在当前窗口回答。",
};

export function createTraeworkAdapter(driver?: TraeWizardDriver, runtime?: Partial<TraeGatewayRuntime>) {
  return Object.assign(createAgentDesktopAdapter(profile), {
    configureGateway: (options: HarnessConfigureGatewayOptions): Promise<HarnessConfigureGatewayResult> =>
      configureTraeGateway(profile.bundleIds ?? [], options, driver, runtime),
  });
}

export const adapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.traework",
    name: "TRAE Desktop Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for ByteDance TRAE desktop (launch, recovery, MCP & native assets).",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.gateway.configure"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createTraeworkAdapter(), context);
  },
};

export default adapterPlugin;
