import { createRequire } from "node:module";
import {
  HARNESS_ADAPTER_CAPABILITY, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR,
  type HarnessConfigureGatewayOptions, type HarnessConfigureGatewayResult, type PluginModule,
} from "@vortex-of-ai/ai-law-contracts";
import { adapterMethods, serveHarnessAdapter } from "@vortex-of-ai/ai-tide-core/adapter";
import { configureTraeGateway, createAgentDesktopAdapter, type DesktopAppProfile, type TraeGatewayRuntime, type TraeWizardDriver } from "@shiko-ai/agent-desktop-core";

export const profile: DesktopAppProfile = {
  targetId: "traework-cn-desktop",
  displayName: "TRAE CN",
  releaseTier: "beta",
  appPaths: ["/Applications/Trae CN.app", "~/Applications/Trae CN.app",
    "/Applications/TraeWork CN.app", "~/Applications/TraeWork CN.app",
    "/Applications/TRAE SOLO CN.app", "~/Applications/TRAE SOLO CN.app"],
  bundleIds: ["cn.trae.app", "cn.trae.solo.app"],
  externalKeyConfig: "trae-desktop-wizard",
  processNames: ["Trae CN", "TraeWork CN", "TRAE SOLO CN"],
  appNames: ["Trae CN", "TraeWork CN", "TRAE SOLO CN"],
  nativeDir: "~/Library/Application Support/Trae CN",
  mcpConfigPaths: ["~/Library/Application Support/Trae CN/User/mcp.json"],
  nativeSkillDirs: ["~/.trae-cn/skills"],
  nativeSkillMountDir: "~/.trae-cn/skills",
  supportsUserDataDir: true,
  windowPattern: "(?:^|[\\s—:-])(?:Agent|智能体)(?:$|[\\s—:-])",
  windowMatch: "regex",
  allowSingleWindowFallback: true,
  legacyConfig: {
    bundleId: "cn.trae.solo.app",
    nativeDir: "~/Library/Application Support/TRAE SOLO CN",
    mcpConfigPaths: ["~/Library/Application Support/TRAE SOLO CN/User/mcp.json",
      "~/Library/Application Support/TraeWork CN/User/mcp.json"],
  },
  submitKey: "return",
  restoreFocus: true,
  promptPreamble: "你正在通过 Shiko 桌面适配器接收成员指令。完成任务后请使用已配置的 Shiko MCP 工具（send_message / write_doc / ack_message 等）回群，不要只在当前窗口回答。",
};

export function createTraeworkCnAdapter(driver?: TraeWizardDriver, runtime?: Partial<TraeGatewayRuntime>) {
  return Object.assign(createAgentDesktopAdapter(profile), {
    configureGateway: (options: HarnessConfigureGatewayOptions): Promise<HarnessConfigureGatewayResult> =>
      configureTraeGateway(profile.bundleIds ?? [], options, driver, runtime),
  });
}

export const adapterPlugin: PluginModule = {
  manifest: {
    manifestVersion: PLUGIN_MANIFEST_VERSION,
    protocolMajor: PLUGIN_PROTOCOL_MAJOR,
    id: "vortex.adapter.traework-cn",
    name: "TRAE CN Desktop Adapter",
    version: createRequire(import.meta.url)("../plugin.json").version,
    description: "Harness adapter plugin for ByteDance TRAE CN desktop (launch, recovery, MCP & native assets).",
    kind: "harness-adapter",
    capabilities: [{ name: HARNESS_ADAPTER_CAPABILITY, version: 1, methods: [...adapterMethods, "adapter.gateway.configure"] }],
  },
  activate(context) {
    return serveHarnessAdapter(createTraeworkCnAdapter(), context);
  },
};

export default adapterPlugin;
