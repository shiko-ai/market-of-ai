import {
  CHANNEL_MANAGER_METHODS, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS,
  PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type PluginManifest,
} from "@vortex-of-ai/ai-law-contracts";

export const DINGTALK_MEDIA_HOSTS = ["*.dingtalk.com", "*.dingtalkapps.com", "*.aliyuncs.com", "*.alicdn.com"];

export const PLUGIN_MANIFEST = {
  manifestVersion: PLUGIN_MANIFEST_VERSION,
  protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: "shiko.channel-dingtalk",
  name: "钉钉 · DingTalk 渠道",
  version: "0.1.0",
  kind: "capability",
  description: "DingTalk Stream channel with session replies and enterprise robot OpenAPI delivery.",
  platforms: ["any"],
  capabilities: [{
    name: CHANNEL_PROVIDER_CAPABILITY,
    version: 1,
    methods: [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS],
  }],
  egressHosts: ["api.dingtalk.com", "wss-open-connection.dingtalk.com", "oapi.dingtalk.com", ...DINGTALK_MEDIA_HOSTS],
  entry: { module: "./dist/index.js" },
} satisfies PluginManifest & { egressHosts: string[] };
