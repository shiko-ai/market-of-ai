import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { HarnessSessionOptions, HarnessTuiPrepareOptions, HarnessTuiPreparedLaunch } from "@vortex-of-ai/ai-law-contracts";
import { ensureDir } from "@vortex-of-ai/ai-tide-core";
import { createTuiTempDir, prepareStandardCliTuiLaunch, resolveMcpPairs } from "@vortex-of-ai/ai-tide-core/adapter";

const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
};

async function hasClaudeTranscript(configDir: string, nativeSessionId: string) {
  // Follow the adapter's projects/<encoded-directory>/<id>.jsonl lookup.
  const projects = join(configDir, "projects");
  for (const entry of await readdir(projects, { withFileTypes: true }).catch(error => { missing(error); return []; })) {
    if (entry.isDirectory() && (await lstat(join(projects, entry.name, nativeSessionId + ".jsonl")).catch(missing))?.isFile()) return true;
  }
  return false;
}

async function mountClaudeTools(args: string[], dir: string, options: HarnessSessionOptions) {
  if (options.mcpServers?.length) {
    const mcpServers = Object.fromEntries(options.mcpServers.map(server => [server.name, server.transport === "stdio"
      ? { command: server.command, args: server.args ?? [], cwd: server.cwd, env: resolveMcpPairs(server.env) }
      : { type: server.transport, url: server.url, headers: resolveMcpPairs(server.headers) }]));
    const file = join(dir, "mcp.json");
    await writeFile(file, JSON.stringify({ mcpServers }), { mode: 0o600 });
    args.push("--mcp-config", file, "--strict-mcp-config", "--allowedTools", options.mcpServers.map(s => "mcp__" + s.name + "__*").join(","));
  }
  if (options.systemPrompt?.trim()) {
    const file = join(dir, "system-prompt.md");
    await writeFile(file, options.systemPrompt, { mode: 0o600 });
    args.push("--append-system-prompt-file", file);
  }
  if (options.skills?.length) {
    const plugin = join(dir, "skills-plugin");
    await mkdir(join(plugin, ".claude-plugin"), { recursive: true });
    await writeFile(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "shiko-frozen-skills", version: "1.0.0" }));
    const skills = await ensureDir(join(plugin, "skills"));
    for (const skill of options.skills) await symlink(resolve(skill.dirPath), join(skills, skill.name));
    args.push("--plugin-dir", plugin);
  }
}

export async function prepareTuiLaunch(prepareOptions: HarnessTuiPrepareOptions): Promise<HarnessTuiPreparedLaunch> {
  const { options, sandboxTempRoot } = prepareOptions;
  const spec = options.environment;
  const prepared = await prepareStandardCliTuiLaunch({ prepareOptions });
  const { env, args } = prepared;
  const configDir = resolve(spec?.configDir ?? spec?.homeDir ?? env.CLAUDE_CONFIG_DIR ?? join(env.HOME, ".claude"));
  env.CLAUDE_CONFIG_DIR = configDir;
  if (spec?.env?.TMPDIR && spec.env.TMPDIR === spec.env.TMP && spec.env.TMPDIR === spec.env.TEMP)
    env.CLAUDE_CODE_TMPDIR = spec.env.TMPDIR;
  const nativeSessionId = options.nativeSessionId ?? randomUUID();
  args.push(await hasClaudeTranscript(configDir, nativeSessionId) ? "--resume" : "--session-id", nativeSessionId);
  const permissionMode = options.omitTools ? undefined : options.permissionMode;
  if (permissionMode && permissionMode !== "inherit") {
    const mode = { "read-only": "plan", edits: "acceptEdits", "full-access": "bypassPermissions" }[permissionMode];
    args.push("--permission-mode", mode);
  }
  if (options.model) args.push("--model", options.model);
  if (options.reasoningEffort) args.push("--effort", options.reasoningEffort);
  if (options.modelEndpoint) {
    env.ANTHROPIC_BASE_URL = options.modelEndpoint.baseUrl;
    env.ANTHROPIC_API_KEY = options.modelEndpoint.apiKey;
  }
  let cleanup: (() => Promise<void>) | undefined;
  if (options.mcpServers?.length || options.systemPrompt?.trim() || options.skills?.length) {
    const material = await createTuiTempDir(sandboxTempRoot ?? spec?.tempDir);
    cleanup = material.cleanup;
    try {
      await mountClaudeTools(args, material.dir, options);
    } catch (error) {
      await cleanup().catch(() => {});
      throw error;
    }
  }
  for (const dir of new Set(options.extraDirs?.map(path => resolve(options.cwd, path)))) args.push("--add-dir", dir);
  return { ...prepared, nativeSessionId, cleanup };
}
