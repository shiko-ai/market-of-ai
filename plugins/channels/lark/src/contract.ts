import {
  CHANNEL_MANAGER_METHODS, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type PluginManifest,
} from "@vortex-of-ai/ai-law-contracts";

export {
  CHANNEL_BRIDGE_CAPABILITY, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS,
} from "@vortex-of-ai/ai-law-contracts";

export const PLUGIN_ID = "shiko.channel-lark";
export const PLUGIN_NAME = "Lark 渠道 · Lark Channel";

export const MAIN_APP_PLUGIN_ID = "shiko.as-ai-has-written";

export const LARK_MEDIA_HOSTS = ["open.feishu.cn", "open.larksuite.com", "*.feishu.cn", "*.larksuite.com", "*.larkoffice.com",
  "*.feishucdn.com", "*.larksuitecdn.com", "*.byteimg.com"];
export const APP_SECRET_KEY = "app-secret";

export const PLUGIN_MANIFEST = {
  manifestVersion: PLUGIN_MANIFEST_VERSION,
  protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  version: "0.3.15",
  kind: "capability",
  description:
    "External Lark/Feishu Bot channel plugin with official WebSocket long connection, Vault App Secret, private pairing allowlist, and async secretary routing.",
  platforms: ["any"],
  capabilities: [
    {
      name: CHANNEL_PROVIDER_CAPABILITY,
      version: 1,
      methods: [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS],
    },
  ],
  egressHosts: LARK_MEDIA_HOSTS,
  entry: { module: "./dist/index.js" },
} satisfies PluginManifest & { egressHosts: string[] };
