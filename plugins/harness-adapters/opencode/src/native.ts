import { homedir } from "node:os";
import { join } from "node:path";
import type { HarnessNativeAssets } from "@vortex-of-ai/ai-law-contracts";
import { readJsonFile } from "@vortex-of-ai/ai-tide-core";
import { nativeMcpEntries, scanNativePlugins, scanNativeSkills } from "@vortex-of-ai/ai-tide-core/adapter";

export const openCodeConfigDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");

export async function discoverOpenCodeNativeAssets(): Promise<HarnessNativeAssets> {
  const root = openCodeConfigDir(), file = join(root, "opencode.json");
  const [config, local, common] = await Promise.all([readJsonFile<{ mcp?: unknown; plugin?: unknown[] }>(file),
    scanNativeSkills(join(root, "skills")), scanNativeSkills(join(homedir(), ".agents", "skills"))]);
  const mcps = nativeMcpEntries(file, config?.mcp).map(asset => {
    const input = asset.config;
    const normalized = input.type === "local"
      ? { ...input, type: "stdio", command: Array.isArray(input.command) ? input.command[0] : input.command,
          args: Array.isArray(input.command) ? input.command.slice(1) : input.args, env: input.environment ?? input.env }
      : input.type === "remote" ? { ...input, type: "http" } : input;
    return { ...asset, config: normalized };
  });
  const plugins = (await Promise.all(["plugins", "agents", "commands"].map(kind => scanNativePlugins(join(root, kind))))).flat();
  for (const entry of Array.isArray(config?.plugin) ? config.plugin : []) {
    const name = Array.isArray(entry) ? entry[0] : entry;
    if (typeof name === "string") plugins.push({ name, sourcePath: file, scope: "native-only" });
  }
  return { skills: [...local, ...common], mcps, plugins };
}
