import * as assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { delimiter, dirname, join, sep } from "node:path";
import { test, type TestContext } from "node:test";
import type { HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { ClaudeCodeAdapter } from "./index.js";
import { discoverClaudeExecutables } from "./location.js";
import { buildClaudeEnv, prepareSessionArtifacts } from "./artifacts.js";
import { claudeContextWindow, extractClaudeModelWindows, extractClaudeUsage, preserveClaudeHistory, restoreClaudeHistory } from "./transcript.js";

const readText = (path: string) => readFile(path, "utf8");
const absent = (path: string) => assert.rejects(lstat(path), { code: "ENOENT" });
const flag = (args: string[], name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "shiko-claude-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("Claude discovery prefers a stable npm-global entry to versioned installations", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await temporary(t));
  const latest = join(root, "2.1.30"), older = join(root, "2.1.20"), bin = join(root, ".npm-global", "bin");
  await Promise.all([latest, older, bin].map(path => mkdir(path, { recursive: true })));
  await Promise.all([latest, older].map(path => writeFile(join(path, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })));
  const stable = join(bin, "claude");
  await symlink(join(latest, "claude"), stable);
  const require = createRequire(import.meta.url);
  const fs = require("node:fs/promises") as typeof import("node:fs/promises");
  const stat = fs.stat;
  const fixtureStat = t.mock.method(fs, "stat", (path: string) => stat(path.startsWith(root + sep) ? path : join(root, "missing")));
  const fixtureHome = t.mock.method(require("node:os"), "homedir", () => root);
  syncBuiltinESMExports();
  const previous = process.env.PATH;
  t.after(() => {
    fixtureStat.mock.restore();
    fixtureHome.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
  });
  process.env.PATH = [latest, older].join(delimiter);
  assert.deepEqual(await discoverClaudeExecutables(), [stable, join(older, "claude")]);
});

test("Claude managed accounts keep MCP files in private system temp and keep CLI temp per identity", async t => {
  const root = await temporary(t), adapter = new ClaudeCodeAdapter();
  const identityProfileDir = join(root, "account"), nativeDir = join(root, "native");
  const profiles = join(root, "workspace", ".shiko", "harness");
  await Promise.all([identityProfileDir, nativeDir].map(path => mkdir(path)));
  await writeFile(join(identityProfileDir, ".credentials.json"), "fixture");
  await writeFile(join(nativeDir, "settings.json"), "native fixture");
  const installation: HarnessInstallation = { targetId: "claude-code-cli", displayName: "Claude",
    kind: "cli", entryPath: process.execPath, available: true, version: "2.1.330" };
  const files = await Promise.all(["first", "second"].map(async name => {
    const harnessDir = join(profiles, name);
    await adapter.shareLogin({ nativeDir, harnessDir, identityProfileDir });
    const { environment } = await adapter.resolveLocation({ installation, harnessDir, identityProfileDir });
    const cliTmp = join(harnessDir, "tmp");
    const options = { environment, entryPath: process.execPath, cwd: root, action: "new" as const, systemPrompt: name,
      mcpServers: [{ name: "fixture", transport: "stdio" as const, command: process.execPath, env: { FIXTURE_KEY: name } }] };
    const result = await prepareSessionArtifacts(options);
    t.after(() => rm(result.tempDir, { recursive: true, force: true }));
    assert.deepEqual([environment.env?.CLAUDE_CONFIG_DIR, buildClaudeEnv(options).TMPDIR], [identityProfileDir, cliTmp]);
    assert.equal(dirname(await realpath(result.mcpConfigPath!)), await realpath(result.tempDir));
    assert.equal(dirname(await realpath(result.tempDir)), join(await realpath(tmpdir()), "shiko-claude-sessions"));
    assert.equal(JSON.parse(await readText(result.mcpConfigPath!)).mcpServers.fixture.env.FIXTURE_KEY, name);
    assert.deepEqual(await readdir(cliTmp), []);
    return result.tempDir;
  }));
  assert.notEqual(files[0], files[1]);
  assert.deepEqual(await readdir(identityProfileDir), [".credentials.json"]);
  const project = join(identityProfileDir, "projects", "fixture"), historyDir = join(profiles, "first");
  const file = join(project, "fixture.jsonl"), transcript = JSON.stringify({ type: "user", message: { content: "offline fixture" } });
  await mkdir(project, { recursive: true });
  await writeFile(file, transcript);
  await preserveClaudeHistory(identityProfileDir, historyDir, "fixture", true);
  await absent(project);
  assert.equal(await restoreClaudeHistory(identityProfileDir, historyDir, "fixture"), true);
  assert.equal(await readText(file), transcript);
  await rm(file);
  await writeFile(file, JSON.stringify({ type: "user", message: { content: "stale account fixture" } }));
  const history = await adapter.readHistory({ entryPath: process.execPath, nativeSessionId: "fixture",
    environment: { configDir: identityProfileDir, stateDir: historyDir } });
  assert.deepEqual(history.messages[0].parts, [{ type: "text", text: "offline fixture" }]);
});

