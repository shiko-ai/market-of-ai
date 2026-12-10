import {
  CHANNEL_MANAGER_METHODS, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS,
  PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type PluginManifest,
} from "@vortex-of-ai/ai-law-contracts";

export const DISCORD_MEDIA_HOSTS = ["cdn.discordapp.com", "media.discordapp.net"];
export const DISCORD_GATEWAY_HOSTS = ["gateway.discord.gg", "gateway-*.discord.gg"];

export const PLUGIN_MANIFEST = {
  manifestVersion: PLUGIN_MANIFEST_VERSION,
  protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: "shiko.channel-discord",
  name: "Discord 渠道",
  version: "0.1.1",
  kind: "capability",
  description: "Discord Gateway v10 and REST channel with private pairing and scoped bot credentials.",
  platforms: ["any"],
  capabilities: [{
    name: CHANNEL_PROVIDER_CAPABILITY,
    version: 1,
    methods: [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS],
  }],
  egressHosts: ["discord.com", ...DISCORD_GATEWAY_HOSTS, ...DISCORD_MEDIA_HOSTS],
  entry: { module: "./dist/index.js" },
} satisfies PluginManifest & { egressHosts: string[] };
