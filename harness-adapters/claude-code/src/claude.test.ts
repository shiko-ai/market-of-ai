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
