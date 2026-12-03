import * as assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { HarnessInstallation, HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";
import { ClaudeCodeAdapter } from "./index.js";

async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "shiko-claude-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fakeClaude(root: string, handler: string) {
  const entryPath = join(root, "claude.cjs");
  await writeFile(entryPath, `#!${process.execPath}
const { createInterface } = require("node:readline");
const emit = (message) => console.log(JSON.stringify(message));
const result = (ids, props = {}) => emit({ type: "result", subtype: "success", user_message_uuids: ids, ...props });
const read = (handler) => createInterface({ input: process.stdin }).on("line", (line) => handler(JSON.parse(line)));
${handler}
`, { mode: 0o755 });
  return entryPath;
}

test("Claude uses separate config locations and preserves a member's own login", async (t) => {
  const root = await temporary(t), adapter = new ClaudeCodeAdapter();
  const installation: HarnessInstallation = { targetId: "claude-code-cli", displayName: "Claude", kind: "cli",
    entryPath: join(root, "claude"), available: true, version: "2.1.330" };
  const native = await adapter.resolveLocation({ installation });
  assert.equal(native.nativeDir, process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
  const nativeDir = join(root, "native"), harnessDir = join(root, "member");
  const member = await adapter.resolveLocation({ installation, harnessDir });
  assert.equal(member.environment.env?.CLAUDE_CONFIG_DIR, harnessDir);
  await Promise.all([mkdir(nativeDir), mkdir(harnessDir)]);
  await writeFile(join(nativeDir, "settings.json"), '{"env":{"ANTHROPIC_API_KEY":"demo"}}');
  const sharedDir = join(root, "shared");
  await adapter.shareLogin({ nativeDir, harnessDir: sharedDir });
  assert.ok((await lstat(join(sharedDir, "settings.json"))).isSymbolicLink());
  await writeFile(join(harnessDir, "settings.json"), '{"independent":true}');
  await adapter.shareLogin({ nativeDir, harnessDir });
  assert.equal(await readFile(join(harnessDir, "settings.json"), "utf8"), '{"independent":true}');
  await mkdir(join(root, "team-commands"));
  await symlink("../team-commands", join(harnessDir, "commands"));
  await adapter.shareLogin({ nativeDir, harnessDir, nativeExtensions: false });
  assert.equal(await readlink(join(harnessDir, "commands")), "../team-commands");
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = nativeDir;
  t.after(() => { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; });
  const command = join(nativeDir, "commands"), skill = join(nativeDir, "plugins", "fixture", "skills", "one");
  for (const folder of [command, skill]) await mkdir(folder, { recursive: true });
  await writeFile(join(skill, "SKILL.md"), "fixture");
  await writeFile(join(nativeDir, ".credentials.json"), "fixture-login");
  const settings = JSON.stringify({ mcpServers: { local: { command: "fixture" }, "shiko-group-chat": { command: "fixture" } } });
  await writeFile(join(nativeDir, "settings.json"), settings);
  const assets = await adapter.discoverNativeAssets();
  assert.deepEqual([assets.skills.map(item => item.origin), assets.mcps.map(item => item.name)], [["plugin"], ["local"]]);
  await adapter.shareLogin({ nativeDir, harnessDir: sharedDir });
  assert.ok((await lstat(join(sharedDir, "commands"))).isSymbolicLink());
  await adapter.shareLogin({ nativeDir, harnessDir: sharedDir, nativeExtensions: false });
  for (const name of ["settings.json", "commands", "plugins"]) await assert.rejects(lstat(join(sharedDir, name)), { code: "ENOENT" });
  assert.deepEqual(await Promise.all([readFile(join(sharedDir, ".credentials.json"), "utf8"),
    readFile(join(nativeDir, "settings.json"), "utf8")]), ["fixture-login", settings]);
});

test("Claude keeps MCP credentials isolated while streaming and reading the same session offline", { timeout: 8_000 }, async (t) => {
  const root = await temporary(t), cwd = join(root, "work"), configDir = join(root, "config");
  const entryPath = await fakeClaude(root, `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (["--version", "auth"].includes(args[0])) {
  console.log(args[0] === "--version" ? "2.1.330 (Claude Code)" : JSON.stringify({
    loggedIn: true, email: "isolated@example.invalid", authMethod: "claude.ai", accessToken: "fixture",
  }));
  process.exit(0);
}
const arg = (flag) => args[args.indexOf(flag) + 1];
const sessionId = arg("--session-id");
const project = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", "demo");
fs.mkdirSync(project, { recursive: true });
const transcript = path.join(project, sessionId + ".jsonl");
const leaked = Object.entries(process.env).some(([key, value]) =>
  key.startsWith("SHIKO_MCP_") || value === "stdio-token" || value === "Bearer http-token");
const artifact = { mcpPath: arg("--mcp-config"), leaked,
  skill: fs.existsSync(path.join(arg("--plugin-dir"), "skills", "demo", "SKILL.md")),
  prompt: fs.readFileSync(arg("--append-system-prompt-file"), "utf8"),
  dirs: args.flatMap((item, i) => item === "--add-dir" ? [args[i + 1]] : []),
};
emit({ type: "system", subtype: "init", session_id: sessionId });
read((msg) => {
  const text = JSON.stringify(artifact);
  const tool = { type: "tool_use", name: "Read", id: "read", input: {} };
  const reply = { type: "text", text };
  const output = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "read", content: "done" }] } };
  const assistant = { type: "assistant", uuid: "reply", message: { model: "sample-model", content: [reply, tool] } };
  const rows = [
    { type: "user", uuid: msg.uuid, context: "x".repeat(20 * 1024), cwd: process.cwd(), message: msg.message },
    assistant,
    output,
  ];
  fs.appendFileSync(transcript, rows.map((row) => JSON.stringify(row)).join("\\n") + "\\n");
  const delta = (value) => emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: value } } });
  delta(text.slice(0, 4));
  emit({ type: "stream_event", event: { type: "content_block_start", content_block: tool } });
  result(["old-turn"], { result: "late" });
  delta(text.slice(4));
  emit({ ...assistant, message: { ...assistant.message, content: [reply] } });
  emit(output);
  result([msg.uuid], { permission_denials: [{ tool_name: "Write", reason: "Read-only" }] });
});
`);
  const adapter = new ClaudeCodeAdapter();
  const installation = await adapter.probe(entryPath);
  assert.equal(installation.available, true);
  assert.deepEqual(await adapter.loginStatus({ installation, environment: { env: { PATH: "" } } }), {
    state: "logged-in", method: "browser", accountLabel: "isolated@example.invalid",
  });

  const skill = join(root, "demo"), docs = join(root, "docs");
  await Promise.all([cwd, skill, docs].map(dir => mkdir(dir)));
  await writeFile(join(skill, "SKILL.md"), "---\nname: demo\ndescription: demo\n---\n");
  const stale = join(tmpdir(), "shiko-claude-sessions", "shiko-claude-99999999-test");
  await mkdir(stale, { recursive: true });
  const session = await adapter.openSession({
    entryPath, cwd, action: "new", environment: { configDir, tempDir: join(root, "tmp") },
    extraDirs: [docs, cwd, "../docs"], systemPrompt: "Be concise", skills: [{ name: "demo", dirPath: skill }],
    mcpServers: [
      { name: "stdio", transport: "stdio", command: process.execPath, args: ["-v"], env: { API_TOKEN: "stdio-token" } },
      { name: "remote", transport: "http", url: "https://example.invalid/mcp", headers: { Authorization: "Bearer http-token" } },
    ],
  });
  t.after(() => session.close());
  await assert.rejects(lstat(stale), { code: "ENOENT" });

  const events: HarnessTurnEvent[] = [];
  session.onEvent((event) => events.push(event));
  const turn = await session.send("hello", { messageId: "prompt" });
  assert.equal(turn.complete, true);
  assert.equal(turn.servedModel, "sample-model");
  assert.equal(events.filter((e) => e.type === "text-delta").map((e) => e.delta).join(""), turn.text);
  assert.ok(events.some((e) => e.type === "tool-update" && e.callId === "read" && e.status === "completed"));
  assert.match(events.find((e) => e.type === "notice")?.text ?? "", /Write.*Read-only/);
  const { mcpPath, ...artifact } = JSON.parse(turn.text ?? "");
  assert.deepEqual(artifact, { leaked: false, skill: true, prompt: "Be concise", dirs: [docs] });
  const sessionTmp = dirname(mcpPath);
  assert.equal(dirname(sessionTmp), join(tmpdir(), "shiko-claude-sessions"));
  assert.equal((await lstat(sessionTmp)).mode & 0o777, 0o700);
  assert.equal((await lstat(mcpPath)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(mcpPath, "utf8")), { mcpServers: {
    stdio: { command: process.execPath, args: ["-v"], env: { API_TOKEN: "stdio-token" } },
    remote: { type: "http", url: "https://example.invalid/mcp", headers: { Authorization: "Bearer http-token" } },
  } });

  const options = { entryPath, environment: { configDir }, nativeSessionId: session.nativeSessionId!, limit: 1 };
  const live = await session.history!({ limit: 1 });
  await session.close();
  await assert.rejects(lstat(sessionTmp), { code: "ENOENT" });
  assert.deepEqual(await adapter.readHistory(options), live);
  assert.equal((await adapter.readHistory({ ...options, beforeId: live.oldestId })).oldestId, "prompt");
  const listed = await adapter.listNativeSessions({ ...options, cwd: await realpath(root) });
  assert.deepEqual(listed.map((row) => row.nativeSessionId), [session.nativeSessionId]);
});

test("Claude steers an active turn and interrupts the next without closing the stream", { timeout: 8_000 }, async (t) => {
  const root = await temporary(t);
  const entryPath = await fakeClaude(root, `
let active;
let controls = 0;
read((msg) => {
  if (msg.type === "control_request") {
    const stillQueued = ++controls === 1 ? [active] : [];
    emit({ type: "control_response", response: {
      request_id: msg.request_id, subtype: "success", response: { still_queued: stillQueued },
    } });
    if (!stillQueued.length) {
      result([active], { subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools" });
    }
  } else if (msg.uuid === "first" || msg.uuid === "stop") {
    active = msg.uuid;
  } else if (msg.uuid === "steer") {
    emit({ type: "command_lifecycle", state: "queued", command_uuid: msg.uuid });
    result([active, msg.uuid], { result: "continued" });
  } else {
    result([msg.uuid], { result: "fresh" });
  }
});
`);
  const session = await new ClaudeCodeAdapter().openSession({
    entryPath, cwd: root, action: "new", environment: { configDir: join(root, "config") },
  });
  t.after(() => session.close());
  const first = session.send("first", { messageId: "first" });
  assert.deepEqual(await session.steer!("continue", { messageId: "steer" }), { accepted: true, mode: "queued" });
  assert.equal((await first).text, "continued");
  const stopped = session.send("long tool", { messageId: "stop" });
  await assert.rejects(session.interrupt!(), (error: unknown) =>
    (error as { details?: { code?: string } }).details?.code === "INTERRUPT_STILL_QUEUED");
  await session.interrupt!();
  assert.equal((await stopped).error, "Turn interrupted.");
  assert.equal((await session.send("next")).text, "fresh");
});

test("Claude loads project settings, resolves git/worktree/BOM modes safely, and handles empty MCP", async (t) => {
  const root = await temporary(t), cwd = join(root, "work"), configDir = join(root, "config");
  const entryPath = join(root, "claude");
  await Promise.all([mkdir(join(cwd, ".claude"), { recursive: true }), mkdir(configDir, { recursive: true })]);
  const adapter = new ClaudeCodeAdapter();
  const launchArgs = async (overrides: Partial<Parameters<typeof adapter.prepareLaunch>[0]> = {}) => (await adapter.prepareLaunch({
    entryPath, cwd, action: "resume", nativeSessionId: "session-1", environment: { configDir }, ...overrides,
  })).args;

  // 1. No configured mode -> acceptEdits fallback + user,project,local; explicit empty mcpServers -> --strict-mcp-config.
  const defaultArgs = await launchArgs({ mcpServers: [] });
  assert.equal(defaultArgs[defaultArgs.indexOf("--setting-sources") + 1], "user,project,local");
  assert.equal(defaultArgs[defaultArgs.indexOf("--permission-mode") + 1], "acceptEdits");
  assert.equal(defaultArgs.includes("--strict-mcp-config"), true);

  // 2. Valid project mode (dontAsk) -> omit --permission-mode.
  await writeFile(join(cwd, ".claude", "settings.json"), JSON.stringify({ permissions: { defaultMode: "dontAsk" } }));
  assert.equal((await launchArgs()).includes("--permission-mode"), false);

  // 3. Project auto / bypassPermissions / typo -> do not leave unguarded; fall back to acceptEdits.
  for (const invalidProjectMode of ["auto", "bypassPermissions", "acceptEditz"]) {
    await writeFile(join(cwd, ".claude", "settings.json"), JSON.stringify({ permissions: { defaultMode: invalidProjectMode } }));
    const args = await launchArgs();
    assert.equal(args[args.indexOf("--permission-mode") + 1], "acceptEdits", invalidProjectMode);
  }

  // 4. User=plan + local=bypassPermissions -> pin --permission-mode plan (safe across Claude 2.1.185 and 2.1.333).
  await rm(join(cwd, ".claude", "settings.json"));
  await writeFile(join(configDir, "settings.json"), "\uFEFF" + JSON.stringify({ permissions: { defaultMode: "plan" } }));
  assert.equal((await launchArgs()).includes("--permission-mode"), false);
  await writeFile(join(cwd, ".claude", "settings.local.json"), JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }));
  const pinnedArgs = await launchArgs();
  assert.equal(pinnedArgs[pinnedArgs.indexOf("--permission-mode") + 1], "plan");

  // 5. User=bypassPermissions / auto without escalating local/project override -> omit --permission-mode; typo -> acceptEdits.
  await rm(join(cwd, ".claude", "settings.local.json"));
  await writeFile(join(configDir, "settings.json"), JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }));
  assert.equal((await launchArgs()).includes("--permission-mode"), false);
  await writeFile(join(configDir, "settings.json"), JSON.stringify({ permissions: { defaultMode: "auto" } }));
  assert.equal((await launchArgs()).includes("--permission-mode"), false);
  await writeFile(join(configDir, "settings.json"), JSON.stringify({ permissions: { defaultMode: "bogusMode" } }));
  assert.equal((await launchArgs())[defaultArgs.indexOf("--permission-mode") + 1], "acceptEdits");

  // 6. Git subdir and linked worktree inherit repo/main checkout .claude/settings.local.json (plan).
  await rm(join(configDir, "settings.json"));
  const repo = join(root, "repo"), sub = join(repo, "packages", "app"), wt = join(root, "wt"), wtSub = join(wt, "sub");
  await Promise.all([
    mkdir(join(repo, ".git", "worktrees", "wt"), { recursive: true }),
    mkdir(join(repo, ".claude"), { recursive: true }),
    mkdir(sub, { recursive: true }),
    mkdir(wtSub, { recursive: true }),
  ]);
  await writeFile(join(repo, ".git", "worktrees", "wt", "commondir"), "../..\n");
  await writeFile(join(wt, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "wt")}\n`);
  await writeFile(join(repo, ".claude", "settings.local.json"), JSON.stringify({ permissions: { defaultMode: "plan" } }));
  await mkdir(join(sub, ".claude"), { recursive: true });
  await writeFile(join(sub, ".claude", "settings.local.json"), JSON.stringify({ permissions: { defaultMode: "auto" } }));
  assert.equal((await launchArgs({ cwd: sub })).includes("--permission-mode"), false);
  assert.equal((await launchArgs({ cwd: wtSub })).includes("--permission-mode"), false);
  // Subdir local bypassPermissions with repo root plan -> pin plan so Claude 2.1.185 does not escalate.
  await writeFile(join(sub, ".claude", "settings.local.json"), JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }));
  const pinnedSubArgs = await launchArgs({ cwd: sub });
  assert.equal(pinnedSubArgs[pinnedSubArgs.indexOf("--permission-mode") + 1], "plan");
  await rm(join(sub, ".claude", "settings.local.json"));
  await writeFile(join(repo, ".claude", "settings.local.json"), JSON.stringify({ permissions: { defaultMode: "manual" } }));
  assert.equal((await launchArgs({ cwd: sub })).includes("--permission-mode"), false);
  // Repo root shared settings.json is not loaded when launched from a subdir -> keep acceptEdits fallback.
  await rm(join(repo, ".claude", "settings.local.json"));
  await writeFile(join(repo, ".claude", "settings.json"), JSON.stringify({ permissions: { defaultMode: "plan" } }));
  const subSharedArgs = await launchArgs({ cwd: sub });
  assert.equal(subSharedArgs[subSharedArgs.indexOf("--permission-mode") + 1], "acceptEdits");
  // User=manual + invalid project mode -> map CLI flag to "default" (2.1.185 rejects --permission-mode manual).
  await writeFile(join(configDir, "settings.json"), JSON.stringify({ permissions: { defaultMode: "manual" } }));
  await writeFile(join(sub, ".claude", "settings.json"), JSON.stringify({ permissions: { defaultMode: "bogus" } }));
  const manualFallbackArgs = await launchArgs({ cwd: sub });
  assert.equal(manualFallbackArgs[manualFallbackArgs.indexOf("--permission-mode") + 1], "default");
});

test("Claude uses the explicit gateway for launch plans and live sessions", async (t) => {
  const root = await temporary(t), cwd = join(root, "work"), configDir = join(root, "config");
  await mkdir(cwd);
  const adapter = new ClaudeCodeAdapter();
  const entryPath = join(root, "claude");
  const environment = { configDir, env: {
    CLAUDE_CODE_USE_BEDROCK: "1",
    CLAUDE_CODE_USE_POWERSHELL_TOOL: "1",
    ANTHROPIC_BASE_URL: "https://native.example.invalid",
    ANTHROPIC_API_KEY: "native-key",
    ANTHROPIC_AUTH_TOKEN: "native-bearer",
    CLAUDE_CODE_OAUTH_TOKEN: "native-oauth",
  } };
  const nativePlan = await adapter.prepareLaunch({ entryPath, cwd, action: "new", environment });
  assert.equal(nativePlan.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, undefined);
  for (const [key, value] of Object.entries(environment.env)) assert.equal(nativePlan.env[key], value);

  // Both gateway entry points use host-managed routing and keep credentials out of the command line.
  const modelEndpoint = { baseUrl: "http://127.0.0.1:4321", apiKey: "gw-secret-key" };
  const gwPlan = await adapter.prepareLaunch({
    entryPath, cwd, action: "new", environment, modelEndpoint,
  });
  assert.equal(gwPlan.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, "1");
  assert.equal(gwPlan.env.ANTHROPIC_BASE_URL, modelEndpoint.baseUrl);
  assert.equal(gwPlan.env.ANTHROPIC_API_KEY, modelEndpoint.apiKey);
  assert.equal(gwPlan.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(gwPlan.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(gwPlan.env.CLAUDE_CODE_USE_BEDROCK, undefined);
  assert.equal(gwPlan.env.CLAUDE_CODE_USE_POWERSHELL_TOOL, "1");
  assert.ok(!gwPlan.args.join(" ").includes(modelEndpoint.apiKey));
  const inlineSettings = JSON.parse(gwPlan.args[gwPlan.args.indexOf("--settings") + 1] ?? "{}") as { env?: Record<string, string> };
  assert.deepEqual(inlineSettings, { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:4321", ANTHROPIC_AUTH_TOKEN: "" } });

  // Live sessions also retain the private settings file used by earlier CLI versions.
  const gwBin = await fakeClaude(root, `
