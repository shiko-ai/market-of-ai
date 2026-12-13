import * as assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { internalError, isVortexError, type HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";
import { JsonRpcPeer, LineTransport } from "@vortex-of-ai/ai-tide-core";
import { AntigravityBridgeHost } from "./bridge-host.js";
import { AntigravityDesktopAdapter } from "./index.js";
import { AntigravityDesktopSession } from "./session.js";
import { extractAntigravityMetrics, parseAntigravityTranscript, readTranscriptRange, transcriptFile,
  type AntigravityTurnInput } from "./transcript-file.js";
import { readAntigravityNativeCursor, readAntigravityTurnEvidence } from "./turn-evidence.js";

const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
const restartNotice = { type: "SYSTEM_MESSAGE",
  content: "<SYSTEM_MESSAGE>\n[Message] priority=MESSAGE_PRIORITY_LOW content=[Notice] Background tasks stopped due to server restart.\n</SYSTEM_MESSAGE>" };
const sidecarScript = fileURLToPath(new URL("./sidecar-bridge.js", import.meta.url));
const capFetchTimeout = "data:text/javascript," + encodeURIComponent(`
  const fetchDesktop = globalThis.fetch;
  globalThis.fetch = (url, init) => fetchDesktop(url, {
    ...init, signal: AbortSignal.any([init.signal, AbortSignal.timeout(400)]),
  });
`);

async function waitForBridge(bridge: AntigravityBridgeHost, connected: boolean, timeoutMs = 1_500) {
  const deadline = Date.now() + timeoutMs;
  while (bridge.connected !== connected && Date.now() < deadline) await delay(25);
  assert.equal(bridge.connected, connected);
}

test("Antigravity scopes a transcript before compacting and clears context on a missing cache read", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-ag-scope-")), file = join(dir, "transcript.jsonl");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const own = { type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 3, cache_read_tokens: 0, content: "own answer" };
  const input = (text: string) => ({ type: "SYSTEM_MESSAGE", content: `<SYSTEM_MESSAGE>\n[Message] source=test content=${text}\n</SYSTEM_MESSAGE>` });
  await writeFile(file, jsonl([input("mine"), own, input("later"), { ...own, content: "foreign ".repeat(300_000) }]));
  const scope = { input: "SYSTEM_MESSAGE" as const, payload: "mine", inputSeen: false };
  const confirmed = await readTranscriptRange(file, 0, false, scope);
  assert.deepEqual([confirmed.turnState, confirmed.content], ["ended", jsonl([own])]);
  assert.equal(extractAntigravityMetrics(confirmed.content)?.contextUsedTokens, 3);
  const partial = { ...own, status: "RUNNING" };
  const steering = { ...scope, steerPayloads: ["head owned payload tail"] };
  await writeFile(file, jsonl([input("mine"), partial, input("head owned payload tail")]));
  const steered = await readTranscriptRange(file, 0, false, steering);
  assert.deepEqual([steered.turnState, steered.content], ["steered", jsonl([partial])]);
  await writeFile(file, jsonl([input("mine"), partial, input("head\n<truncated 12 bytes>\ntail")]));
  assert.equal((await readTranscriptRange(file, 0, false, steering)).turnState, "unconfirmed");
  await writeFile(file, jsonl([input("head owned payload tail")]));
  assert.equal((await readTranscriptRange(file, 0, false, steering)).turnState, "unconfirmed");
  const wrong = await readTranscriptRange(file, 0, false, { ...scope, input: "USER_INPUT" });
  assert.deepEqual([wrong.turnState, wrong.content], ["unconfirmed", ""]);
  await writeFile(file, jsonl([input("mine"), own, { ...own, cache_read_tokens: undefined }]));
  const missing = await readTranscriptRange(file, 0, false, scope);
  assert.equal(extractAntigravityMetrics(missing.content)?.contextUsedTokens, undefined);
});

