import { randomUUID } from "node:crypto";
import { lstat, readFile, readlink, rename, rm, stat, symlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { conflict, notSupported, type HarnessMcpServer, type HarnessSessionOptions, type HarnessTuiPrepareOptions,
  type HarnessTuiPreparedLaunch } from "@vortex-of-ai/ai-law-contracts";
import { readSkill } from "@vortex-of-ai/ai-scroll-spec";
import { ensureDir, SerialQueue } from "@vortex-of-ai/ai-tide-core";
import { composeTuiCleanups, prepareStandardCliTuiLaunch, resolveMcpPairs } from "@vortex-of-ai/ai-tide-core/adapter";

const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
};

const codexHostMarkers = {
  "shiko-group-chat": "# BEGIN SHIKO-GROUP-CHAT",
  "shiko-secretary": "# BEGIN SHIKO-SECRETARY",
} as const;

const tomlKey = (name: string) => /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
type TomlValue = string | boolean | string[] | { [key: string]: TomlValue };
const tomlValue = (value: TomlValue): string => typeof value !== "object" || Array.isArray(value)
  ? JSON.stringify(value)
  : "{ " + Object.entries(value).map(([key, item]) => tomlKey(key) + " = " + tomlValue(item)).join(", ") + " }";

async function configureCodexMcp(args: string[], codexHome: string, options: HarnessSessionOptions, env: Record<string, string>) {
  const config = await readFile(join(codexHome, "config.toml"), "utf8").catch(missing) ?? "";
  const overrideStart = args.length;
  const quotedServers: Record<string, TomlValue> = Object.create(null);
  const injected = new Set<string>();
  const inject = (key: string, value: string) => {
    env[key] = value;
    injected.add(key);
    return key;
  };
  const put = (key: string, value: TomlValue) => args.push("-c", key + "=" + tomlValue(value));
  const serverOverrides = (name: string, fields: Record<string, TomlValue>) => {
    // Codex splits override paths on dots. Quote non-bare names inside a TOML value instead.
    if (tomlKey(name) !== name) quotedServers[name] = fields;
    else for (const [key, value] of Object.entries(fields)) put("mcp_servers." + name + "." + key, value);
  };
  const stdio = (server: Extract<HarnessMcpServer, { transport: "stdio" }>) => serverOverrides(server.name, {
    command: server.command, args: server.args ?? [], ...(server.cwd ? { cwd: resolve(server.cwd) } : {}),
    env_vars: Object.entries(resolveMcpPairs(server.env)).map(([key, value]) => inject(key, value)), enabled: true,
  });
  for (const [name, marker] of Object.entries(codexHostMarkers)) {
    const prefix = "mcp_servers." + name + ".";
    const server = options.mcpServers?.find((item): item is Extract<HarnessMcpServer, { transport: "stdio" }> =>
      item.name === name && item.transport === "stdio" && basename(item.args?.[0] ?? "") === "host-mcp.mjs");
    if (!server) {
      if (config.split(/\r?\n/).includes(marker)) args.push("-c", prefix + "enabled=false");
      continue;
    }
    stdio(server);
  }
  let nextHeader = 0;
  for (const server of options.mcpServers ?? []) {
    if (Object.hasOwn(codexHostMarkers, server.name)) continue;
    if (server.transport === "stdio") {
      stdio(server);
      continue;
    }
    if (server.transport === "sse") throw notSupported(`Codex does not support SSE MCP server "${server.name}".`);
    const fields: Record<string, TomlValue> = { url: server.url, enabled: true };
    const headers: Record<string, string> = Object.create(null);
    for (const [header, value] of Object.entries(resolveMcpPairs(server.headers))) {
      const token = header.toLowerCase() === "authorization" ? /^Bearer[ \t]+(.+)$/i.exec(value)?.[1]?.trim() : undefined;
      const key = inject("VORTEX_CODEX_MCP_" + nextHeader++, token || value);
      if (token) fields.bearer_token_env_var = key;
      else headers[header] = key;
    }
    if (Object.keys(headers).length) fields.env_http_headers = headers;
    serverOverrides(server.name, fields);
  }
  if (Object.keys(quotedServers).length) args.splice(overrideStart, 0, "-c", "mcp_servers=" + tomlValue(quotedServers));
  if (injected.size) put("shell_environment_policy.exclude", [...injected]);
}

const skillLinkWrites = new SerialQueue();
const skillLinks = new Map<string, { original?: string; active: Map<string, number> }>();

function linkTarget(link: string) {
  return readlink(link).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EINVAL") missing(error);
  });
}

async function replaceSkillLink(link: string, target: string) {
  const temporary = link + "." + randomUUID();
  await symlink(target, temporary);
  try { await rename(temporary, link); }
  finally { await rm(temporary, { force: true }); }
}

