import { chmod, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  failedPrecondition,
  invalidArgument,
  isSecretRef,
  type HarnessMcpServer,
  type HarnessSessionOptions,
  type HarnessSkillMaterial,
} from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, ensureDir, isPathWithin } from "@vortex-of-ai/ai-tide-core";

const CLAUDE_SESSION_TMP_ROOT = join(tmpdir(), "shiko-claude-sessions");
const STALE_UNOWNED_MS = 24 * 60 * 60 * 1000;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function sweepStaleSessionDirs(root: string): Promise<void> {
  const entries = await readdir(root).catch(() => []);
  const now = Date.now();
  for (const name of entries) {
    if (!name.startsWith("shiko-claude-")) continue;
    const match = /^shiko-claude-(\d+)-/.exec(name);
    const full = join(root, name);
    if (match) {
      const pid = Number.parseInt(match[1], 10);
      if (pid !== process.pid && !isPidAlive(pid)) {
        await rm(full, { recursive: true, force: true }).catch(() => undefined);
      }
      continue;
    }
    const info = await stat(full).catch(() => null);
    if (info && now - info.mtimeMs > STALE_UNOWNED_MS) {
      await rm(full, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function buildClaudeMcpConfig(servers: HarnessMcpServer[] | undefined): {
  config: Record<string, unknown>;
  allowedTools: string[];
} | null {
  if (!servers?.length) return null;
  const mcpServers: Record<string, unknown> = Object.create(null);
  const allowedTools: string[] = [];

  for (const server of servers) {
    const name = server.name.trim();
    if (!name || /[\u0000-\u001f\u007f]/.test(name)) {
      throw invalidArgument(`Invalid Claude MCP server name: "${server.name}"`);
    }
    if (Object.prototype.hasOwnProperty.call(mcpServers, name)) {
      throw invalidArgument(`Duplicate Claude MCP server name: "${name}"`);
    }
    allowedTools.push(`mcp__${name}__*`);

    if (server.transport === "stdio") {
      if (!server.command.trim()) {
        throw invalidArgument(`Claude stdio MCP server "${name}" requires a command.`);
      }
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(server.env ?? {})) {
        if (isSecretRef(v)) {
          throw failedPrecondition(`Unresolved SecretRef "${k}" on Claude MCP server "${name}".`);
        }
        env[k] = v;
      }
      mcpServers[name] = {
        command: server.command,
        args: [...(server.args ?? [])],
        ...(server.cwd?.trim() ? { cwd: resolve(server.cwd) } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
      };
    } else {
      let url: URL;
      try {
        url = new URL(server.url);
      } catch {
        throw invalidArgument(`Invalid URL for Claude MCP server "${name}".`);
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw invalidArgument(`Claude MCP server "${name}" must use http or https.`);
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(server.headers ?? {})) {
        if (isSecretRef(v)) {
          throw failedPrecondition(`Unresolved SecretRef header "${k}" on Claude MCP server "${name}".`);
        }
        headers[k] = v;
      }
      mcpServers[name] = {
        type: server.transport,
        url: server.url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };
    }
  }
  return { config: { mcpServers }, allowedTools };
}

export async function prepareSessionArtifacts(
  options: HarnessSessionOptions,
): Promise<{
  tempDir: string;
  mcpConfigPath?: string;
  allowedTools: string[];
  systemPromptPath?: string;
  pluginDir?: string;
}> {
  // Always keep session temp files under private OS tmpdir (never under workspace .shiko/).
  const baseTmp = await ensureDir(CLAUDE_SESSION_TMP_ROOT);
  await chmod(baseTmp, 0o700).catch(() => undefined);
  await sweepStaleSessionDirs(baseTmp);
  const tempDir = await mkdtemp(join(baseTmp, `shiko-claude-${process.pid}-`));
  await chmod(tempDir, 0o700).catch(() => undefined);
  try {
    let mcpConfigPath: string | undefined;
    let allowedTools: string[] = [];
    const mcp = buildClaudeMcpConfig(options.mcpServers);
    if (mcp) {
      mcpConfigPath = join(tempDir, "mcp.json");
      await writeFile(mcpConfigPath, JSON.stringify(mcp.config, null, 2) + "\n", { mode: 0o600 });
      allowedTools = mcp.allowedTools;
    }

    let systemPromptPath: string | undefined;
    if (options.systemPrompt?.trim()) {
      systemPromptPath = join(tempDir, "system-prompt.md");
      await writeFile(systemPromptPath, options.systemPrompt, { mode: 0o600 });
    }

    let pluginDir: string | undefined;
    if (options.skills?.length) {
      pluginDir = join(tempDir, "skills-plugin");
      const metaDir = await ensureDir(join(pluginDir, ".claude-plugin"));
      await writeFile(
        join(metaDir, "plugin.json"),
        JSON.stringify({ name: "shiko-frozen-skills", version: "1.0.0" }) + "\n",
        { mode: 0o600 },
      );
      const skillsRoot = await ensureDir(join(pluginDir, "skills"));
      for (const skill of options.skills as HarnessSkillMaterial[]) {
        await symlink(resolve(skill.dirPath), join(skillsRoot, skill.name));
      }
    }

    return { tempDir, mcpConfigPath, allowedTools, systemPromptPath, pluginDir };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export function buildClaudeEnv(options: HarnessSessionOptions): Record<string, string> {
  const overrides: Record<string, string | undefined> = { ...options.environment?.env };
  const configDir = options.environment?.configDir ?? options.environment?.homeDir;
  if (configDir) overrides.CLAUDE_CONFIG_DIR = resolve(configDir);
  if (options.modelEndpoint?.apiKey) overrides.ANTHROPIC_API_KEY = options.modelEndpoint.apiKey;
  if (options.modelEndpoint?.baseUrl) overrides.ANTHROPIC_BASE_URL = options.modelEndpoint.baseUrl;
  return buildIsolatedEnv(process.env, overrides);
}

export function appendExtraDirArgs(args: string[], cwd: string, extraDirs: string[] | undefined): void {
  if (!extraDirs?.length) return;
  const resolvedCwd = resolve(cwd);
  const seen = new Set<string>();
  for (const raw of extraDirs) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const dir = resolve(resolvedCwd, raw);
    if (isPathWithin(resolvedCwd, dir) || seen.has(dir)) continue;
    seen.add(dir);
    args.push("--add-dir", dir);
  }
}
