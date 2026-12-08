import { createHash } from "node:crypto";
import { chmod, lstat, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  failedPrecondition, isSecretRef,
  type HarnessMcpServer, type HarnessSessionOptions,
} from "@vortex-of-ai/ai-law-contracts";
import { ensureDir, SerialQueue, writeJsonAtomic } from "@vortex-of-ai/ai-tide-core";

interface PreparedFile {
  path: string;
  key: string;
  created: boolean;
  hadMcpServers: boolean;
  previous: Map<string, unknown>;
  written: Map<string, unknown>;
}

interface PreparedConfig {
  refs: number;
  paths: string[];
  files: PreparedFile[];
  wrapperRoot: string;
  servers: NonNullable<HarnessSessionOptions["mcpServers"]>;
}

const prepared = new Map<string, PreparedConfig>();
const queue = new SerialQueue();

function expand(path: string) {
  return resolve(path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
}

function shikoHome() {
  return resolve(process.env.SHIKO_HOME?.trim() || join(homedir(), ".shiko"));
}

function shellQuote(value: string) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

async function exists(path: string) {
  return Boolean(await lstat(path).catch(() => undefined));
}

async function readConfig(file: string) {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw failedPrecondition("Desktop app MCP config must be a JSON object.");
    return parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    if (error instanceof SyntaxError) throw failedPrecondition(`Desktop app MCP config is not valid JSON: ${file}`);
    throw error;
  }
}

function stringEntries(value: Record<string, unknown> | undefined, server: string, kind: "env" | "headers") {
  const result: Record<string, string> = {};
  for (const [name, raw] of Object.entries(value ?? {})) {
    if (isSecretRef(raw)) throw failedPrecondition(`Unresolved SecretRef on desktop MCP server "${server}".`);
    if (typeof raw !== "string") throw failedPrecondition(`Invalid ${kind} value on desktop MCP server "${server}".`);
    result[name] = raw;
  }
  return result;
}