test("Antigravity skips background system messages while scoping a resumed turn", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-ag-notice-")), file = join(dir, "transcript.jsonl");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const payload = "User text containing [Notice] priority=LOW";
  const input = (text: string) => ({ type: "SYSTEM_MESSAGE",
    content: `<SYSTEM_MESSAGE>\n[Message] priority=MESSAGE_PRIORITY_HIGH content=${text}\n</SYSTEM_MESSAGE>` });
  const callback = { type: "SYSTEM_MESSAGE", role: "user",
    content: "<SYSTEM_MESSAGE>\n[Message] source=background_callback content=Task completed\n</SYSTEM_MESSAGE>" };
  const notice = { type: "SYSTEM_MESSAGE", role: "user", content: "[Notice] Ready" };
  const taskCallback = { type: "SYSTEM_MESSAGE", content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T23:08:08Z sender=6653ca6b-974f-4a35-8107-30dda07badbb/task-1377 priority=MESSAGE_PRIORITY_HIGH content=Task finished\n</SYSTEM_MESSAGE>" };
  const preambledInput = (text: string) => ({ type: "SYSTEM_MESSAGE", content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T23:04:58Z sender=system priority=MESSAGE_PRIORITY_HIGH content=${text}\n</SYSTEM_MESSAGE>` });
  const reply = { type: "PLANNER_RESPONSE", status: "DONE", content: "The resumed answer" };
  const scope = { input: "SYSTEM_MESSAGE" as const, payload, inputSeen: false };
  await writeFile(file, jsonl([callback, preambledInput(payload), restartNotice, notice, taskCallback, reply]));
  const turn = await readTranscriptRange(file, 0, false, scope);
  assert.equal(turn.turnState, "matched");
  assert.deepEqual(parseAntigravityTranscript(turn.content).map(message => [message.role, message.parts]), [
    ["assistant", [{ type: "text", text: reply.content }]],
  ]);
  await writeFile(file, jsonl([preambledInput(payload), restartNotice, taskCallback, input("Another user turn"), reply]));
  assert.equal((await readTranscriptRange(file, 0, false, scope)).turnState, "unconfirmed");
});

test("Antigravity uses the native suffix for a resumed turn and leaves unlinked parallel results unresolved", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-ag-native-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = transcriptFile("native", dir, true);
  await mkdir(dirname(file), { recursive: true });
  const previous = { step_index: 0, type: "USER_INPUT", status: "DONE", content: "earlier" };
  await writeFile(file, jsonl([previous]));
  const baseline = await readAntigravityNativeCursor("native", dir);
  assert.ok(baseline);
  const first = { type: "PLANNER_RESPONSE", status: "DONE", model: "actual",
    input_tokens: 5, cache_read_tokens: 0, output_tokens: 2 };
  const calls = [{ name: "read_file", args: "one" }, { name: "read_file", args: "two" }];
  const rows = [
    { type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\n[Message] source=test content=now\n</SYSTEM_MESSAGE>" },
    { ...first, tool_calls: calls, thinking: "x".repeat(2 * 1024 * 1024) },
    { type: "GENERIC", status: "ERROR", error: "read failed" },
    { type: "GENERIC", status: "DONE", content: "result" },
    { ...first, content: "end" },
  ].map((row, index) => ({ ...row, step_index: index + 1 }));
  await appendFile(file, jsonl(rows));
  const actual = await readAntigravityTurnEvidence("native", dir, "SYSTEM_MESSAGE", "now", baseline);
  assert.deepEqual(actual, { observedModel: "actual", turnUsage: { source: "antigravity_native_transcript_planner_steps",
    responseIds: ["step-2", "step-5"], inputTokens: 10, cachedInputTokens: 0, outputTokens: 4 } });
  const parts = parseAntigravityTranscript(jsonl(rows)).flatMap(row => row.parts).filter(part => part.type === "tool");
  assert.deepEqual(parts.map(part => part.status), ["running", "running"]);
  assert.deepEqual(await readAntigravityTurnEvidence("native", dir, "SYSTEM_MESSAGE", "other", baseline), {});
});

test("Antigravity isolates host MCP routing and preserves live and offline transcripts", { timeout: 12_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "shiko-ag-session-")), configDir = join(root, "config"), dataDir = join(root, "data");
  const nativeId = "conv-chat", compactFile = transcriptFile(nativeId, dataDir);
  const file = join(dirname(compactFile), "transcript_full.jsonl"), reply = "pong " + "中文".repeat(1800) + " 完整结尾";
  const adapter = new AntigravityDesktopAdapter({ configDir, runtimeDir: join(root, "runtime"), pollIntervalMs: 20, quitDesktopApp: async () => false });
  t.after(() => adapter.dispose().then(() => rm(root, { recursive: true, force: true })));
  assert.deepEqual([adapter.capabilities.mcp, adapter.capabilities.skills, adapter.capabilities.openDesktopDirectory], [false, true, false]);
  await assert.rejects(adapter.openSession({ entryPath: root, cwd: root, action: "new",
    mcpServers: [{ name: "custom", transport: "stdio", command: process.execPath }],
  }), { code: "NOT_SUPPORTED", details: { code: "ADAPTER_MCP_UNSUPPORTED", targetId: adapter.targetId, tools: ["custom"] } });
  const workspace = join(root, "workspace"), rangeFile = transcriptFile("conv", dataDir);
  const other = transcriptFile("other", dataDir);
  for (const dir of [configDir, dirname(file), dirname(rangeFile), dirname(other), join(dataDir, "brain", "notes..backup")])
    await mkdir(dir, { recursive: true });
  const first = Buffer.from(JSON.stringify({ id: "first", role: "user", text: "hello", cwd: join(workspace, "repo") }) + "\n");
  const second = Buffer.from(JSON.stringify({ id: "second", role: "assistant", text: "中" }) + "\n"), split = second.indexOf(Buffer.from("中")) + 1;
  await writeFile(rangeFile, Buffer.concat([first, second.subarray(0, split)]));
  const { size } = await readTranscriptRange(rangeFile);
  assert.deepEqual([size, (await readTranscriptRange(rangeFile, undefined, true)).size], [first.length, first.length]);
  await appendFile(rangeFile, second.subarray(split));
  assert.equal((await readTranscriptRange(rangeFile, size)).content, second.toString());
  const historyOptions = { entryPath: root, environment: { env: { ANTIGRAVITY_APP_DATA_DIR: dataDir } }, nativeSessionId: "conv", limit: 1 };
  const latest = await adapter.readHistory(historyOptions);
  assert.deepEqual([latest.oldestId, (await adapter.readHistory({ ...historyOptions, beforeId: latest.oldestId })).oldestId], ["second", "first"]);
  await writeFile(other, JSON.stringify({ cwd: join(root, "workspace-other") }) + "\n");
  await utimes(other, new Date(2_100_000_000_000), new Date(2_100_000_000_000));
  assert.deepEqual((await adapter.listNativeSessions({ ...historyOptions, cwd: workspace })).map(({ nativeSessionId, cwd }) => [nativeSessionId, cwd]), [["conv", join(workspace, "repo")]]);
  const mcpConfig = join(configDir, "mcp_config.json"), userMcp = { command: process.execPath, args: [join(root, "user-mcp.mjs")], env: { USER_FLAG: "keep" } };
  await writeFile(mcpConfig, JSON.stringify({ mcpServers: { user: userMcp } }), { mode: 0o600 });
  const prevData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_APP_DATA_DIR = dataDir;
  t.after(() => { if (prevData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR; else process.env.ANTIGRAVITY_APP_DATA_DIR = prevData; });
  const pluginSkill = join(configDir, "plugins", "fixture", "skills", "one");
  await mkdir(pluginSkill, { recursive: true }); await writeFile(join(pluginSkill, "SKILL.md"), "fixture");
  await writeFile(join(dataDir, "mcp_config.json"), JSON.stringify({ mcpServers: { user: { command: "other" }, "shiko-secretary": userMcp } }));
  const assets = await adapter.discoverNativeAssets();
  assert.deepEqual([assets.skills[0].origin, assets.mcps.map(({ name, config }) => [name, config]), adapter.capabilities.isolatedProfile],
    ["plugin", [["user", userMcp]], false]);

  let running = false, stallStatus = false, polls = 0, createdPrompt = "";
  const service = createServer(async (req, res) => {
    const payload = await json(req) as { prompt: { text: string }[]; conversationId: string };
    const create = req.url?.endsWith("/CreateConversation");
    if (!create && stallStatus) return;
    if (!create) polls += 1;
    if (create) createdPrompt = payload.prompt[0].text;
    const state = { runState: running || polls === 1 ? "RUN_STATE_RUNNING" : "RUN_STATE_IDLE" };
    if (create) await writeFile(compactFile, jsonl([{ type: "PLANNER_RESPONSE", content: "pong\n<truncated 8192 bytes>\n完整结尾" }]));
    if (create) await writeFile(file, jsonl([
      { id: "prompt", type: "USER_INPUT", content: payload.prompt[0].text },
      { id: "thought", type: "PLANNER_THOUGHT", content: "checking files" },
      { id: "call", type: "TOOL_CALL", name: "Read", call_id: "read", input: "file" },
      { id: "output", type: "TOOL_OUTPUT", name: "Read", call_id: "read", content: "read done" },
      { id: "failure", type: "ERROR", content: "tool warning" },
      { id: "planner", type: "PLANNER_RESPONSE", thinking: "checking pair", tool_calls: [
        { call_id: "inspect", name: "Inspect", args: { path: "src" } }, { call_id: "patch", name: "Patch", args: "p".repeat(40 * 1024) },
      ] },
      ...(polls > 0 ? [{ type: "PLANNER_RESPONSE", content: reply }] : []),
    ]));
    else if (polls === 2) await appendFile(file, jsonl([
      { id: "inspected", type: "GENERIC", tool_call_id: "inspect", status: "DONE", content: "inspected" },
      { id: "patch-failed", type: "GENERIC", tool_call_id: "patch", status: "ERROR", error: "patch failed" },
      { id: "bulk-result", type: "TOOL_OUTPUT", name: "Read", call_id: "bulk", content: "b".repeat(40 * 1024) },
      ...Array.from({ length: 60 }, (_, i) => ({ id: "tool-" + i, type: "GENERIC", content: "t".repeat(40 * 1024) })),
      { id: "reply", type: "PLANNER_RESPONSE", thinking: "summarizing", content: reply },
    ]));
    res.end(JSON.stringify(create ? { conversation: { id: nativeId, state } } : { id: payload.conversationId, state }));
  });
  await once(service.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>((resolve) => service.close(() => resolve())));
  const agentApi = join(root, "agentapi.cjs");
  await writeFile(agentApi, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] !== "send-message" || args[2] !== ${JSON.stringify(nativeId)}) process.exit(1);
const steer = args[3] === "keep going";
fs.appendFileSync(steer ? ${JSON.stringify(compactFile)} : ${JSON.stringify(file)}, [{ type: "SYSTEM_MESSAGE",
  content: "<SYSTEM_MESSAGE>\\n[Message] priority=MESSAGE_PRIORITY_HIGH content=" + args[3] + "\\n</SYSTEM_MESSAGE>" },
  ${JSON.stringify(restartNotice)},
  { type: "PLANNER_RESPONSE", status: "DONE", content: "resumed" }].map(row => JSON.stringify(row)).join("\\n") + "\\n");
if (steer) fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify({ type: "PLANNER_RESPONSE", content: "late full log" }) + "\\n");`, { mode: 0o755 });
  await adapter.bridge.start();
  const sidecar = spawn(process.execPath, ["--import", capFetchTimeout, sidecarScript, adapter.bridge.bridgeSocketPath], {
    env: { ...process.env, SHIKO_AGENTAPI_PATH: agentApi,
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:" + (service.address() as AddressInfo).port },
    stdio: ["pipe", "ignore", "ignore"],
  });
  t.after(() => { sidecar.kill("SIGKILL"); });
  await waitForBridge(adapter.bridge, true);
  const mcp = `import { JsonRpcPeer, LineTransport } from ${JSON.stringify(import.meta.resolve("@vortex-of-ai/ai-tide-core"))};
const peer = new JsonRpcPeer(new LineTransport({ input: process.stdin, output: process.stdout }));
peer.onRequest("initialize", () => ({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }));
peer.onRequest("tools/list", () => ({ tools: [{ name: "fixture" }] }));
peer.onRequest("tools/call", () => ({ content: [{ type: "text", text: process.argv[1] }] }));`;
  const options = { entryPath: root, cwd: root, environment: { env: { ANTIGRAVITY_APP_DATA_DIR: dataDir } } };
  const server = (name: "shiko-group-chat" | "shiko-secretary") =>
    ({ name, transport: "stdio" as const, command: process.execPath, args: ["--input-type=module", "--eval", mcp, name] });
  function client(name: "shiko-group-chat" | "shiko-secretary") {
    const socket = connect(adapter.bridge.mcpSocketPathFor(name));
    const peer = new JsonRpcPeer(new LineTransport({ input: socket, output: socket, onClose: () => socket.destroy() }));
    t.after(() => peer.close());
    return peer;
  }
  const group = "shiko-group-chat", secretary = "shiko-secretary", secretaryId = "conv-secretary";
  const skill = { name: "read\r\n\u0000guide", dirPath: "relative\u0085skills", description: "note\u2028" + "🧪".repeat(161) };
  const session = await adapter.openSession({ ...options, action: "new", skills: [skill], mcpServers: [server(group)] });
  t.after(() => session.close());
  const events: HarnessTurnEvent[] = [], bindings: Array<{ id: string; eventCount: number }> = [];
  session.onNativeSession!((id) => bindings.push({ id, eventCount: events.length }));
  session.onEvent((event) => events.push(event));
  assert.equal(await session.fileSize?.(), null);
  assert.deepEqual([session.nativeSessionId, (await session.send("hello")).text], [null, reply]);
  assert.equal(await session.fileSize?.(), (await stat(file)).size);
  assert.ok(events.some(event => event.type === "text-delta" && event.delta === reply));
  assert.ok(createdPrompt.startsWith("[System Instructions]\n[Mounted Skills]\n"));
  assert.ok(createdPrompt.includes(`- read guide (${resolve("relative skills", "SKILL.md")}) — note ${"🧪".repeat(155)}\n\nhello`));
  assert.deepEqual(bindings, [{ id: nativeId, eventCount: 0 }]);
  assert.deepEqual(events.filter((event) => event.type === "notice").map((event) => event.text), ["tool warning"]);
  assert.deepEqual(events.filter(event => event.type === "reasoning-delta").map(event => event.delta),
    ["checking files", "checking pair", "summarizing"]);
  const tools = events.filter(event => event.type === "tool-update");
  assert.deepEqual(tools.filter(event => event.callId === "read").map(event => [event.status, event.output]),
    [["running", undefined], ["completed", "read done"]]);
  assert.deepEqual(tools.filter(({ name, output }) => name === "Inspect" || name === "Patch" || output === "inspected" || output === "patch failed")
    .map(({ callId, name, status, output }) => [callId, name, status, output]), [
    ["inspect", "Inspect", "running", undefined], ["patch", "Patch", "running", undefined],
    ["inspect", "Inspect", "completed", "inspected"], ["patch", "Patch", "error", "patch failed"],
  ]);
  const parts = (await session.history!()).messages.flatMap(message => message.parts);
  assert.ok(parts.some((part) => part.type === "tool" && part.callId === "read" && part.output === "read done"));
  assert.ok(parts.some(part => part.type === "tool" && part.name === "Inspect" && part.input === '{"path":"src"}' && part.output === "inspected"));
  assert.ok(parts.some(part => part.type === "tool" && part.callId === "patch" && part.status === "error" && part.input?.includes("已截断")));
  assert.ok(parts.some((part) => part.type === "tool" && part.output?.includes("已截断") && Buffer.byteLength(part.output) <= 16 * 1024));
  running = true;
  await rename(file, compactFile);
  assert.equal(await session.fileSize?.(), (await stat(compactFile)).size);
  assert.deepEqual(await session.steer!("keep going"), { accepted: true, mode: "native" });
  await rename(compactFile, file);
  assert.equal(await session.fileSize?.(), (await stat(file)).size);
  const secretarySession = await adapter.openSession({ ...options, action: "resume", nativeSessionId: secretaryId, mcpServers: [server(secretary)] });
  t.after(() => secretarySession.close());
  const params = (conversationId: string) => ({ name: "fixture", _meta: { "antigravity.google/conversation_id": conversationId } });
  const groupPeer = client(group), secretaryPeer = client(secretary);
  for (const [peer, id, channel] of [[groupPeer, nativeId, group], [secretaryPeer, secretaryId, secretary]] as const)
    assert.deepEqual(await peer.call("tools/call", params(id), 1_000), { content: [{ type: "text", text: channel }] });
  assert.deepEqual(await groupPeer.call("tools/list", params(secretaryId), 1_000), { tools: [] });
  await assert.rejects(groupPeer.call("tools/call", params(secretaryId), 1_000), /No active Shiko session/);
  const installation = { targetId: adapter.targetId, displayName: adapter.displayName, kind: adapter.kind, entryPath: root, version: null, available: true };
  const reload = { action: "reload-mcp", installation, cwd: root } as const;
  const notified = Promise.all([groupPeer, secretaryPeer].map(peer => new Promise<void>(done => peer.onNotification("notifications/tools/list_changed", () => done()))));
  assert.deepEqual(await adapter.recover(reload), { recovered: true, action: reload.action });
  await notified;
  const { mcpServers } = JSON.parse(await readFile(mcpConfig, "utf8"));
  assert.deepEqual([mcpServers.user, (await stat(mcpConfig)).mode & 0o777], [userMcp, 0o600]);
  await writeFile(mcpConfig, JSON.stringify({ mcpServers: { ...mcpServers, [secretary]: userMcp } }));
  assert.deepEqual(await adapter.recover(reload), { recovered: false, action: reload.action, reason: "HOST_MCP_NAME_CONFLICT" });
  assert.deepEqual(JSON.parse(await readFile(mcpConfig, "utf8")).mcpServers[secretary], userMcp);
  const reopen = adapter.capabilities.openDesktop;
  if (reopen) await assert.rejects(adapter.recover({ ...reload, action: "reopen-desktop" }),
    { code: "FAILED_PRECONDITION", details: { code: "DESKTOP_QUIT_TIMEOUT" } });
  running = false;
  const originalPrompt = "Original system instructions", refreshed = join(root, "refreshed", "SKILL.md");
  const resumed = await adapter.openSession({ ...options, action: "resume", nativeSessionId: nativeId,
    systemPrompt: originalPrompt, skills: [{ ...skill, entryFile: refreshed }] });
  t.after(() => resumed.close());
  const offset = (await stat(file)).size;
  assert.equal((await resumed.send("resume check")).text, "resumed");
  const resumedPrompt = JSON.parse((await readTranscriptRange(file, offset)).content.split("\n", 1)[0]).content as string;
  assert.match(resumedPrompt, /\[Mounted Skills\]\n.*refreshed.*corresponding SKILL\.md/);
  assert.ok(resumedPrompt.includes(refreshed) && !resumedPrompt.includes(originalPrompt) && !resumedPrompt.includes("relative skills"));
  stallStatus = true;
  const statusWhileStalled = await resumed.status();
  assert.match(statusWhileStalled.state === "unknown" ? statusWhileStalled.reason ?? "" : "", /连接 Antigravity 桌面端超时/);
  const confirmedFromTranscript = await resumed.send("Answer even while status queries time out");
  assert.deepEqual([confirmedFromTranscript.accepted, confirmedFromTranscript.complete, confirmedFromTranscript.text],
    [true, true, "resumed"]);
  stallStatus = false;
  const withPrompt = await adapter.openSession({ ...options, action: "new", systemPrompt: `  ${originalPrompt}  `, skills: [skill] });
  t.after(() => withPrompt.close());
  assert.equal((await withPrompt.send("new with instructions")).text, reply);
  assert.ok(createdPrompt.startsWith(`[System Instructions]\n${originalPrompt}\n\n[Mounted Skills]\n`));
  const rows = Array.from({ length: 600 }, (_, i) => ({
    type: "PLANNER_RESPONSE", content: "page " + i + " " + "v".repeat(4000),
    ...(i === 599 ? { model: "gemini-4-neon-xhigh", created_at: "2026-12-03T10:00:00Z", input_tokens: 10_000, cache_read_tokens: 290_000, cache_write_tokens: 5_000, output_tokens: 400 } : {}),
  }));
  await appendFile(file, jsonl(rows));
  const bounded = await readTranscriptRange(file);
  assert.ok(bounded.truncated && Buffer.byteLength(bounded.content) <= 2 * 1024 * 1024);
  const agMetrics = extractAntigravityMetrics(bounded.content, { nowMs: Date.parse("2026-12-03T10:00:04Z") });
  assert.deepEqual([agMetrics?.contextUsedTokens, agMetrics?.contextWindowTokens, agMetrics?.contextPercent, agMetrics?.tokensPerSec, agMetrics?.speedBasis], [305_000, 1_000_000, 31, 100, "turn"]);
  const paged: string[] = [];
  let page = await session.history!({ limit: 200 });
  for (;;) {
    paged.unshift(...page.messages.flatMap(({ parts }) => parts.flatMap((part) =>
      part.type === "text" ? /^page \d+/.exec(part.text)?.[0] ?? [] : [])));
    if (!page.truncated) break;
    assert.ok(page.oldestId && page.messages.length && paged.length <= rows.length);
    page = await session.history!({ limit: 200, beforeId: page.oldestId });
  }
  assert.deepEqual(paged, rows.map((_, i) => "page " + i));
  const exited = once(sidecar, "exit");
  sidecar.stdin!.end();
  assert.deepEqual(await exited, [0, null]);
  await waitForBridge(adapter.bridge, false);
  await assert.rejects(session.send("Bridge is down"), { code: "UNAVAILABLE", message: /未连接到 Antigravity 桌面端/,
    details: { code: "NOT_SENT" } });
  await assert.rejects(adapter.openSession({ ...options, action: "new" }), { code: "UNAVAILABLE", message: /请打开 Antigravity Desktop/ });
  assert.deepEqual(await adapter.recover(reload), { recovered: false, action: reload.action, reason: "BRIDGE_DISCONNECTED",
    ...(reopen ? { suggestedAction: "reopen-desktop" } : {}) });
  assert.deepEqual((await session.history!({ limit: 1 })).messages[0].parts, [{ type: "text", text: rows.at(-1)!.content }]);
});

test("Antigravity reports a desktop timeout and exits only when the service refuses the connection", { timeout: 6_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "shiko-ag-connect-"));
  const bridge = new AntigravityBridgeHost(root);
  t.after(async () => { await bridge.close(); await rm(root, { recursive: true, force: true }); });
  await bridge.start();

  let stall = false;
  const service = createServer((_req, res) => {
    if (!stall) res.writeHead(503).end("private desktop response");
  });
  const stopService = () => new Promise<void>((done) => {
    service.close(() => done());
    service.closeAllConnections();
  });
  t.after(stopService);
  await once(service.listen(0, "127.0.0.1"), "listening");
  const sidecar = spawn(process.execPath, ["--import", capFetchTimeout, sidecarScript, bridge.bridgeSocketPath], {
    env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:" + (service.address() as AddressInfo).port,
      SHIKO_AGENTAPI_PATH: join(root, "missing-agentapi") },
    stdio: "ignore",
  });
  t.after(() => { sidecar.kill("SIGKILL"); });
  await waitForBridge(bridge, true);
  await assert.rejects(bridge.callBridge("conversation.send", { conversationId: "fixture", text: "not launched" }), {
    code: "UNAVAILABLE", message: /未能接收该条消息/, details: { code: "NOT_SENT" },
  });
  await assert.rejects(bridge.callBridge("conversation.get", { conversationId: "fixture" }), (error: unknown) =>
    isVortexError(error) && error.code === "UNAVAILABLE" && error.details?.status === 503 &&
    !error.message.includes("private desktop response"));
  stall = true;
  await assert.rejects(bridge.callBridge("conversation.create", { prompt: "fixture" }), (error: unknown) =>
    isVortexError(error) && /连接 Antigravity 桌面端超时/.test(error.message) && error.details?.code !== "NOT_SENT");
  assert.equal(bridge.connected, true);

  await stopService();
  const exited = once(sidecar, "exit");
  await assert.rejects(bridge.callBridge("conversation.create", { prompt: "fixture" }), {
    code: "UNAVAILABLE", message: /无法连接 Antigravity 桌面端/, details: { code: "NOT_SENT" },
  });
  assert.deepEqual(await exited, [0, null]);
  await waitForBridge(bridge, false);
});

