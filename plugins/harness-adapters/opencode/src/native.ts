import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HarnessNativeAssets } from "@vortex-of-ai/ai-law-contracts";
import { readJsonFile } from "@vortex-of-ai/ai-tide-core";
import { nativeMcpEntries, scanNativePlugins, scanNativeSkills } from "@vortex-of-ai/ai-tide-core/adapter";

export const openCodeConfigDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");

function stripJsonc(input: string): string {
  let out = "", inString = false, escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i], next = input[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") { inString = true; out += ch; continue; }
    if (ch === "/" && next === "/") { while (i < input.length && input[i] !== "\n") i++; out += "\n"; continue; }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

async function readOpenCodeConfig(root: string): Promise<{ file: string; config: { mcp?: unknown; plugin?: unknown[] } | null }> {
  const jsonFile = join(root, "opencode.json");
  const json = await readJsonFile<{ mcp?: unknown; plugin?: unknown[] }>(jsonFile).catch(() => null);
  if (json) return { file: jsonFile, config: json };
  const jsoncFile = join(root, "opencode.jsonc");
  try {
    const raw = await readFile(jsoncFile, "utf8");
    return { file: jsoncFile, config: JSON.parse(stripJsonc(raw)) as { mcp?: unknown; plugin?: unknown[] } };
  } catch {
    return { file: jsonFile, config: null };
  }
}

export async function discoverOpenCodeNativeAssets(): Promise<HarnessNativeAssets> {
  const root = openCodeConfigDir();
  const [{ file, config }, local, common] = await Promise.all([readOpenCodeConfig(root),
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
