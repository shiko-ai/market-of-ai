import { homedir } from "node:os";
import { join } from "node:path";
import type { HarnessNativeAssets } from "@vortex-of-ai/ai-law-contracts";
import { readJsonFile } from "@vortex-of-ai/ai-tide-core";
import {
  nativeMcpEntries, scanNativePlugins, scanNativePluginSkills, scanNativeSkills,
} from "@vortex-of-ai/ai-tide-core/adapter";
import { defaultAntigravityConfigDir, defaultAntigravityDataDir, isolatedShikoHome } from "./location.js";

export async function discoverAntigravityNativeAssets(
  config = defaultAntigravityConfigDir(),
  shikoHome?: string,
): Promise<HarnessNativeAssets> {
  const home = homedir(), data = defaultAntigravityDataDir(shikoHome);
  const isolated = Boolean(isolatedShikoHome(shikoHome));
  const native = join(home, ".gemini", "antigravity");
  const roots = [...new Set(isolated ? [config, data] : [native, config, data])];
  const skillRoots = isolated ? roots : [...roots, join(home, ".gemini")];
  const files = [...new Set([join(data, "mcp_config.json"), join(config, "mcp_config.json")])];
  const [local, embedded, providers] = await Promise.all([
    Promise.all(skillRoots.map(root => scanNativeSkills(join(root, "skills")))),
    Promise.all(roots.map(root => scanNativePluginSkills(join(root, "plugins")))),
    Promise.all(files.map(async file => nativeMcpEntries(file, (await readJsonFile<{ mcpServers?: unknown }>(file))?.mcpServers))),
  ]);
  const pluginDirs = isolated
    ? roots.flatMap(root => ["sidecars", "extensions", "plugins"].map(dir => join(root, dir)))
    : [join(config, "sidecars"), join(data, "sidecars"), join(data, "extensions"), join(native, "plugins")];
  const plugins = (await Promise.all([...new Set(pluginDirs)].map(scanNativePlugins))).flat();
  const mcps = providers.flat().map(asset => asset.config.url === undefined && typeof asset.config.serverUrl === "string"
    ? { ...asset, config: { ...asset.config, url: asset.config.serverUrl } } : asset);
  return { skills: [...local.flat(), ...embedded.flat()], mcps: [...new Map(mcps.map(asset => [asset.name, asset])).values()],
    plugins: plugins.filter(asset => !/^shiko-antigravity-bridge(?:\.|$)/i.test(asset.name)) };
}
