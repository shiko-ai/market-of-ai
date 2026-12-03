import { homedir } from "node:os";
import { join } from "node:path";
import type { HarnessNativeAssets, NativePluginAsset } from "@vortex-of-ai/ai-law-contracts";
import { readJsonFile } from "@vortex-of-ai/ai-tide-core";
import {
  nativeMcpEntries, scanNativePlugins, scanNativePluginSkills, scanNativeSkills,
} from "@vortex-of-ai/ai-tide-core/adapter";

export const claudeConfigDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

export async function discoverClaudeNativeAssets(): Promise<HarnessNativeAssets> {
  const root = claudeConfigDir(), pluginsDir = join(root, "plugins");
  const installedPath = join(pluginsDir, "installed_plugins.json");
  const files = [join(homedir(), ".claude.json"), join(root, ".claude.json"), join(root, "settings.json")];
  const [nativeSkills, pluginSkills, installed, ...configs] = await Promise.all([
    scanNativeSkills(join(root, "skills")), scanNativePluginSkills(pluginsDir),
    readJsonFile<{ plugins?: Record<string, unknown> }>(installedPath),
    ...files.map(file => readJsonFile<{ mcpServers?: unknown }>(file)),
  ]);
  const providers = files.flatMap((file, index) => nativeMcpEntries(file, configs[index]?.mcpServers));
  const plugins: NativePluginAsset[] = installed?.plugins ? Object.keys(installed.plugins)
    .map(name => ({ name, sourcePath: installedPath, scope: "native-only" })) : await scanNativePlugins(pluginsDir);
  for (const kind of ["commands", "agents"]) plugins.push(...await scanNativePlugins(join(root, kind)));
  return { skills: [...nativeSkills, ...pluginSkills],
    mcps: [...new Map(providers.map(asset => [asset.name, asset])).values()], plugins };
}
