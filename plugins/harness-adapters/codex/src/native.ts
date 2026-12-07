import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HarnessNativeAssets } from "@vortex-of-ai/ai-law-contracts";
import { nativeMcpEntries, scanNativePlugins, scanNativeSkills } from "@vortex-of-ai/ai-tide-core/adapter";

export const codexConfigDir = () => process.env.CODEX_HOME || join(homedir(), ".codex");

const quoted = /"(?:[^"\\]|\\.)*"|'[^']*'/.source;
const key = "(?:" + quoted + "|[A-Za-z0-9_-]+)";
const section = new RegExp("^mcp_servers\\.(" + key + ")(?:\\.(env|http_headers|headers|env_http_headers))?$");
const assignments = new RegExp("^\\s*(" + key + ")\\s*=\\s*(" + quoted + "|\\[[^\\]]*\\]|\\{[^}]*\\}|true|false)\\s*$", "gm");
const inlineBindings = new RegExp("(" + key + ")\\s*=\\s*(" + quoted + ")", "g");
const unquote = (value: string): string => value.startsWith("'") ? value.slice(1, -1) : value.startsWith('"') ? JSON.parse(value) : value;

// MCP configuration uses scalar values, arguments, and string-valued environment/header tables.
function mcpServers(contents: string) {
  const text = contents.replace(new RegExp(quoted + "|#[^\\n]*", "g"), part => part.startsWith("#") ? "" : part);
  const blocks = text.split(/^[ \t]*\[([^\]\r\n]+)\][ \t]*$/gm), servers = new Map<string, Record<string, unknown>>();
  for (let index = 1; index < blocks.length; index += 2) {
    const heading = section.exec(blocks[index].trim());
    if (!heading) continue;
    const name = unquote(heading[1]), config = servers.get(name) ?? {};
    const table = heading[2] === "http_headers" ? "headers" : heading[2];
    const values: Record<string, unknown> = {};
    for (const [, rawKey, rawValue] of blocks[index + 1].matchAll(assignments)) {
      const field = unquote(rawKey), value = rawValue.trim();
      const parsed = value.startsWith("[") ? [...value.matchAll(new RegExp(quoted, "g"))].map(([item]) => unquote(item))
        : value.startsWith("{") ? Object.fromEntries([...value.matchAll(inlineBindings)].map(([, k, v]) => [unquote(k), unquote(v)]))
        : value === "true" ? true : value === "false" ? false : unquote(value);
      values[field === "http_headers" ? "headers" : field] = parsed;
    }
    Object.assign(config, table ? { [table]: values } : values);
    servers.set(name, config);
  }
  return Object.fromEntries(servers);
}

export async function discoverCodexNativeAssets(): Promise<HarnessNativeAssets> {
  const root = codexConfigDir(), file = join(root, "config.toml");
  const [contents, local, common, plugins] = await Promise.all([
    readFile(file, "utf8").catch(error => { if (error.code !== "ENOENT") throw error; return ""; }),
    scanNativeSkills(join(root, "skills")), scanNativeSkills(join(homedir(), ".agents", "skills")),
    Promise.all(["plugins", "rules", "prompts"].map(kind => scanNativePlugins(join(root, kind)))),
  ]);
  return { skills: [...local, ...common], mcps: nativeMcpEntries(file, mcpServers(contents)), plugins: plugins.flat() };
}
