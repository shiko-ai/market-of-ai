import * as assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ClaudeCodeAdapter } from "../dist/index.js";

const readText = (path) => readFile(path, "utf8");
const absent = (path) => assert.rejects(lstat(path), { code: "ENOENT" });
const flag = (args, name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), "shiko-claude-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fakeClaude(root, handler) {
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
  const remote = { type: "http", url: "https://example.invalid/mcp", headers: { Authorization: "Bearer http-token" } };
  const session = await adapter.openSession({ entryPath, cwd, action: "new", environment: { configDir, tempDir: join(root, "tmp") },
    extraDirs: [docs, cwd, "../docs"], systemPrompt: "Be concise", skills: [{ name: "demo", dirPath: skill }],
    mcpServers: [{ name: "stdio", transport: "stdio", ...stdio }, { name: "remote", transport: "http", url: remote.url, headers: remote.headers }] });
  t.after(() => session.close());
  await absent(stale);
  const events = [];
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
  const options = { entryPath, environment: { configDir }, nativeSessionId: session.nativeSessionId, limit: 1 };
  const live = await session.history({ limit: 1 });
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
  assert.deepEqual(await session.steer("continue", { messageId: "steer" }), { accepted: true, mode: "queued" });
  assert.deepEqual(JSON.parse((await first).text ?? ""), [["text", "first"], ["image", "base64", "image/png", 2_796_204, "AQEB"]]);
  const stopped = session.send("long tool", { messageId: "stop" });
  await assert.rejects(session.interrupt(), error => error.details?.code === "INTERRUPT_STILL_QUEUED");
  await session.interrupt();
  assert.equal((await stopped).error, "Turn interrupted.");
  assert.equal((await session.send("next")).text, "fresh");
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
  const options = { entryPath, cwd, action: "new", environment: { configDir: join(cwd, "config"), env } };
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