async function mountCodexSkills(home: string, skills: HarnessSessionOptions["skills"], unlink: (() => Promise<void>)[]) {
  if (!skills?.length) return;
  const directory = await ensureDir(join(home, "skills"));
  await skillLinkWrites.run(async () => {
    for (const skill of skills) {
      const link = join(directory, skill.name), path = resolve(skill.dirPath);
      const existing = await lstat(link).catch(missing);
      const previous = await linkTarget(link);
      const linked = previous && resolve(directory, previous);
      const duplicate = () => conflict(`Codex Skill "${skill.name}" is already mounted with different material.`,
        { code: "SKILL_MOUNT_CONFLICT", skill: skill.name });
      if (existing && !existing.isSymbolicLink()) throw duplicate();
      const mounts = skillLinks.get(link) ?? { active: new Map<string, number>(),
        original: linked && await stat(linked).catch(missing) ? previous : undefined };
      if (linked && linked !== path && await stat(linked).catch(missing)) {
        const mounted = await readSkill(linked, skill.name).catch(() => { throw duplicate(); });
        if (mounted.digest !== (await readSkill(path, skill.name)).digest) throw duplicate();
      }
      const users = mounts.active.get(path) ?? 0;
      if (previous !== path) await replaceSkillLink(link, path);
      mounts.active.set(path, users + 1);
      skillLinks.set(link, mounts);
      unlink.push(() => skillLinkWrites.run(async () => {
        const users = mounts.active.get(path)!;
        if (users > 1) {
          mounts.active.set(path, users - 1);
          return;
        }
        mounts.active.delete(path);
        if (!mounts.active.size) skillLinks.delete(link);
        if (await linkTarget(link) !== path) return;
        // Hand the link back to a surviving launch before this launch releases its freeze.
        const replacement = Array.from(mounts.active.keys()).at(-1) ?? mounts.original;
        if (replacement && await stat(resolve(directory, replacement)).catch(missing)) await replaceSkillLink(link, replacement);
        else await rm(link, { force: true });
      }));
    }
  });
}

export async function prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions): Promise<HarnessTuiPreparedLaunch> {
  const { options, outerWriteBoundary } = prepareOptions;
  const spec = options.environment;
  const prepared = await prepareStandardCliTuiLaunch({ prepareOptions });
  const { args, env, nativeSessionId } = prepared;
  const cwd = resolve(options.cwd);
  const explicitHome = spec?.configDir ?? spec?.homeDir ?? env.CODEX_HOME;
  const codexHome = resolve(explicitHome ?? join(env.HOME, ".codex"));
  if (nativeSessionId) args.push("resume", nativeSessionId);
  args.push("-C", cwd);
  const permissionMode = options.omitTools ? undefined : options.permissionMode;
  const modes = { inherit: undefined, "read-only": "read-only", edits: "workspace-write", "full-access": "danger-full-access" };
  const sandbox = outerWriteBoundary ? "danger-full-access" : modes[permissionMode ?? "inherit"];
  if (!options.omitTools && sandbox) args.push("-c", "sandbox_mode=" + JSON.stringify(sandbox));
  if (permissionMode === "read-only" || permissionMode === "full-access") args.push("-c", 'approval_policy="never"');
  if (options.model) args.push("-m", options.model);
  if (explicitHome) {
    env.CODEX_HOME = codexHome;
    env.CODEX_SQLITE_HOME = resolve(spec?.dataDir ?? env.CODEX_SQLITE_HOME ?? codexHome);
    args.push("-c", 'cli_auth_credentials_store="file"', "-c", "sqlite_home=" + JSON.stringify(env.CODEX_SQLITE_HOME));
  }
  if (options.reasoningEffort) args.push("-c", "model_reasoning_effort=" + JSON.stringify(options.reasoningEffort));
  if (options.modelEndpoint) {
    env.SHIKO_GATEWAY_API_KEY = options.modelEndpoint.apiKey;
    args.push("-c", 'model_provider="shiko_gateway"', "-c", 'model_providers.shiko_gateway.name="ShikoGateway"',
      "-c", "model_providers.shiko_gateway.base_url=" + JSON.stringify(options.modelEndpoint.baseUrl),
      "-c", 'model_providers.shiko_gateway.wire_api="responses"', "-c", 'model_providers.shiko_gateway.env_key="SHIKO_GATEWAY_API_KEY"');
  }
  await configureCodexMcp(args, codexHome, options, env);
  for (const dir of new Set(options.extraDirs?.map(path => resolve(cwd, path)))) args.push("--add-dir", dir);

  const cleanups: (() => Promise<void>)[] = [];
  try {
    await mountCodexSkills(codexHome, options.skills, cleanups);
    return { ...prepared, cleanup: composeTuiCleanups(cleanups) };
  } catch (error) {
    await composeTuiCleanups(cleanups)?.().catch(() => {});
    throw error;
  }
}
