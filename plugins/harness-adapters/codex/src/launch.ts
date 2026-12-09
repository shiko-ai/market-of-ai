import { randomBytes } from "node:crypto";
import { lstat, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  failedPrecondition,
  invalidArgument,
  isSecretRef,
  notSupported,
  type HarnessEnvironmentSpec,
  type HarnessMcpServer,
  type HarnessSessionOptions,
  type HarnessSkillMaterial,
} from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, ensureDir } from "@vortex-of-ai/ai-tide-core";

export async function syncCodexSkills(codexHome: string, skills: HarnessSkillMaterial[] | undefined, replaceLinks = true): Promise<string[]> {
  if (!skills?.length) return [];
  const skillsDir = await ensureDir(join(codexHome, "skills"));
  const linked: string[] = [];
  for (const skill of skills) {
    if (!skill.name || /[\\/]|^\.\.?$/.test(skill.name)) {
      throw invalidArgument("Codex received an invalid Skill name.");
    }
    const linkPath = join(skillsDir, skill.name);
    const existing = await lstat(linkPath).catch(() => undefined);
    if (existing?.isSymbolicLink() && replaceLinks) await rm(linkPath, { force: true });
    else if (existing) continue;
    await symlink(resolve(skill.dirPath), linkPath);
    linked.push(linkPath);
  }
  return linked;
}

export async function mountAssessmentSkills(workspace: string, skills: HarnessSkillMaterial[]): Promise<string[]> {
  const scope = join(workspace, ".agents");
  for (const path of [scope, join(scope, "skills")]) {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info && !info.isDirectory()) throw failedPrecondition("Assessment skills require a local workspace directory.");
  }
  return syncCodexSkills(scope, skills, false);
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export interface CodexMcpPayload {
  config: Record<string, unknown>;
  env: Record<string, string>;
}

export function buildCodexMcp(servers: HarnessMcpServer[] | undefined): CodexMcpPayload | null {
  if (!servers || servers.length === 0) return null;
  const mcpServers: Record<string, Record<string, unknown>> = Object.create(null);
  const env: Record<string, string> = {};
  const prefix = `VORTEX_CODEX_MCP_${randomBytes(6).toString("hex")}_`;
  let counter = 0;
  const nextVar = () => `${prefix}${counter++}`;

  for (const server of servers) {
    const name = server.name.trim();
    if (!name || /[\u0000-\u001f\u007f]/.test(name)) {
      throw invalidArgument(`Invalid Codex MCP server name: "${server.name}"`);
    }
    if (Object.prototype.hasOwnProperty.call(mcpServers, name)) {
      throw invalidArgument(`Duplicate Codex MCP server name: "${name}"`);
    }

    if (server.transport === "stdio") {
      if (!server.command.trim()) {
        throw invalidArgument(`Codex stdio MCP server "${name}" requires a command.`);
      }
      const entry: Record<string, unknown> = { command: server.command };
      if (server.args?.length) entry.args = [...server.args];
      if (server.cwd?.trim()) entry.cwd = resolve(server.cwd);
      if (server.env && Object.keys(server.env).length > 0) {
        const resolvedEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(server.env)) {
          if (isSecretRef(v)) {
            throw failedPrecondition(`Unresolved SecretRef "${k}" on Codex MCP server "${name}".`);
          }
          resolvedEnv[k] = v;
        }
        entry.env = resolvedEnv;
      }
      mcpServers[name] = entry;
      continue;
    }

    if (server.transport === "sse") {
      throw notSupported(`Codex app-server does not support SSE MCP server "${name}".`);
    }

    let url: URL;
    try {
      url = new URL(server.url);
    } catch {
      throw invalidArgument(`Invalid URL for Codex MCP server "${name}".`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw invalidArgument(`Codex MCP server "${name}" must use http or https.`);
    }

    const entry: Record<string, unknown> = { url: server.url };
    const envHeaders: Record<string, string> = {};
    for (const [rawKey, rawValue] of Object.entries(server.headers ?? {})) {
      if (isSecretRef(rawValue)) {
        throw failedPrecondition(`Unresolved SecretRef header "${rawKey}" on Codex MCP server "${name}".`);
      }
      const value = rawValue;
      const header = rawKey.trim();
      if (!HEADER_NAME.test(header)) {
        throw invalidArgument(`Invalid HTTP header "${rawKey}" on MCP server "${name}".`);
      }
      const bearer =
        header.toLowerCase() === "authorization" ? /^Bearer[ \t]+(.+)$/i.exec(value) : null;
      if (bearer?.[1]?.trim()) {
        const envName = nextVar();
        env[envName] = bearer[1].trim();
        entry.bearer_token_env_var = envName;
      } else {
        const envName = nextVar();
        env[envName] = value;
        envHeaders[header] = envName;
      }
    }
    if (Object.keys(envHeaders).length > 0) entry.env_http_headers = envHeaders;
    mcpServers[name] = entry;
  }

  return { config: { mcp_servers: mcpServers }, env };
}

// CLI assessment overrides and the thread start must agree on the selected servers.
function tomlInline(value: unknown): string {
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(tomlInline).join(",") + "]";
  const entries = Object.entries(value as Record<string, unknown>);
  return "{" + entries.map(([key, entry]) => JSON.stringify(key) + "=" + tomlInline(entry)).join(",") + "}";
}
export function codexMcpOverride(mcp: CodexMcpPayload | null) {
  return "mcp_servers=" + tomlInline(mcp?.config.mcp_servers ?? {});
}

export function hasOuterWriteBoundary(env?: HarnessEnvironmentSpec["env"]): boolean {
  return Boolean(env?.SHIKO_SANDBOX_EXEC && env.SHIKO_SANDBOX_WRITE_BOUNDARY === "1");
}

export function buildCodexEnv(options: HarnessSessionOptions, extraEnv: Record<string, string> = {}): Record<string, string> {
  const overrides: Record<string, string | undefined> = { ...options.environment?.env, ...extraEnv };
  const codexHome = options.environment?.configDir ?? options.environment?.homeDir;
  if (codexHome) {
    overrides.CODEX_HOME = resolve(codexHome);
    overrides.CODEX_SQLITE_HOME = resolve(options.environment?.dataDir ?? codexHome);
  }
  if (!overrides.TMPDIR && options.environment?.tempDir) {
    overrides.TMPDIR = resolve(options.environment.tempDir);
  }
  if (options.modelEndpoint?.apiKey) {
    overrides.SHIKO_GATEWAY_API_KEY = options.modelEndpoint.apiKey;
  }
  return buildIsolatedEnv(process.env, overrides);
}