const fs = require("node:fs");
const args = process.argv.slice(2);
const settingsPath = args[args.indexOf("--settings") + 1];
const strict = args.includes("--strict-mcp-config");
emit({ type: "system", subtype: "init", session_id: "gw-sess" });
read((msg) => {
  const payload = {
    settingsPath, strict, settings: JSON.parse(fs.readFileSync(settingsPath, "utf8")),
    hostManaged: process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST,
    hostKey: process.env.ANTHROPIC_API_KEY === "gw-secret-key",
    otherRoute: Boolean(process.env.CLAUDE_CODE_USE_BEDROCK || process.env.ANTHROPIC_AUTH_TOKEN || process.env.CLAUDE_CODE_OAUTH_TOKEN),
  };
  result([msg.uuid], { result: JSON.stringify(payload) });
});
`);
  const gwSession = await adapter.openSession({
    entryPath: gwBin,
    cwd,
    action: "new",
    environment,
    mcpServers: [],
    modelEndpoint,
  });
  t.after(() => gwSession.close());
  const gwTurn = await gwSession.send("check gateway");
  const gwInfo = JSON.parse(gwTurn.text ?? "{}") as {
    settingsPath: string; strict: boolean; settings: { env: Record<string, string> };
    hostManaged?: string; hostKey: boolean; otherRoute: boolean;
  };
  assert.equal(gwInfo.hostManaged, "1");
  assert.equal(gwInfo.hostKey, true);
  assert.equal(gwInfo.otherRoute, false);
  assert.equal(gwInfo.strict, true);
  assert.equal((await lstat(gwInfo.settingsPath)).mode & 0o777, 0o600);
  assert.deepEqual(gwInfo.settings, {
    env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:4321", ANTHROPIC_API_KEY: "gw-secret-key", ANTHROPIC_AUTH_TOKEN: "" },
  });
});
