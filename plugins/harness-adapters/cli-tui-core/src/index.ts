import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { busy, failedPrecondition, notSupported, type HarnessTuiPrepareOptions } from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, isPathWithin } from "@vortex-of-ai/ai-tide-core";
import { createTuiTempDir, resolveMcpPairs } from "@vortex-of-ai/ai-tide-core/adapter";

type StdioServer = { type: "stdio"; command: string; args: string[]; cwd: string; env: Record<string, string> };
type RemoteServer = { type: "http" | "sse"; url: string; headers: Record<string, string> };
type McpServers = Record<string, StdioServer | RemoteServer>;
type Config = Record<string, unknown>;
type ConfigFormat = { parse: (input: string) => unknown; stringify: (config: Config) => string };
const activeFiles = new Set<string>();

export function tuiMcpUnsupported() {
  return notSupported("This CLI cannot load the supplied MCP configuration in an isolated terminal session.", {
    code: "TUI_MCP_UNSUPPORTED",
  });
}

export function tuiMcpServers({ options }: HarnessTuiPrepareOptions): McpServers {
  return Object.fromEntries((options.mcpServers ?? []).map(server => [
    server.name,
    server.transport === "stdio" ? {
      type: "stdio", command: server.command, args: server.args ?? [],
      cwd: resolve(options.cwd, server.cwd ?? "."), env: resolveMcpPairs(server.env),
    } : {
      type: server.transport === "sse" ? "sse" : "http", url: server.url, headers: resolveMcpPairs(server.headers),
    },
  ]));
}

export function geminiMcpServers(servers: McpServers): Config {
  return Object.fromEntries(Object.entries(servers).map(([name, server]) => {
    if (server.type === "stdio") {
      const { type, ...stdio } = server;
      return [name, stdio];
    }
    return [name, { [server.type === "http" ? "httpUrl" : "url"]: server.url, headers: server.headers }];
  }));
}

const stdioWorkdir = [
  'const [cwd, command, ...args] = process.argv.slice(1);',
  'const child = require("node:child_process").spawn(command, args, { cwd, stdio: "inherit" });',
  'child.on("error", error => { console.error(error.message); process.exitCode = 1; });',
  'child.on("exit", (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });',
  'for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));',
].join("\n");

export function mcpStdioWithWorkdir(server: StdioServer, sessionCwd: string) {
  if (server.cwd === resolve(sessionCwd)) return server;
  return {
    ...server,
    command: process.execPath,
    args: ["-e", stdioWorkdir, "--", server.cwd, server.command, ...server.args],
    env: { ...server.env, ...(process.versions.electron && { ELECTRON_RUN_AS_NODE: "1" }) },
  };
}

export async function prepareTuiMcpFile(
  prepareOptions: HarnessTuiPrepareOptions,
  format: (servers: McpServers) => Config = mcpServers => ({ mcpServers }),
) {
  if (!prepareOptions.options.mcpServers?.length) return;
  const contents = JSON.stringify(format(tuiMcpServers(prepareOptions)));
  const root = prepareOptions.sandboxTempRoot ?? prepareOptions.options.environment?.tempDir;
  const { dir, cleanup } = await createTuiTempDir(root ? await ensureDir(root) : undefined);
  try {
    const file = join(dir, "mcp.json");
    await writeFile(file, contents, { flag: "wx", mode: 0o600 });
    return { file, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function jsonObject(value: unknown): Config {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw failedPrecondition("The terminal profile configuration must be an object.");
  return value as Config;
}

export async function prepareTuiMcpProfile(
  prepareOptions: HarnessTuiPrepareOptions,
  file: string,
  key = "mcpServers",
  extraProfile?: string,
  format: (servers: McpServers) => Config | Config[] = servers => servers,
  codec: "json" | "toml" | "yaml" = "json",
) {
  const { options } = prepareOptions;
  if (!options.mcpServers?.length) return;
  const environment = options.environment;
  const profile = [environment?.accountDir, environment?.homeDir, environment?.configDir,
    environment?.dataDir, environment?.env?.HOME, extraProfile].find(path =>
      path && resolve(path) !== homedir() && isPathWithin(path, file));
  const servers = format(tuiMcpServers(prepareOptions));
  const configFormat = codec === "toml" ? await import("smol-toml") : codec === "yaml" ? await import("yaml") : JSON;
  return overlayTuiProfileConfig(file, profile, config => {
    const previous = config[key];
    if (Array.isArray(servers)) {
      if (previous !== undefined && !Array.isArray(previous)) throw failedPrecondition(`Expected an array at ${key}.`);
      const names = new Set(servers.map(server => server.name));
      return { [key]: [...(previous ?? []).filter(server => !names.has(jsonObject(server).name)), ...servers] };
    }
    return { [key]: { ...(previous === undefined ? {} : jsonObject(previous)), ...servers } };
  }, configFormat);
}

async function replaceConfig(file: string, text: string, mode = 0o600) {
  const temp = join(dirname(file), `.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, text, { flag: "wx", mode });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

/** Temporarily overlay one config inside an explicitly selected identity profile. */
async function overlayTuiProfileConfig(
  file: string,
  profile: string | undefined,
  configure: (config: Config) => Config,
  codec: ConfigFormat,
) {
  if (!profile || !isPathWithin(profile, file)) throw tuiMcpUnsupported();
  const scope = await realpath(await ensureDir(profile));
  if (scope === await realpath(homedir()).catch(() => resolve(homedir()))) throw tuiMcpUnsupported();
  const parent = await realpath(await ensureDir(dirname(file)));
  if (!isPathWithin(scope, parent)) throw tuiMcpUnsupported();
  const target = join(parent, basename(file));
  if (activeFiles.has(target)) throw busy("The terminal profile configuration is already in use.");
  activeFiles.add(target);
  let original: Config | undefined;
  let originalText: string | undefined, originalMode: number | undefined;
  let written: string, fields: string[];
  try {
    const stat = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (stat) {
      if (!stat.isFile()) throw failedPrecondition("The terminal profile configuration must be a regular file.");
      originalMode = stat.mode & 0o777;
      originalText = await readFile(target, "utf8");
      original = originalText.trim() ? jsonObject(codec.parse(originalText)) : {};
    }
    const changes = configure({ ...original });
    fields = Object.keys(changes);
    written = codec.stringify({ ...original, ...changes });
    await replaceConfig(target, written);
  } catch (error) {
    activeFiles.delete(target);
    throw error;
  }
  let restored: Promise<void> | undefined;
  return () => restored ??= (async () => {
    try {
      const text = await readFile(target, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (text === undefined || text === written) {
        if (originalText !== undefined) await replaceConfig(target, originalText, originalMode);
        else await rm(target, { force: true });
        return;
      }
      let current: Config;
      try { current = text.trim() ? jsonObject(codec.parse(text)) : {}; }
      catch (error) {
        if (originalText !== undefined) await replaceConfig(target, originalText, originalMode);
        else await rm(target, { force: true });
        throw error;
      }
      for (const key of fields) {
        if (original && Object.hasOwn(original, key)) current[key] = original[key];
        else delete current[key];
      }
      if (original || Object.keys(current).length) await replaceConfig(target, codec.stringify(current), originalMode);
      else await rm(target, { force: true });
    } finally {
      activeFiles.delete(target);
    }
  })();
}