async function wrapperFor(server: Extract<HarnessMcpServer, { transport: "stdio" }>, wrapperRoot: string) {
  const env = stringEntries(server.env, server.name, "env");
  for (const name of Object.keys(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      throw failedPrecondition(`Invalid environment variable name "${name}" on desktop MCP server "${server.name}".`);
  }
  await ensureDir(wrapperRoot);
  const file = join(wrapperRoot, server.name.replace(/[^a-z0-9._-]+/gi, "-") + ".sh");
  const lines = [
    "#!/bin/sh",
    ...(server.cwd ? [`cd ${shellQuote(server.cwd)} || exit 1`] : []),
    ...Object.entries(env).map(([name, value]) => `export ${name}=${shellQuote(value)}`),
    ["exec", shellQuote(server.command), ...(server.args ?? []).map(shellQuote)].join(" "),
  ];
  await writeFile(file, lines.join("\n") + "\n", { mode: 0o700 });
  await chmod(file, 0o700);
  return file;
}

async function configEntry(server: HarnessMcpServer, wrapperRoot: string) {
  if (server.transport === "stdio") {
    const wrap = isAbsolute(server.command) && (server.name.startsWith("shiko-") || /\s/.test(server.command));
    const wrapper = wrap ? await wrapperFor(server, wrapperRoot) : undefined;
    const env = stringEntries(server.env, server.name, "env");
    return {
      type: "stdio",
      command: wrapper ? "/bin/sh" : server.command,
      args: wrapper ? [wrapper] : server.args ?? [],
      ...(server.cwd && !wrapper ? { cwd: server.cwd } : {}),
      ...(!wrapper && Object.keys(env).length ? { env } : {}),
    };
  }
  const headers = stringEntries(server.headers, server.name, "headers");
  return {
    type: server.transport,
    url: server.url,
    ...(Object.keys(headers).length ? { headers } : {}),
  };
}

async function targetFiles(paths: string[]) {
  const existing: string[] = [];
  for (const path of paths) if (await exists(path)) existing.push(path);
  return existing.length ? existing : [paths[0]];
}

async function mergeServers(
  file: PreparedFile,
  servers: NonNullable<HarnessSessionOptions["mcpServers"]>,
  wrapperRoot: string,
) {
  const config = await readConfig(file.path);
  const existing = config[file.key];
  const table = existing && typeof existing === "object" && !Array.isArray(existing)
    ? { ...(existing as Record<string, unknown>) } : {};
  for (const server of servers) {
    const name = server.name.trim();
    if (!name) continue;
    const occupied = Object.hasOwn(table, name) && !file.written.has(name);
    if (!file.previous.has(name)) file.previous.set(name, table[name]);
    if (occupied && !name.startsWith("shiko-"))
      throw failedPrecondition(`Desktop app already defines an MCP server named "${name}".`,
        { code: "MCP_NAME_CONFLICT", server: name });
    const entry = await configEntry(server, wrapperRoot);
    table[name] = entry;
    file.written.set(name, entry);
  }
  config[file.key] = table;
  await writeJsonAtomic(file.path, config);
}

export function prepareDesktopMcpConfig(
  profile: { targetId: string; mcpConfigPaths?: string[]; mcpConfigKey?: string },
  servers: HarnessSessionOptions["mcpServers"],
): Promise<{ cleanup: () => Promise<void> }> {
  return queue.run(() => prepareQueued(profile, servers ?? []));
}

async function prepareQueued(
  profile: { targetId: string; mcpConfigPaths?: string[]; mcpConfigKey?: string },
  servers: NonNullable<HarnessSessionOptions["mcpServers"]>,
): Promise<{ cleanup: () => Promise<void> }> {
  if (!profile.mcpConfigPaths?.length) return { cleanup: async () => {} };
  const mcpKey = profile.mcpConfigKey?.trim() || "mcpServers";
  const paths = [...new Set(profile.mcpConfigPaths.map(expand))];
  const memberKeys = servers.flatMap(server => {
    const keyFile = server.transport === "stdio" ? server.env?.SHIKO_MEMBER_KEY_FILE : undefined;
    return typeof keyFile === "string" ? [keyFile] : [];
  });
  const key = JSON.stringify([profile.targetId, mcpKey, paths, memberKeys]);
  const current = prepared.get(key);
  if (current && isDeepStrictEqual(current.servers, servers)) {
    current.refs += 1;
    return configLease(key);
  }
  if ([...prepared.values()].some(entry => entry.paths.some(path => paths.includes(path)))) {
    throw failedPrecondition("The desktop app MCP config is already bound to another session.", {
      code: "DESKTOP_MCP_BINDING_CONFLICT",
    });
  }
  const scope = createHash("sha256").update(key).digest("hex").slice(0, 16);
  const wrapperRoot = join(shikoHome(), "runtime", "desktop-mcp", `${profile.targetId}-${scope}`);
  const files: PreparedFile[] = [];
  for (const path of servers.length ? await targetFiles(paths) : []) {
    await ensureDir(dirname(path));
    const created = !(await exists(path));
    const config = created ? {} : await readConfig(path);
    files.push({ path, key: mcpKey, created, hadMcpServers: Object.hasOwn(config, mcpKey),
      previous: new Map(), written: new Map() });
  }
  prepared.set(key, { refs: 1, paths, files, wrapperRoot, servers });
  try {
    for (const file of files) await mergeServers(file, servers, wrapperRoot);
  } catch (error) {
    prepared.delete(key);
    await Promise.all(files.map((file) => restore(file))).catch(() => undefined);
    await rm(wrapperRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return configLease(key);
}

function configLease(key: string) {
  let cleaning: Promise<void> | undefined;
  return { cleanup: () => cleaning ??= queue.run(() => release(key)) };
}

async function release(key: string) {
  const entry = prepared.get(key);
  if (!entry) return;
  entry.refs -= 1;
  if (entry.refs > 0) return;
  prepared.delete(key);
  try {
    await Promise.all(entry.files.map((file) => restore(file)));
  } finally {
    if (entry.files.length) await rm(entry.wrapperRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function restore(file: PreparedFile) {
  if (!(await exists(file.path))) return;
  const config = await readConfig(file.path);
  const existing = config[file.key];
  const table = existing && typeof existing === "object" && !Array.isArray(existing)
    ? { ...(existing as Record<string, unknown>) } : {};
  for (const [name, written] of file.written) {
    if (!isDeepStrictEqual(table[name], written)) continue;
    const previous = file.previous.get(name);
    if (previous === undefined) delete table[name];
    else table[name] = previous;
  }
  if (file.hadMcpServers || Object.keys(table).length) config[file.key] = table;
  else delete config[file.key];
  if (file.created && Object.keys(config).length === 0) {
    await rm(file.path, { force: true });
    return;
  }
  await writeJsonAtomic(file.path, config);
}
