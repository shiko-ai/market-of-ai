import * as assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { HarnessInstallation, HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";
import { ClaudeCodeAdapter } from "./index.js";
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
async function fakeClaude(root: string, handler: string) {
  const entry = join(root, "claude.cjs");
  await writeFile(entry, `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path"), { createInterface } = require("node:readline");
const args = process.argv.slice(2), arg = flag => args[args.indexOf(flag) + 1];
const emit = message => console.log(JSON.stringify(message));
const init = id => emit({ type: "system", subtype: "init", session_id: id });
const result = (ids, props = {}) => emit({ type: "result", subtype: "success", user_message_uuids: ids, ...props });
const read = handler => createInterface({ input: process.stdin }).on("line", line => handler(JSON.parse(line)));
${handler}
`, { mode: 0o755 });
  return entry;
}

test("Claude isolates login and extensions and incrementally reads usage without editing the archive", async (t) => {
  const cwd = await temporary(t), adapter = new ClaudeCodeAdapter();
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

test("Claude isolates MCP credentials, streams each update once, and reads the same transcript offline", { timeout: 8_000 }, async (t) => {
  const root = await temporary(t), [cwd, configDir, skill, docs] = ["work", "config", "demo", "docs"].map(name => join(root, name));
  const stale = join(tmpdir(), "shiko-claude-sessions", "shiko-claude-99999999-test");
  const entryPath = await fakeClaude(root, `
if (args[0] === "--version") return console.log("2.1.330 (Claude Code)");
if (args[0] === "auth") return emit({ loggedIn: true, email: "isolated@example.invalid", authMethod: "claude.ai", accessToken: "fixture" });
const id = arg("--session-id"), project = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", "demo");
fs.mkdirSync(project, { recursive: true });
const mcpPath = arg("--mcp-config"), text = JSON.stringify({ mcpPath,
  leaked: Object.entries(process.env).some(([key, value]) => key.startsWith("SHIKO_MCP_") || ["stdio-token", "Bearer http-token"].includes(value)),
  skill: fs.existsSync(path.join(arg("--plugin-dir"), "skills", "demo", "SKILL.md")),
  prompt: fs.readFileSync(arg("--append-system-prompt-file"), "utf8"),
  dirs: args.flatMap((item, i) => item === "--add-dir" ? [args[i + 1]] : []),
});
const reply = { type: "text", text }, tool = { type: "tool_use", name: "Read", id: "read", input: {} };
const output = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "read", content: "done" }] } };
const assistant = { type: "assistant", uuid: "reply", message: { model: "sample-model", content: [reply, tool] } };
const stream = event => emit({ type: "stream_event", event });
const delta = value => stream({ type: "content_block_delta", delta: { type: "text_delta", text: value } });
init(id);
read(msg => {
  const user = { type: "user", uuid: msg.uuid, context: "x".repeat(20 * 1024), cwd: process.cwd(), message: msg.message };
  fs.appendFileSync(path.join(project, id + ".jsonl"), [user, assistant, output].map(row => JSON.stringify(row)).join("\\n") + "\\n");
  delta(text.slice(0, 4));
  stream({ type: "content_block_start", content_block: tool });
  result(["old-turn"], { result: "late" });
  delta(text.slice(4));
  emit({ ...assistant, message: { ...assistant.message, content: [reply] } });
  emit(output);
  result([msg.uuid], { permission_denials: [{ tool_name: "Write", reason: "Read-only" }] });
});
`);
  const adapter = new ClaudeCodeAdapter(), installation = await adapter.probe(entryPath);
  assert.equal(installation.available, true);
  assert.deepEqual(await adapter.loginStatus({ installation, environment: { env: { PATH: "" } } }),
    { state: "logged-in", method: "browser", accountLabel: "isolated@example.invalid" });
  await Promise.all([cwd, skill, docs, stale].map(dir => mkdir(dir, { recursive: true })));
  await writeFile(join(skill, "SKILL.md"), "---\nname: demo\ndescription: demo\n---\n");
  const stdio = { command: process.execPath, args: ["-v"], env: { API_TOKEN: "stdio-token" } };
  const remote = { type: "http" as const, url: "https://example.invalid/mcp", headers: { Authorization: "Bearer http-token" } };
  const session = await adapter.openSession({ entryPath, cwd, action: "new", environment: { configDir, tempDir: join(root, "tmp") },
    extraDirs: [docs, cwd, "../docs"], systemPrompt: "Be concise", skills: [{ name: "demo", dirPath: skill }],
    mcpServers: [{ name: "stdio", transport: "stdio", ...stdio }, { name: "remote", transport: "http", url: remote.url, headers: remote.headers }] });
  t.after(() => session.close());
  await absent(stale);
  const events: HarnessTurnEvent[] = [];
  session.onEvent(event => events.push(event));
  const turn = await session.send("hello", { messageId: "prompt" });
  assert.deepEqual([turn.complete, turn.servedModel, turn.observedModel, events.filter(e => e.type === "text-delta").map(e => e.delta).join("")],
    [true, "sample-model", "sample-model", turn.text]);
  assert.ok(events.some(e => e.type === "tool-update" && e.callId === "read" && e.status === "completed"));
  assert.match(events.find(e => e.type === "notice")?.text ?? "", /Write.*Read-only/);
  const { mcpPath, ...artifact } = JSON.parse(turn.text ?? ""), folder = dirname(mcpPath);
  assert.deepEqual(artifact, { leaked: false, skill: true, prompt: "Be concise", dirs: [docs] });
  assert.deepEqual([dirname(folder), (await lstat(folder)).mode & 0o777, (await lstat(mcpPath)).mode & 0o777],
    [join(tmpdir(), "shiko-claude-sessions"), 0o700, 0o600]);
  assert.deepEqual(JSON.parse(await readText(mcpPath)), { mcpServers: { stdio, remote } });
  const options = { entryPath, environment: { configDir }, nativeSessionId: session.nativeSessionId!, limit: 1 };
  const live = await session.history!({ limit: 1 });
  await session.close();
  await absent(folder);
  assert.deepEqual(await adapter.readHistory(options), live);
  assert.equal((await adapter.readHistory({ ...options, beforeId: live.oldestId })).oldestId, "prompt");
  assert.deepEqual((await adapter.listNativeSessions({ ...options, cwd: await realpath(root) })).map(row => row.nativeSessionId), [session.nativeSessionId]);
});

test("Claude bounds native image blocks, steers an active turn and retries a queued interruption", { timeout: 8_000 }, async (t) => {
  const cwd = await temporary(t), entryPath = await fakeClaude(cwd, `
let active, content, controls = 0;
read(msg => {
  if (msg.type === "control_request") {
    const still_queued = ++controls === 1 ? [active] : [];
    emit({ type: "control_response", response: { request_id: msg.request_id, subtype: "success", response: { still_queued } } });
    if (!still_queued.length) result([active], { subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools" });
  } else if (["first", "stop"].includes(msg.uuid)) { active = msg.uuid; content = msg.message.content; }
  else if (msg.uuid === "steer") {
    emit({ type: "command_lifecycle", state: "queued", command_uuid: msg.uuid });
    result([active, msg.uuid], { result: JSON.stringify(content.map(({ type, text, source }) =>
      source ? [type, source.type, source.media_type, source.data.length, source.data.slice(0, 4)] : [type, text])) });
  } else result([msg.uuid], { result: "fresh" });
});
`);
  const session = await new ClaudeCodeAdapter().openSession({ entryPath, cwd, action: "new", environment: { configDir: join(cwd, "config") } });
  t.after(() => session.close());
  const paths = ["alias.png", "missing.png", "first.png", "second.png"].map(name => join(cwd, name));
  await symlink(entryPath, paths[0]);
  await Promise.all([2 * 1024 * 1024, 1_441_792].map((size, index) => writeFile(paths[index + 2], Buffer.alloc(size, index + 1))));
  const first = session.send("first", { messageId: "first", attachments: paths.map(path => ({ path, mimeType: "image/png" })) });
  assert.deepEqual(await session.steer!("continue", { messageId: "steer" }), { accepted: true, mode: "queued" });
  assert.deepEqual(JSON.parse((await first).text ?? ""), [["text", "first"], ["image", "base64", "image/png", 2_796_204, "AQEB"]]);
  const stopped = session.send("long tool", { messageId: "stop" });
  await assert.rejects(session.interrupt!(), error => (error as { details?: { code?: string } }).details?.code === "INTERRUPT_STILL_QUEUED");
  await session.interrupt!();
  assert.equal((await stopped).error, "Turn interrupted.");
  assert.equal((await session.send("next")).text, "fresh");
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

test("Claude gateway launch and live settings override native routes without leaking credentials", async (t) => {
  const cwd = await temporary(t), adapter = new ClaudeCodeAdapter();
  const modelEndpoint = { baseUrl: "http://127.0.0.1:4321", apiKey: "gw-secret-key" };
  const nativeRoute = { CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_AUTH_TOKEN: "native-bearer", CLAUDE_CODE_OAUTH_TOKEN: "native-oauth" };
  const env = { ...nativeRoute, CLAUDE_CODE_USE_POWERSHELL_TOOL: "1",
    ANTHROPIC_BASE_URL: "https://native.example.invalid", ANTHROPIC_API_KEY: "native-key" };
  const entryPath = await fakeClaude(cwd, `
const settingsPath = arg("--settings");
init("gw-sess");
read((msg) => result([msg.uuid], { result: JSON.stringify({
  settingsPath, strict: args.includes("--strict-mcp-config"), settings: JSON.parse(fs.readFileSync(settingsPath, "utf8")),
  managed: process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST,
  key: process.env.ANTHROPIC_API_KEY === "gw-secret-key",
  native: Object.keys(${JSON.stringify(nativeRoute)}).some(key => !!process.env[key]),
}) }));
`);
  const options = { entryPath, cwd, action: "new", environment: { configDir: join(cwd, "config"), env } } as const;
  const managed = "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", plan = await adapter.prepareLaunch(options);
  for (const [key, value] of Object.entries({ ...env, [managed]: undefined })) assert.equal(plan.env[key], value);
  const gw = await adapter.prepareLaunch({ ...options, modelEndpoint });
  assert.deepEqual([gw.env[managed], gw.env.ANTHROPIC_BASE_URL, gw.env.ANTHROPIC_API_KEY, gw.env.CLAUDE_CODE_USE_POWERSHELL_TOOL],
    ["1", modelEndpoint.baseUrl, modelEndpoint.apiKey, "1"]);
  for (const key of Object.keys(nativeRoute)) assert.equal(gw.env[key], undefined);
  assert.ok(!gw.args.join(" ").includes(modelEndpoint.apiKey));
  const settings = { env: { ANTHROPIC_BASE_URL: modelEndpoint.baseUrl, ANTHROPIC_AUTH_TOKEN: "" } };
  assert.deepEqual(JSON.parse(flag(gw.args, "--settings") ?? ""), settings);
  const session = await adapter.openSession({ ...options, modelEndpoint, mcpServers: [] });
  t.after(() => session.close());
  const { settingsPath, ...actual } = JSON.parse((await session.send("check gateway")).text ?? "");
  assert.equal((await lstat(settingsPath)).mode & 0o777, 0o600);
  assert.deepEqual(actual, { strict: true, settings, managed: "1", key: true, native: false });
});

test("Claude usage extractors read cache creation tiers and native model context windows", () => {
  const u = extractClaudeUsage({ input_tokens: 1200, cache_read_input_tokens: 8000, cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 500 }, output_tokens: 250 });
  assert.deepEqual(u, { inputTokens: 1200, cacheReadTokens: 8000, cacheWriteTokens: 800, outputTokens: 250 });
  const w = extractClaudeModelWindows({ modelUsage: { "claude-sonnet-4-6[1m]": { contextWindow: 1_000_000 }, "claude-haiku-4-5": { contextWindow: 200_000 } } });
  assert.deepEqual([claudeContextWindow(w, "claude-sonnet-4-6"), w.get("claude-haiku-4-5")], [1_000_000, 200_000]);
});
