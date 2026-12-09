import {
  CHANNEL_MANAGER_METHODS, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS,
  PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type PluginManifest,
} from "@vortex-of-ai/ai-law-contracts";

export const PLUGIN_MANIFEST = {
  manifestVersion: PLUGIN_MANIFEST_VERSION,
  protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: "shiko.channel-wecom",
  name: "企业微信 · WeCom 渠道",
  version: "0.1.1",
  kind: "capability",
  description: "WeCom Intelligent Bot long-connection channel with private pairing and Vault credentials.",
  platforms: ["any"],
  capabilities: [{
    name: CHANNEL_PROVIDER_CAPABILITY,
    version: 1,
    methods: [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS],
  }],
  egressHosts: ["openws.work.weixin.qq.com"],
  entry: { module: "./dist/index.js" },
} satisfies PluginManifest & { egressHosts: string[] };
