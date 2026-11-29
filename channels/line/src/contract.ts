import {
  CHANNEL_MANAGER_METHODS, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type PluginManifest,
} from "@vortex-of-ai/ai-law-contracts";

export {
  CHANNEL_BINDINGS_CHANGED_EVENT, CHANNEL_BRIDGE_CAPABILITY, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS,
} from "@vortex-of-ai/ai-law-contracts";

export const PLUGIN_ID = "shiko.channel-line";
export const PLUGIN_NAME = "LINE 渠道 · LINE Channel";

export const MAIN_APP_PLUGIN_ID = "shiko.as-ai-has-written";

export const CHANNEL_ACCESS_TOKEN_SECRET_KEY = "channel-access-token";
export const CHANNEL_SECRET_SECRET_KEY = "channel-secret";

export const PLUGIN_MANIFEST: PluginManifest = {
  manifestVersion: PLUGIN_MANIFEST_VERSION,
  protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  version: "0.2.0",
  kind: "capability",
  description:
    "External LINE Messaging API channel plugin with Vault credentials, loopback HMAC webhook listener, private pairing allowlist, and async secretary routing.",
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
