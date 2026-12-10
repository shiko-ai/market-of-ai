import {
  CHANNEL_MANAGER_METHODS, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type PluginManifest,
} from "@vortex-of-ai/ai-law-contracts";

export const PLUGIN_ID = "shiko.channel-wechat";
export const PLUGIN_NAME = "WeChat 渠道 · WeChat Channel";

export const MAIN_APP_PLUGIN_ID = "shiko.as-ai-has-written" as const;

export const BOT_TOKEN_SECRET_KEY = "bot-token" as const;
export const AUTH_KEY_SECRET_KEY = "auth-key" as const;
export const DEFAULT_ILINK_BASE_URL = "https://ilinkai.weixin.qq.com" as const;
export const WECHAT_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
export const WECHAT_MEDIA_HOSTS = ["novac2c.cdn.weixin.qq.com", "*.cdn.weixin.qq.com", "ilinkai.weixin.qq.com"];
export const WECHAT_SESSION_EXPIRED_NOTICE = "微信登录已过期，请点击「获取新二维码」重新扫码登录。";

export const PLUGIN_MANIFEST = {
  manifestVersion: PLUGIN_MANIFEST_VERSION,
  protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  version: "0.3.15",
  kind: "capability",
  description:
    "External WeChat personal iLink Bot long-polling channel plugin with Vault credentials, encrypted context state, private pairing allowlist, and async secretary routing.",
  platforms: ["any"],
  capabilities: [
    {
      name: CHANNEL_PROVIDER_CAPABILITY,
      version: 1,
      methods: [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS],
    },
  ],
  egressHosts: WECHAT_MEDIA_HOSTS,
  entry: { module: "./dist/index.js" },
} satisfies PluginManifest & { egressHosts: string[] };
