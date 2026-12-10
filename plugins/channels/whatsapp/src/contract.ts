import {
  CHANNEL_MANAGER_METHODS, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS, PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type PluginManifest,
} from "@vortex-of-ai/ai-law-contracts";

export {
  CHANNEL_BRIDGE_CAPABILITY, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS,
} from "@vortex-of-ai/ai-law-contracts";

export const PLUGIN_ID = "shiko.channel-whatsapp";
export const PLUGIN_NAME = "WhatsApp 渠道 · WhatsApp Channel";

export const WHATSAPP_MEDIA_HOSTS = ["mmg.whatsapp.net", "*.whatsapp.net", "*.fbcdn.net"];
export const AUTH_KEY_SECRET_NAME = "auth-key";
export const MAIN_APP_PLUGIN_ID = "shiko.as-ai-has-written";

export const PLUGIN_MANIFEST = {
  manifestVersion: PLUGIN_MANIFEST_VERSION,
  protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: PLUGIN_ID,
  name: PLUGIN_NAME,
  version: "0.3.15",
  kind: "capability",
  description:
    "External WhatsApp multi-device channel plugin with Vault-wrapped encrypted auth state, private pairing allowlist, and async secretary routing.",
  platforms: ["any"],
  capabilities: [
    {
      name: CHANNEL_PROVIDER_CAPABILITY,
      version: 1,
      methods: [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS],
    },
  ],
  egressHosts: ["web.whatsapp.com", ...WHATSAPP_MEDIA_HOSTS],
  entry: { module: "./dist/index.js" },
} satisfies PluginManifest & { egressHosts: string[] };