test("Claude refuses a linked workspace materials directory before modifying its target", async t => {
  const root = await realpath(await temporary(t));
  const managed = join(root, "managed"), outside = join(root, "outside");
  await mkdir(managed);
  await mkdir(outside, { mode: 0o755 });
  await writeFile(join(outside, "retain"), "untouched");
  await symlink(outside, join(managed, "shiko-claude-sessions"));
  const before = await lstat(outside);
  await assert.rejects(prepareSessionArtifacts({ action: "new", entryPath: process.execPath, cwd: root,
    environment: { env: { TMPDIR: managed, SHIKO_SANDBOX_TMP_ROOT: managed } } }), { code: "FAILED_PRECONDITION" });
  const after = await lstat(outside);
  assert.deepEqual([after.mode, after.mtimeMs, await readText(join(outside, "retain"))], [before.mode, before.mtimeMs, "untouched"]);
});
test("Claude isolates login and extensions and incrementally reads usage without editing the archive", async (t) => {
  const cwd = await temporary(t), adapter = new ClaudeCodeAdapter();
  const userHome = t.mock.method(createRequire(import.meta.url)("node:os"), "homedir", () => cwd);
  syncBuiltinESMExports();
  t.after(() => { userHome.mock.restore(); syncBuiltinESMExports(); });
  const [nativeDir, harnessDir, sharedDir] = ["native", "member", "shared"].map(name => join(cwd, name));
  const installation: HarnessInstallation = { targetId: "claude-code-cli", displayName: "Claude", kind: "cli",
    entryPath: join(cwd, "claude"), available: true, version: "2.1.330" };
  assert.equal((await adapter.resolveLocation({ installation })).nativeDir, process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
  assert.equal((await adapter.resolveLocation({ installation, harnessDir })).environment.env?.CLAUDE_CONFIG_DIR, harnessDir);
  const projects = join(nativeDir, "projects"), path = join(projects, "fixture.jsonl"), skill = join(nativeDir, "plugins", "fixture", "skills", "one");
  const settings = JSON.stringify({ mcpServers: { local: { command: "fixture" }, "shiko-group-chat": { command: "fixture" } } });
  const share = (dir: string, nativeExtensions = true) => adapter.shareLogin({ nativeDir, harnessDir: dir, nativeExtensions });
  await Promise.all([harnessDir, projects, skill, join(nativeDir, "commands"), join(cwd, "team-commands")].map(dir => mkdir(dir, { recursive: true })));
  await Promise.all([writeFile(join(nativeDir, "settings.json"), '{"env":{"ANTHROPIC_API_KEY":"demo"}}'),
    writeFile(join(nativeDir, ".credentials.json"), "fixture-login")]);
  await share(sharedDir);
  assert.ok((await lstat(join(sharedDir, "settings.json"))).isSymbolicLink());
  await writeFile(join(harnessDir, "settings.json"), '{"independent":true}');
  await symlink("../team-commands", join(harnessDir, "commands"));
  await share(harnessDir);
  await share(harnessDir, false);
  assert.deepEqual([await readText(join(harnessDir, "settings.json")), await readlink(join(harnessDir, "commands"))],
    ['{"independent":true}', "../team-commands"]);
  for (const [key, value] of Object.entries({ HOME: cwd, CLAUDE_CONFIG_DIR: nativeDir, SHIKO_NATIVE_CLAUDE_DIR: projects })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  await Promise.all([writeFile(join(skill, "SKILL.md"), "fixture"), writeFile(join(nativeDir, "settings.json"), settings)]);
  const { skills, mcps } = await adapter.discoverNativeAssets();
  assert.deepEqual([skills.map(item => item.origin), mcps.map(item => item.name)], [["plugin"], ["local"]]);
  assert.ok((await lstat(join(sharedDir, "commands"))).isSymbolicLink());
  await share(sharedDir, false);
  for (const name of ["settings.json", "commands", "plugins"]) await absent(join(sharedDir, name));
  assert.deepEqual([await readText(join(sharedDir, ".credentials.json")), await readText(join(nativeDir, "settings.json"))], ["fixture-login", settings]);
  const timestamp = new Date().toISOString(), archive = JSON.stringify({ type: "assistant", timestamp, cwd, message: { id: "reply", model: "sonnet",
    usage: { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 5, cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 3 },
      output_tokens_details: { thinking_tokens: 3 } } } }) + "\n";
  await writeFile(path, archive + archive);
  const { parserVersion, scannedFiles: [file] } = await adapter.readUsage({ since: Date.parse(timestamp) });
  assert.deepEqual(file.records, [{ id: "reply", ts: timestamp, model: "sonnet", workspacePath: cwd,
    freshInputTokens: 10, outputTokens: 7, reasoningTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 5 }]);
  const known = { mtimeMs: file.mtimeMs, size: file.size };
  const warm = await adapter.readUsage({ knownFiles: { [path]: { ...known, parserVersion } } });
  const previous = await adapter.readUsage({ knownFiles: { [path]: { ...known, parserVersion: 1 } } });
  assert.deepEqual([warm.presentFiles, warm.scannedFiles, await readText(path)], [[path], [], archive + archive]);
  assert.deepEqual(previous.scannedFiles[0]?.records, file.records);
});

test("Claude settings resolve safe user, project, local and worktree modes", async (t) => {
  const root = await temporary(t), repo = join(root, "repo"), configDir = join(root, "config");
  const sub = join(repo, "packages", "app"), worktree = join(root, "wt"), worktreeSub = join(worktree, "sub");
  const gitdir = join(repo, ".git", "worktrees", "wt"), entryPath = join(root, "claude");
  const user = join(configDir, "settings.json"), project = join(repo, ".claude", "settings.json");
  const local = join(repo, ".claude", "settings.local.json"), subLocal = join(sub, ".claude", "settings.local.json");
  await Promise.all([configDir, gitdir, worktreeSub, join(repo, ".claude"), join(sub, ".claude")]
    .map(dir => mkdir(dir, { recursive: true })));
  await Promise.all([writeFile(join(gitdir, "commondir"), "../..\n"), writeFile(join(worktree, ".git"), `gitdir: ${gitdir}\n`)]);
  const adapter = new ClaudeCodeAdapter();
  const args = async (cwd = repo) => (await adapter.prepareLaunch({
    entryPath, cwd, action: "resume", nativeSessionId: "session", environment: { configDir }, mcpServers: [],
  })).args;
  const defaults = await args();
  assert.deepEqual([flag(defaults, "--setting-sources"), flag(defaults, "--permission-mode"), defaults.includes("--strict-mcp-config")],
    ["user,project,local", "acceptEdits", true]);
  const subProject = join(sub, ".claude", "settings.json");
  const cases: { changes: string[][]; expected?: string; cwds?: string[] }[] = [
    { changes: [[project, "dontAsk"]] },
    ...["auto", "bypassPermissions", "acceptEditz"].map(mode => ({ changes: [[project, mode]], expected: "acceptEdits" })),
    { changes: [[project], [user, "plan", "\uFEFF"]] },
    { changes: [[local, "bypassPermissions"]], expected: "plan" },
    { changes: [[local], [user, "bypassPermissions"]] },
    { changes: [[user, "auto"]] }, { changes: [[user, "bogusMode"]], expected: "acceptEdits" },
    { changes: [[user], [local, "plan"], [subLocal, "auto"]], cwds: [sub, worktreeSub] },
    { changes: [[subLocal, "bypassPermissions"]], cwds: [sub], expected: "plan" },
    { changes: [[subLocal], [local, "manual"]], cwds: [sub] },
    { changes: [[local], [project, "plan"]], cwds: [sub], expected: "acceptEdits" },
    { changes: [[user, "manual"], [subProject, "bogus"]], cwds: [sub], expected: "default" },
  ];
  for (const { changes, expected, cwds = [repo] } of cases) {
    for (const [path, defaultMode, bom = ""] of changes) {
      if (defaultMode === undefined) await rm(path);
      else await writeFile(path, bom + JSON.stringify({ permissions: { defaultMode } }));
    }
    for (const cwd of cwds) assert.equal(flag(await args(cwd), "--permission-mode"), expected, JSON.stringify(changes));
  }
});

test("Claude usage extractors read cache creation tiers and native model context windows", () => {
  const u = extractClaudeUsage({ input_tokens: 1200, cache_read_input_tokens: 8000, cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 500 }, output_tokens: 250 });
  assert.deepEqual(u, { inputTokens: 1200, cacheReadTokens: 8000, cacheWriteTokens: 800, outputTokens: 250 });
  const w = extractClaudeModelWindows({ modelUsage: { "claude-sonnet-4-6[1m]": { contextWindow: 1_000_000 }, "claude-haiku-4-5": { contextWindow: 200_000 } } });
  assert.deepEqual([claudeContextWindow(w, "claude-sonnet-4-6"), w.get("claude-haiku-4-5")], [1_000_000, 200_000]);
});