test("Antigravity drops a sidecar whose original parent exits and accepts a fresh bridge", { timeout: 9_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "shiko-ag-parent-"));
  const bridge = new AntigravityBridgeHost(root);
  t.after(async () => { await bridge.close(); await rm(root, { recursive: true, force: true }); });
  await bridge.start();
  const parent = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, process.argv.slice(1), { stdio: "ignore" });
    process.stdin.on("end", () => process.exit(0));
    process.stdin.resume();
  `, sidecarScript, bridge.bridgeSocketPath], { stdio: ["pipe", "ignore", "ignore"] });
  t.after(() => { parent.kill("SIGKILL"); });
  await waitForBridge(bridge, true);
  const exited = once(parent, "exit");
  parent.stdin!.end();
  assert.deepEqual(await exited, [0, null]);
  await waitForBridge(bridge, false, 6_000);

  const socket = connect(bridge.bridgeSocketPath);
  t.after(() => socket.destroy());
  const replacement = new JsonRpcPeer(new LineTransport({ input: socket, output: socket }));
  replacement.onRequest("conversation.create", () => {
    throw internalError("ConversationService/CreateConversation failed (HTTP 503): private legacy response");
  });
  replacement.onRequest("conversation.send", () => { socket.destroy(); });
  await waitForBridge(bridge, true);
  await assert.rejects(bridge.callBridge("conversation.create", { prompt: "fixture" }), (error: unknown) =>
    isVortexError(error) && /未能完成请求/.test(error.message) &&
    !error.message.includes("private legacy response") && error.details?.status === 503);
  // The request reached the peer but lost its reply. Retrying could send it twice.
  await assert.rejects(bridge.callBridge("conversation.send", { conversationId: "fixture", text: "already sent" }),
    (error: unknown) => isVortexError(error) && error.code === "UNAVAILABLE" &&
      /连接已中断/.test(error.message) && error.details?.code !== "NOT_SENT");
});

test("Antigravity warns once when ask_question stalls and cleans up on completion or close", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-ag-watch-")), file = join(dir, "transcript.jsonl");
  t.after(() => rm(dir, { recursive: true, force: true }));
  let content = "", runState = "RUN_STATE_RUNNING";
  const host = { connected: true, registerMcp() {}, unregisterMcp() {}, untrackMcpProxy() {},
    async callBridge(method: string, params: { offset: number; turnInput: AntigravityTurnInput; turnPayload: string; turnInputSeen: boolean }) {
      if (method === "conversation.create") return { conversationId: "c1" };
      if (method === "conversation.get") return { state: { runState } };
      if (method === "conversation.turnEvidence") return {};
      await writeFile(file, content);
      return readTranscriptRange(file, params.offset, false, { input: params.turnInput, payload: params.turnPayload, inputSeen: params.turnInputSeen });
    },
  } as never;
  const session = new AntigravityDesktopSession(host, null, undefined, undefined, 10, undefined, undefined, 30);
  t.after(() => session.close());
  const notices: Extract<HarnessTurnEvent, { type: "notice" }>[] = [];
  session.onEvent((e) => { if (e.type === "notice") notices.push(e); });
  const question = (id: string, status = "running") => ({ id, type: "TOOL_CALL", status, name: "default_api:ask_question",
    input: { question: id === "stuck" ? "Target env?" : id, options: ["Staging", "Prod"] } });
  content = jsonl([{ id: "u", type: "USER_INPUT", content: "hi" }, question("stuck"), question("pending", "pending"),
    question("fast"), { id: "done", type: "TOOL_OUTPUT", tool_call_id: "fast", output: "A" },
    question("failing"), { id: "failed", type: "TOOL_ERROR", tool_call_id: "failing", error: "cancelled" },
    { id: "other", type: "TOOL_CALL", name: "ask_question_history" }]);
  const turn = session.send("hi", { messageId: "m1" });
  await delay(65);
  assert.deepEqual([notices.length, notices[0]?.level], [1, "warn"]);
  assert.match(notices[0].text, /Target env\?[\s\S]*Staging[\s\S]*Prod[\s\S]*请前往 Antigravity 原生窗口确认。$/);
  content += jsonl([{ id: "p2", type: "PLANNER_RESPONSE", tool_calls: [{ id: "late", name: "ask_question", args: "broken{" }] },
    { id: "r1", type: "PLANNER_RESPONSE", content: "done" }]);
  runState = "RUN_STATE_IDLE"; await turn; await delay(50); assert.equal(notices.length, 1);
});

test("a native steer can take over a live send before its final reply", { timeout: 5_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-ag-steer-handoff-")), file = join(dir, "transcript.jsonl");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(file, "");
  const rows: unknown[] = [];
  let reading!: () => void, steered!: () => void;
  const firstRead = new Promise<void>(resolve => { reading = resolve; });
  const steerWritten = new Promise<void>(resolve => { steered = resolve; });
  const host = { connected: true, unregisterMcp() {},
    async callBridge(method: string, params: { text: string; offset?: number; statOnly?: boolean;
      turnInput?: AntigravityTurnInput; turnPayload: string; turnInputSeen: boolean; turnSteerPayloads?: string[] }) {
      if (method === "conversation.get") return { state: { runState: "RUN_STATE_RUNNING" } };
      if (method === "conversation.nativeTranscriptCursor") return undefined;
      if (method === "conversation.send") {
        rows.push({ type: "SYSTEM_MESSAGE", content: `<SYSTEM_MESSAGE>\n[Message] source=test content=${params.text}\n</SYSTEM_MESSAGE>` });
        await writeFile(file, jsonl(rows));
        if (rows.length === 2) steered();
        return { submitted: true };
      }
      assert.equal(method, "conversation.transcript");
      if (params.turnInput && !params.turnSteerPayloads?.length) {
        reading();
        await steerWritten;
      }
      return readTranscriptRange(file, params.offset, params.statOnly, params.turnInput ? {
        input: params.turnInput, payload: params.turnPayload, inputSeen: params.turnInputSeen, steerPayloads: params.turnSteerPayloads,
      } : undefined);
    },
  } as unknown as AntigravityBridgeHost;
  const session = new AntigravityDesktopSession(host, "fixture", undefined, undefined, 5);
  t.after(() => session.close());
  const sending = session.send("first");
  await firstRead;
  const [original, steering] = await Promise.all([sending, session.steer("second")]);
  assert.deepEqual([original.accepted, original.complete, steering.accepted], [true, true, true]);
});

function steerFixture(t: TestContext, confirmationMs?: number) {
  const state = { connected: true, idle: false, text: "", beforeRead: () => {} };
  const submit = t.mock.fn(() => ({ submitted: true }));
  const read = t.mock.fn(() => {
    state.beforeRead();
    const content = state.text ? jsonl([{ type: "USER_INPUT", content: state.text }]) : "";
    return { content, size: Buffer.byteLength(content), start: 0 };
  });
  const host = { get connected() { return state.connected; }, unregisterMcp() {},
    async callBridge(method: string, params: { statOnly?: boolean }) {
      if (method === "conversation.get") return { state: { runState: state.idle ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING" } };
      if (method === "conversation.send") return submit();
      return params.statOnly ? { size: 0 } : read();
    },
  } as unknown as AntigravityBridgeHost;
  const session = new AntigravityDesktopSession(host, "fixture", undefined, undefined, 2, undefined, undefined, undefined, confirmationMs);
  const notices: HarnessTurnEvent[] = [];
  session.onEvent(event => { if (event.type === "notice") notices.push(event); });
  t.after(() => session.close());
  return { state, session, submit, read, notices };
}

test("steer confirms a delayed input on the final read after the idle grace period", async t => {
  const { state, session, submit, read } = steerFixture(t);
  let now = Date.now(), reads = 0;
  t.mock.method(Date, "now", () => now);
  state.beforeRead = () => {
    if (++reads === 1) { now += 6_000; state.idle = true; }
    else if (reads === 2) now += 4_000;
    else state.text = "continue";
  };
  assert.deepEqual(await session.steer("continue"), { accepted: true, mode: "native" });
  assert.deepEqual([submit.mock.callCount(), read.mock.callCount()], [1, 3]);
});

test("steer confirms a late transcript after the calling RPC ends", async t => {
  const { state, session, submit, notices } = steerFixture(t, 0), rpc = new AbortController();
  assert.deepEqual(await session.steer("continue", { messageId: "late", signal: rpc.signal }),
    { accepted: false, outcome: "unverified", reason: "STEER_UNVERIFIED" });
  rpc.abort();
  state.text = "continue";
  await delay(35);
  assert.deepEqual(notices, [{ type: "notice", level: "info", code: "STEER_ACCEPTED", messageId: "late", text: "continue" }]);
  assert.equal(submit.mock.callCount(), 1);
});

test("closing the session stops late steering probes", async t => {
  const { state, session, submit, read, notices } = steerFixture(t, 0);
  assert.equal((await session.steer("continue", { messageId: "late" })).accepted, false);
  const reads = read.mock.callCount();
  await session.close();
  state.text = "continue";
  await delay(25);
  assert.deepEqual([read.mock.callCount(), submit.mock.callCount(), notices.length], [reads, 1, 0]);
});

test("steer fails immediately on either side of the submission boundary", async t => {
  const { state, session, submit, read } = steerFixture(t);
  state.connected = false;
  await assert.rejects(session.steer("continue"), { code: "UNAVAILABLE", details: { code: "NOT_SENT" } });
  assert.equal(submit.mock.callCount(), 0);
  state.connected = true;
  state.beforeRead = () => { state.connected = false; };
  await assert.rejects(session.steer("continue"), { code: "UNAVAILABLE", details: { deliveryUncertain: true } });
  assert.deepEqual([submit.mock.callCount(), read.mock.callCount()], [1, 1]);
});

test("Antigravity idle async-reply syncs background callbacks deterministically without duplicating send() or polling when idle", { timeout: 10_000 }, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "shiko-ag-async-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const convId = "conv-async-sync";
  const file = transcriptFile(convId, dataDir, true);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "");

  let runState = "RUN_STATE_IDLE";
  let getCalls = 0;
  const host = {
    connected: true,
    registerMcp() {},
    unregisterMcp() {},
    untrackMcpProxy() {},
    async callBridge(method: string, params: { text?: string; offset?: number; statOnly?: boolean;
      turnInput?: AntigravityTurnInput; turnPayload?: string; turnInputSeen?: boolean; turnSteerPayloads?: string[] }) {
      if (method === "conversation.get") {
        getCalls += 1;
        return { state: { runState } };
      }
      if (method === "conversation.nativeTranscriptCursor") return undefined;
      if (method === "conversation.turnEvidence") return {};
      if (method === "conversation.send") {
        await appendFile(file, jsonl([
          { type: "SYSTEM_MESSAGE", content: `<SYSTEM_MESSAGE>\n[Message] sender=system priority=MESSAGE_PRIORITY_HIGH content=${params.text}\n</SYSTEM_MESSAGE>` },
          { type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3", content: "Turn 1 acknowledged." },
        ]));
        return { submitted: true };
      }
      if (method === "conversation.transcript") {
        return readTranscriptRange(file, params.offset, params.statOnly, params.turnInput && params.turnPayload !== undefined ? {
          input: params.turnInput, payload: params.turnPayload, inputSeen: params.turnInputSeen === true, steerPayloads: params.turnSteerPayloads,
        } : undefined);
      }
      return {};
    },
  } as unknown as AntigravityBridgeHost;

  const liveFsEvents = new Set<number>();
  const fsHook = createHook({
    init(id, type) { if (type === "FSEVENTWRAP") liveFsEvents.add(id); },
    destroy(id) { liveFsEvents.delete(id); },
  }).enable();
  t.after(() => fsHook.disable());
  assert.equal(liveFsEvents.size, 0);
  const session = new AntigravityDesktopSession(host, convId, undefined, undefined, 15, undefined, dataDir);
  t.after(() => session.close());
  const asyncReplies: Extract<HarnessTurnEvent, { type: "async-reply" }>[] = [];
  session.onEvent((event) => {
    if (event.type === "async-reply") asyncReplies.push(event);
  });

  // 1. Ordinary send() must not produce a duplicate async-reply.
  const turn1 = await session.send("Run background task", { messageId: "m1" });
  assert.equal(turn1.text, "Turn 1 acknowledged.");
  await delay(60);
  assert.equal(asyncReplies.length, 0);

  // 2. Idle session with no transcript writes performs zero background runState polls (P-1a).
  const pollsBeforeIdleWait = getCalls;
  await delay(80);
  assert.equal(getCalls, pollsBeforeIdleWait);

  // 3. Background callback + tool call + partial streaming must NOT emit prematurely.
  const task1Offset = (await stat(file)).size;
  runState = "RUN_STATE_RUNNING";
  await appendFile(file, jsonl([
    { type: "SYSTEM_MESSAGE", content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-08T15:31:25Z sender=${convId}/task-101 priority=MESSAGE_PRIORITY_HIGH content=Task 101 finished\n</SYSTEM_MESSAGE>` },
    { type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3", content: "Checking output...", tool_calls: [{ id: "tc-1", name: "read_file" }] },
    { type: "GENERIC", tool_call_id: "tc-1", status: "DONE", content: "ok" },
    { type: "PLANNER_RESPONSE", status: "RUNNING", model: "gemini-3", content: "Partial stream..." },
  ]));
  await delay(70);
  assert.equal(asyncReplies.length, 0);

  // 4. Final DONE reply written while runState is still RUNNING waits until RUN_STATE_IDLE without needing another file write.
  await appendFile(file, jsonl([
    { type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3", input_tokens: 500, cache_read_tokens: 1500, output_tokens: 40, content: "Background task 101 conclusion." },
  ]));
  await delay(50);
  assert.equal(asyncReplies.length, 0);
  runState = "RUN_STATE_IDLE";
  const waitUntil = async (pred: () => boolean, timeoutMs = 1_500) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred() && Date.now() < deadline) await delay(15);
    assert.ok(pred(), "Timed out waiting for async-reply");
  };
  await waitUntil(() => asyncReplies.length === 1);
  assert.equal(asyncReplies[0].type, "async-reply");
  assert.equal(asyncReplies[0].replyId, `ag-async:${convId}:${task1Offset}`);
  assert.equal(asyncReplies[0].text, "Background task 101 conclusion.");
  assert.equal(asyncReplies[0].servedModel, "gemini-3");
  assert.deepEqual(
    [
      asyncReplies[0].metrics?.model,
      asyncReplies[0].metrics?.contextUsedTokens,
      asyncReplies[0].metrics?.contextWindowTokens,
      asyncReplies[0].metrics?.contextPercent,
    ],
    ["gemini-3", 2000, 1_000_000, 0],
  );

  // 5. Multiple sequential callbacks + external desktop turn sealed in one burst emit both callbacks in order and ignore desktop USER_INPUT & restartNotice.
  const batchBase = (await stat(file)).size;
  const cbA = jsonl([
    { type: "SYSTEM_MESSAGE", content: `<SYSTEM_MESSAGE>\n[Message] source=background_callback content=Subagent A finished\n</SYSTEM_MESSAGE>` },
    { type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3", content: "Subagent A conclusion." },
  ]);
  const cbBOffset = batchBase + Buffer.byteLength(cbA);
  const cbB = jsonl([
    { type: "SYSTEM_MESSAGE", content: `<SYSTEM_MESSAGE>\n[Message] sender=${convId}/task-202 priority=MESSAGE_PRIORITY_HIGH content=Task 202 finished\n</SYSTEM_MESSAGE>` },
    { type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3", content: "Task 202 conclusion." },
  ]);
  const externalTurn = jsonl([
    { type: "USER_INPUT", content: "Manual desktop message" },
    restartNotice,
    { type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3", content: "Manual desktop reply" },
  ]);
  runState = "RUN_STATE_RUNNING";
  await appendFile(file, cbA + cbB + externalTurn);
  await waitUntil(() => asyncReplies.length === 3);
  assert.deepEqual(
    asyncReplies.slice(1).map(({ replyId, text }) => [replyId, text]),
    [
      [`ag-async:${convId}:${batchBase}`, "Subagent A conclusion."],
      [`ag-async:${convId}:${cbBOffset}`, "Task 202 conclusion."],
    ],
  );
  runState = "RUN_STATE_IDLE";
  await delay(60);
  assert.equal(asyncReplies.length, 3);

  // 6. close() releases fs.watch and timers completely with zero lingering handles or late events.
  assert.equal(liveFsEvents.size, 1);
  await session.close();
  await delay(20);
  assert.equal(liveFsEvents.size, 0);
  const pollsAfterClose = getCalls;
  await appendFile(file, jsonl([
    { type: "SYSTEM_MESSAGE", content: `<SYSTEM_MESSAGE>\n[Message] sender=${convId}/task-999 priority=MESSAGE_PRIORITY_HIGH content=Late task\n</SYSTEM_MESSAGE>` },
    { type: "PLANNER_RESPONSE", status: "DONE", content: "Late reply after close" },
  ]));
  await delay(80);
  assert.equal(asyncReplies.length, 3);
  assert.equal(getCalls, pollsAfterClose);
});

async function waitForAsyncReply(pred: () => boolean) {
  const deadline = Date.now() + 1_500;
  while (!pred() && Date.now() < deadline) await delay(15);
  assert.ok(pred(), "Timed out waiting for async-reply");
}

const turnPayload = "Run background task";
const doneReply = (content: string) => ({ type: "PLANNER_RESPONSE", status: "DONE", content });
const backgroundCallback = (content: string) => ({ type: "SYSTEM_MESSAGE", source: "background_callback", content });

async function activeCallbackFixture(t: TestContext, output: string, resumed = false) {
  const dataDir = await mkdtemp(join(tmpdir(), "shiko-ag-active-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const conversationId = "active-callback";
  const file = transcriptFile(conversationId, dataDir, true);
  await mkdir(dirname(file), { recursive: true });
  const history = resumed ? jsonl([{ type: "USER_INPUT", content: "先前任务" }]) : "";
  await writeFile(file, history);
  const desktop = { runState: "RUN_STATE_IDLE", beforePoll: async () => {}, beforeRead: (_offset?: number) => {} };
  const host = {
    connected: true,
    unregisterMcp() {},
    async callBridge(method: string, params: { prompt?: string; text?: string; offset?: number; statOnly?: boolean;
      turnInput?: AntigravityTurnInput; turnPayload?: string; turnInputSeen?: boolean; turnSteerPayloads?: string[] }) {
      if (method === "conversation.get") {
        await desktop.beforePoll();
        return { state: { runState: desktop.runState } };
      }
      if (method === "conversation.create") {
        await appendFile(file, jsonl([{ type: "USER_INPUT", content: params.prompt }]) + output);
        return { conversationId };
      }
      if (method === "conversation.send") {
        await appendFile(file, jsonl([{ type: "SYSTEM_MESSAGE",
          content: `<SYSTEM_MESSAGE>\n[Message] sender=system priority=MESSAGE_PRIORITY_HIGH content=${params.text}\n</SYSTEM_MESSAGE>` }]) + output);
        return { submitted: true };
      }
      if (method === "conversation.nativeTranscriptCursor" || method === "conversation.turnEvidence") return {};
      assert.equal(method, "conversation.transcript");
      const scope = params.turnInput && params.turnPayload !== undefined ? {
        input: params.turnInput, payload: params.turnPayload, inputSeen: params.turnInputSeen === true, steerPayloads: params.turnSteerPayloads,
      } : undefined;
      if (scope) desktop.beforeRead(params.offset);
      return { ...await readTranscriptRange(file, params.offset, params.statOnly, scope), full: true };
    },
  } as unknown as AntigravityBridgeHost;
  const session = new AntigravityDesktopSession(host, resumed ? conversationId : null, undefined, undefined, 5, undefined, dataDir);
  t.after(() => session.close());
  const events: HarnessTurnEvent[] = [];
  session.onEvent((event) => events.push(event));
  const asyncReplies = () => events.filter(event => event.type === "async-reply").map(({ replyId, text }) => [replyId, text]);
  return { session, desktop, file, beforeOffset: Buffer.byteLength(history), conversationId, events, asyncReplies };
}

test("Antigravity splits a background callback written in the next active poll at its UTF-8 byte offset", { timeout: 5_000 }, async t => {
  const main = { ...doneReply("中文主回答 🧪"), model: "gemini-3", input_tokens: 10, cache_read_tokens: 5 };
  const followUp = { ...doneReply("L2217 后台补充"), model: "gemini-3", input_tokens: 100, cache_read_tokens: 25 };
  const callback = jsonl([backgroundCallback("L2216 Task finished"), followUp]);
  const { session, desktop, file, beforeOffset, conversationId, events, asyncReplies } =
    await activeCallbackFixture(t, jsonl([main]).replaceAll("\n", "\r\n"), true);
  let callbackOffset: number | undefined;
  let failedRecheck = false, pollsAfterCallback = 0;
  desktop.runState = "RUN_STATE_RUNNING";
  desktop.beforePoll = async () => {
    if (callbackOffset !== undefined) {
      // Leave the turn running through the first recheck and its retry.
      if (++pollsAfterCallback === 2) desktop.runState = "RUN_STATE_IDLE";
    } else if (events.some(event => event.type === "text-delta" && event.delta === main.content)) {
      callbackOffset = (await stat(file)).size;
      await appendFile(file, callback);
    }
  };
  desktop.beforeRead = offset => {
    if (!failedRecheck && callbackOffset !== undefined && offset === beforeOffset && desktop.runState === "RUN_STATE_RUNNING") {
      failedRecheck = true;
      throw new Error("Temporary transcript read failure");
    }
  };

  const result = await session.send(turnPayload);
  assert.ok(failedRecheck);
  assert.equal(result.text, main.content);
  assert.equal(result.metrics?.contextUsedTokens, 15);
  assert.deepEqual(events.filter(event => event.type === "text-delta").map(event => event.delta), [main.content]);
  assert.ok(events.every(event => event.type !== "metrics" || event.metrics.contextUsedTokens === 15));
  assert.equal(desktop.runState, "RUN_STATE_RUNNING");
  assert.ok(callbackOffset !== undefined);
  const range = await readTranscriptRange(file, beforeOffset, false, { input: "SYSTEM_MESSAGE", payload: turnPayload, inputSeen: false });
  assert.deepEqual([range.turnState, range.end, range.size], ["ended", callbackOffset, callbackOffset + Buffer.byteLength(callback)]);
  await waitForAsyncReply(() => asyncReplies().length >= 1);
  const expected = [[`ag-async:${conversationId}:${callbackOffset}`, followUp.content]];
  assert.deepEqual(asyncReplies(), expected);
  await delay(50);
  assert.deepEqual(asyncReplies(), expected);
});

test("Antigravity hands off consecutive callbacks from an active turn in transcript order", async t => {
  const main = doneReply("Main response"), replyA = doneReply("Task A response 🧪"), replyB = doneReply("Task B response");
  const a = jsonl([backgroundCallback("Task A finished"), replyA]);
  const b = jsonl([backgroundCallback("Task B finished"), replyB]);
  const { session, file, conversationId, asyncReplies } = await activeCallbackFixture(t, jsonl([main]) + a + b);
  assert.equal((await session.send(turnPayload)).text, main.content);
  const offset = (await stat(file)).size - Buffer.byteLength(a + b);
  await waitForAsyncReply(() => asyncReplies().length >= 2);
  assert.deepEqual(asyncReplies(), [
    [`ag-async:${conversationId}:${offset}`, replyA.content],
    [`ag-async:${conversationId}:${offset + Buffer.byteLength(a)}`, replyB.content],
  ]);
});

test("Antigravity keeps a callback during a tool chain within the active turn", async t => {
  const finalReply = doneReply("Tool chain finished");
  const { session, file, asyncReplies } = await activeCallbackFixture(t, jsonl([
    { ...doneReply("Checking output"), tool_calls: [{ id: "check", name: "read_file" }] },
    backgroundCallback("Other task finished"),
    { type: "GENERIC", tool_call_id: "check", status: "DONE", content: "ok" },
    finalReply,
  ]));
  assert.equal((await session.send(turnPayload)).text, finalReply.content);
  const range = await readTranscriptRange(file, 0, false, { input: "USER_INPUT", payload: turnPayload, inputSeen: false });
  assert.equal(range.turnState, "matched");
  await delay(50);
  assert.deepEqual(asyncReplies(), []);
});

test("Antigravity scans an already written callback when the active turn completes without another write", async t => {
  const main = doneReply("Main response"), followUp = doneReply("Background response");
  const callback = jsonl([backgroundCallback("Task finished"), followUp]);
  const { session, desktop, file, conversationId, asyncReplies } = await activeCallbackFixture(t, jsonl([main]) + callback, true);
  assert.equal((await session.send(turnPayload)).text, main.content);
  let idleChecks = 0;
  desktop.beforePoll = async () => {
    if (++idleChecks === 1) throw new Error("Temporary idle status timeout");
  };
  const offset = (await stat(file)).size - Buffer.byteLength(callback);
  await waitForAsyncReply(() => asyncReplies().length >= 1);
  assert.ok(idleChecks >= 2);
  const expected = [[`ag-async:${conversationId}:${offset}`, followUp.content]];
  assert.deepEqual(asyncReplies(), expected);
  await delay(50);
  assert.deepEqual(asyncReplies(), expected);
});
