import {
  CHANNEL_MANAGER_METHODS, CHANNEL_PROVIDER_CAPABILITY, CHANNEL_PROVIDER_METHODS,
  PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type PluginManifest,
} from "@vortex-of-ai/ai-law-contracts";

export const SLACK_GATEWAY_HOSTS = ["wss.slack.com", "wss-*.slack.com"];
export const SLACK_FILE_HOSTS = ["files.slack.com", "files-pri.slack.com", "*.slack.com", "*.slack-edge.com"];
export const SLACK_UPLOAD_HOSTS = ["uploads.slack.com", "files-origin.slack.com", "*.slack.com"];

export const PLUGIN_MANIFEST = {
  manifestVersion: PLUGIN_MANIFEST_VERSION,
  protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: "shiko.channel-slack",
  name: "Slack 渠道",
  version: "0.1.0",
  kind: "capability",
  description: "Slack Socket Mode and Web API channel with private pairing and scoped app and bot credentials.",
  platforms: ["any"],
  capabilities: [{
    name: CHANNEL_PROVIDER_CAPABILITY,
    version: 1,
    methods: [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS],
  }],
  egressHosts: [...new Set(["slack.com", ...SLACK_GATEWAY_HOSTS, ...SLACK_FILE_HOSTS, ...SLACK_UPLOAD_HOSTS])],
  entry: { module: "./dist/index.js" },
} satisfies PluginManifest & { egressHosts: string[] };
