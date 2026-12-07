import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  failedPrecondition,
  invalidArgument,
  isSecretRef,
  type HarnessMcpServer,
  type HarnessSessionOptions,
  type HarnessSkillMaterial,
} from "@vortex-of-ai/ai-law-contracts";
import { buildIsolatedEnv, ensureDir, isPathWithin } from "@vortex-of-ai/ai-tide-core";
import { gatewayBaseUrl } from "@vortex-of-ai/ai-tide-core/adapter";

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
  settingsPath?: string;
  systemPromptPath?: string;
  pluginDir?: string;
}> {
  const { SHIKO_SANDBOX_TMP_ROOT: managedRoot, TMPDIR } = options.environment?.env ?? {};
  if (managedRoot && (!TMPDIR || !(await lstat(managedRoot)).isDirectory() ||
    await realpath(managedRoot) !== managedRoot || await realpath(TMPDIR) !== managedRoot))
    throw failedPrecondition("Claude session materials require the workspace temporary directory.");
  const baseTmp = join(managedRoot ?? tmpdir(), "shiko-claude-sessions");
  if (managedRoot) {
    await mkdir(baseTmp, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    if (!(await lstat(baseTmp)).isDirectory() || await realpath(baseTmp) !== baseTmp)
      throw failedPrecondition("Claude session materials cannot use a linked directory.");
  } else {
    await ensureDir(baseTmp);
    await chmod(baseTmp, 0o700).catch(() => undefined);
    await sweepStaleSessionDirs(baseTmp);
  }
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

    let settingsPath: string | undefined;
    if (options.modelEndpoint) {
      const env: Record<string, string> = {};
      if (options.modelEndpoint.baseUrl) env.ANTHROPIC_BASE_URL = gatewayBaseUrl(options.modelEndpoint.baseUrl, false);
      if (options.modelEndpoint.apiKey) env.ANTHROPIC_AUTH_TOKEN = "";
      if (Object.keys(env).length > 0) {
        settingsPath = join(tempDir, "settings.json");
        await writeFile(settingsPath, JSON.stringify({ env }, null, 2) + "\n", { mode: 0o600 });
      }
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
        if (!skill.name || /[\\/]|^\.\.?$/.test(skill.name)) {
          throw invalidArgument("Claude Code received an invalid Skill name.");
        }
        await symlink(resolve(skill.dirPath), join(skillsRoot, skill.name));
      }
    }

    return { tempDir, mcpConfigPath, allowedTools, settingsPath, systemPromptPath, pluginDir };
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export function buildClaudeEnv(options: HarnessSessionOptions): Record<string, string> {
  const overrides: Record<string, string | undefined> = { ...options.environment?.env };
  const configDir = options.environment?.configDir ?? options.environment?.homeDir;
  if (configDir) overrides.CLAUDE_CONFIG_DIR = resolve(configDir);
  if (!overrides.TMPDIR && options.environment?.tempDir) overrides.TMPDIR = resolve(options.environment.tempDir);
  if (overrides.TMPDIR && overrides.TMPDIR === overrides.TMP && overrides.TMPDIR === overrides.TEMP)
    overrides.CLAUDE_CODE_TMPDIR = overrides.TMPDIR;
  if (options.modelEndpoint?.baseUrl) {
    overrides.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = "1";
    overrides.ANTHROPIC_BASE_URL = gatewayBaseUrl(options.modelEndpoint.baseUrl, false);
    // The host marker covers settings files. Provider switches in the launch environment still take precedence.
    for (const providerSwitch of [
      "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
    ]) {
      overrides[providerSwitch] = undefined;
    }
  }
  if (options.modelEndpoint?.apiKey) {
    overrides.ANTHROPIC_API_KEY = options.modelEndpoint.apiKey;
    overrides.ANTHROPIC_AUTH_TOKEN = undefined;
    overrides.CLAUDE_CODE_OAUTH_TOKEN = undefined;
  }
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

const USER_VALID_PERMISSION_MODES = new Set([
  "default",
  "manual",
  "acceptEdits",
  "plan",
  "dontAsk",
  "auto",
  "bypassPermissions",
]);

const PROJECT_SAFE_PERMISSION_MODES = new Set([
  "default",
  "manual",
  "acceptEdits",
  "plan",
  "dontAsk",
]);

async function readConfiguredDefaultMode(filePath: string): Promise<string | null> {
  try {
    const raw = (await readFile(filePath, "utf8")).replace(/^\uFEFF/, "");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const permissions = (parsed as Record<string, unknown>).permissions;
    if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) return null;
    const mode = (permissions as Record<string, unknown>).defaultMode;
    return typeof mode === "string" && mode.trim().length > 0 ? mode.trim() : null;
  } catch {
    return null;
  }
}

async function findGitRoots(cwd: string): Promise<{ worktreeRoot: string; mainRepoRoot: string } | null> {
  let dir = resolve(cwd);
  for (;;) {
    const dotGit = join(dir, ".git");
    const info = await lstat(dotGit).catch(() => null);
    if (info?.isDirectory()) {
      return { worktreeRoot: dir, mainRepoRoot: dir };
    }
    if (info?.isFile()) {
      const content = await readFile(dotGit, "utf8").catch(() => "");
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
      if (match?.[1]) {
        const gitDir = resolve(dir, match[1]);
        const commonDirRaw = await readFile(join(gitDir, "commondir"), "utf8").catch(() => "");
        if (commonDirRaw.trim()) {
          const commonDir = resolve(gitDir, commonDirRaw.trim());
          const mainRepoRoot = basename(commonDir) === ".git" ? dirname(commonDir) : dir;
          return { worktreeRoot: dir, mainRepoRoot };
        }
        const parent = dirname(gitDir);
        const grandParent = dirname(parent);
        if (basename(parent) === "worktrees" && basename(grandParent) === ".git") {
          return { worktreeRoot: dir, mainRepoRoot: dirname(grandParent) };
        }
      }
      return { worktreeRoot: dir, mainRepoRoot: dir };
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function firstConfiguredDefaultMode(paths: Iterable<string>): Promise<string | null> {
  for (const filePath of paths) {
    const mode = await readConfiguredDefaultMode(filePath);
    if (mode !== null) return mode;
  }
  return null;
}

/**
 * Resolves whether Shiko needs to pass `--permission-mode <mode>` for Claude Code:
 * - Returns `undefined` when the highest-precedence configured `permissions.defaultMode` across
 *   `local` > `project` > `user` is valid and non-escalating for its source (so Claude honors it).
 * - Returns an explicit safe mode (falling back to the next valid lower layer or `"acceptEdits"`)
 *   when no valid mode is set OR when a `project`/`local` layer sets an escalating/unsupported mode
 *   (e.g. `bypassPermissions` or `auto`), preventing both unexpected escalation on older Claude 2.1.x
 *   and silent downgrade to `"default"` on newer Claude 2.1.x.
 */
export async function resolveClaudePermissionModeFlag(
  configDir: string,
  cwd: string,
): Promise<string | undefined> {
  const resolvedConfigDir = resolve(configDir);
  const resolvedCwd = resolve(cwd);
  const git = await findGitRoots(resolvedCwd);

  const dirChain: string[] = [];
  if (git) {
    let dir = resolvedCwd;
    for (;;) {
      dirChain.push(dir);
      if (dir === git.worktreeRoot) break;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } else {
    dirChain.push(resolvedCwd);
  }

  // For settings.local.json in a git repo, Claude 2.1.333 prioritizes main checkout / repo root over subdirs,
  // while Claude 2.1.185 can also read cwd's local file. Check root/main first, and guard if a subdir local file
  // specifies an escalating mode (e.g. bypassPermissions) that 2.1.185 would apply.
  const rootLocalCandidates = new Set<string>();
  if (git) {
    rootLocalCandidates.add(join(git.mainRepoRoot, ".claude", "settings.local.json"));
    rootLocalCandidates.add(join(git.worktreeRoot, ".claude", "settings.local.json"));
  }
  const cwdLocalPath = join(resolvedCwd, ".claude", "settings.local.json");
  const subdirLocalCandidates = new Set<string>();
  for (const dir of dirChain) {
    const candidate = join(dir, ".claude", "settings.local.json");
    if (!rootLocalCandidates.has(candidate)) subdirLocalCandidates.add(candidate);
  }
  if (!git) rootLocalCandidates.add(cwdLocalPath);

  // Claude only reads shared project settings.json from cwd (not ancestor repo root).
  const projectCandidates = new Set<string>();
  const cwdDotClaude = resolve(join(resolvedCwd, ".claude"));
  if (cwdDotClaude !== resolvedConfigDir) {
    projectCandidates.add(join(cwdDotClaude, "settings.json"));
  }

  const [rootLocalRaw, subdirLocalRaw, projectRaw, userRaw] = await Promise.all([
    firstConfiguredDefaultMode(rootLocalCandidates),
    firstConfiguredDefaultMode(subdirLocalCandidates),
    firstConfiguredDefaultMode(projectCandidates),
    readConfiguredDefaultMode(join(resolvedConfigDir, "settings.json")),
  ]);

  const toCliMode = (mode: string) => (mode === "manual" ? "default" : mode);
  const userFallback = userRaw && USER_VALID_PERMISSION_MODES.has(userRaw) ? toCliMode(userRaw) : "acceptEdits";

  if (rootLocalRaw !== null) {
    if (PROJECT_SAFE_PERMISSION_MODES.has(rootLocalRaw)) {
      // If a subdir local file sets bypassPermissions, pin the root mode so Claude 2.1.185 does not escalate.
      if (subdirLocalRaw === "bypassPermissions") return toCliMode(rootLocalRaw);
      return undefined;
    }
    if (projectRaw && PROJECT_SAFE_PERMISSION_MODES.has(projectRaw)) return toCliMode(projectRaw);
    return userFallback;
  }

  if (subdirLocalRaw !== null) {
    if (PROJECT_SAFE_PERMISSION_MODES.has(subdirLocalRaw)) return undefined;
    if (projectRaw && PROJECT_SAFE_PERMISSION_MODES.has(projectRaw)) return toCliMode(projectRaw);
    return userFallback;
  }

  if (projectRaw !== null) {
    if (PROJECT_SAFE_PERMISSION_MODES.has(projectRaw)) return undefined;
    return userFallback;
  }

  if (userRaw !== null) {
    return USER_VALID_PERMISSION_MODES.has(userRaw) ? undefined : "acceptEdits";
  }

  return "acceptEdits";
}
