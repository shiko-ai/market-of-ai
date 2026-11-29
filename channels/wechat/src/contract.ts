import {
  CHANNEL_MANAGER_METHODS, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type PluginManifest,
} from "@vortex-of-ai/ai-law-contracts";

export const PLUGIN_ID = "shiko.channel-wechat";
export const PLUGIN_NAME = "WeChat 渠道 · WeChat Channel";

export const VAULT_CAPABILITY = "shiko.core" as const;
export const CORE_VAULT_PLUGIN_ID = "vortex.core" as const;
export const MAIN_APP_PLUGIN_ID = "shiko.as-ai-has-written" as const;

export const BOT_TOKEN_SECRET_KEY = "plugins/shiko.channel-wechat/bot-token" as const;
export const AUTH_KEY_SECRET_KEY = "plugins/shiko.channel-wechat/auth-key" as const;
export const DEFAULT_ILINK_BASE_URL = "https://ilinkai.weixin.qq.com" as const;

export const PLUGIN_MANIFEST: PluginManifest = {
  manifestVersion: PLUGIN_MANIFEST_VERSION,
  protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  version: "0.1.1",
  kind: "capability",
  description:
    "External WeChat personal iLink Bot long-polling channel plugin with Vault credentials, encrypted context state, private pairing allowlist, and async secretary routing.",
  platforms: ["any"],
  activation: "eager",
  capabilities: [
    {
      name: CHANNEL_PROVIDER_CAPABILITY,
      version: 1,
      methods: [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS],
    },
  ],
  entry: { module: "./dist/index.js" },
};
