import {
  CHANNEL_MANAGER_METHODS, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type PluginManifest,
} from "@vortex-of-ai/ai-law-contracts";

export {
  CHANNEL_BRIDGE_CAPABILITY, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS,
} from "@vortex-of-ai/ai-law-contracts";

export const PLUGIN_ID = "shiko.channel-line";
export const PLUGIN_NAME = "LINE 渠道 · LINE Channel";

export const LINE_API_HOST = "api.line.me";
export const LINE_DATA_HOST = "api-data.line.me";
export const MAIN_APP_PLUGIN_ID = "shiko.as-ai-has-written";

export const CHANNEL_ACCESS_TOKEN_SECRET_KEY = "channel-access-token";
export const CHANNEL_SECRET_SECRET_KEY = "channel-secret";

export const PLUGIN_MANIFEST = {
  manifestVersion: PLUGIN_MANIFEST_VERSION,
  protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  version: "0.3.14",
  kind: "capability",
  description:
    "External LINE Messaging API channel plugin with Vault credentials, loopback HMAC webhook listener, private pairing allowlist, and async secretary routing.",
  platforms: ["any"],
  capabilities: [
    {
      name: CHANNEL_PROVIDER_CAPABILITY,
      version: 1,
      methods: [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS],
    },
  ],
  egressHosts: [LINE_API_HOST, LINE_DATA_HOST],
  entry: { module: "./dist/index.js" },
} satisfies PluginManifest & { egressHosts: string[] };
