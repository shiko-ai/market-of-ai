import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";
import { OpenCodeAdapter } from "./index.js";
import { OpenCodeHttpSession } from "./session.js";
import { extractOpenCodeUsage, OpenCodeTurnStream, parseProviderContextWindows } from "./transcript.js";

test("OpenCode lists provider-qualified models with the selected profile", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "shiko-open-models-")), entryPath = join(root, "opencode");
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(entryPath, [
    "#!" + process.execPath,
    `if (process.env.XDG_CONFIG_HOME !== ${JSON.stringify(root)}) process.exit(3)`,
    'if (process.argv[2] === "--version") console.log("1.19.5")',
    'else if (process.argv[2] === "models" && process.argv.length === 3) console.log("Checking models\\nfixture/base\\nrouter/vendor/other")',
    'else process.exit(4)',
  ].join("\n"), { mode: 0o755 });
  assert.deepEqual(await new OpenCodeAdapter().listModels({ entryPath, environment: { homeDir: root, configDir: root } }), {
    source: "cli", models: [{ id: "fixture/base", providerId: "fixture" }, { id: "router/vendor/other", providerId: "router" }],
  });
});

test("OpenCode CLI export and list use shared history mapping and XDG environment", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "shiko-open-history-"))), entryPath = join(root, "opencode.cjs");
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(entryPath, `#!${process.execPath}
if (process.env.XDG_DATA_HOME !== ${JSON.stringify(root)}) process.exit(3);
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "list") console.log("1 credential");
else if (args[0] === "session" && args[1] === "list") {
  const rows = [{ id: "other", directory: process.cwd() + "-outside", updated: 300 },
    { id: "ses_demo", title: "demo", directory: require("node:path").join(process.cwd(), "repo"), created: 100, updated: 200 }];
  const max = Number(args.find((arg) => arg.startsWith("--max-count="))?.split("=")[1] ?? 1);
  console.log(JSON.stringify(max < 0 ? rows : rows.slice(0, max)));
} else if (args[0] === "export" && args.includes("ses_demo")) console.log(JSON.stringify({ messages: [
    { info: { id: "user", role: "user" }, parts: [{ type: "text", text: "hello" }] },
    { info: { id: "assistant", role: "assistant" }, parts: [{ type: "tool", callID: "call", tool: "read" }] }] }));
else if (args[0] === "export" && args.includes("ses_large")) console.log(JSON.stringify({ messages: ["x".repeat(32 * 1024 * 1024)] }));
else process.exit(4);
`, { mode: 0o755 });
  const options = { entryPath, cwd: root, environment: { dataDir: root }, nativeSessionId: "ses_demo", limit: 1 };
  const adapter = new OpenCodeAdapter();
  const { targetId, displayName, kind } = adapter, installation = { targetId, displayName, kind, entryPath, available: true, version: "1.19.5" };
  assert.deepEqual(await adapter.loginStatus({ installation, environment: options.environment }), { state: "logged-in" });
  const recent = await adapter.readHistory(options), part = recent.messages[0].parts[0];
  assert.deepEqual([recent.oldestId, part.type, part.type === "tool" && part.callId], ["assistant", "tool", "call"]);
  assert.equal((await adapter.readHistory({ ...options, beforeId: recent.oldestId })).oldestId, "user");
  assert.equal((await adapter.listNativeSessions(options))[0]?.cwd, join(root, "repo"));
  assert.equal((await adapter.readHistory({ ...options, cwd: join(root, "deleted") })).oldestId, "assistant");
  await assert.rejects(adapter.readHistory({ ...options, nativeSessionId: "ses_large" }), { code: "UNAVAILABLE", message: /32 MiB/ });
  const previous = process.env.SHIKO_NATIVE_OPENCODE_DIR, path = join(root, "storage", "message", "assistant.json");
  process.env.SHIKO_NATIVE_OPENCODE_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.SHIKO_NATIVE_OPENCODE_DIR; else process.env.SHIKO_NATIVE_OPENCODE_DIR = previous; });
  const created = Date.now(), data = JSON.stringify({ role: "assistant", id: "reply", time: { created }, modelID: "gpt-5", providerID: "openai", path: { cwd: root },
    tokens: { input: 80, output: 30, reasoning: 10, cache: { read: 20, write: 2 } } });
  await mkdir(dirname(path), { recursive: true });
  await Promise.all([writeFile(path, data), writeFile(join(root, "opencode.db"), "SQLite format 3\0")]);
  const { parserVersion, scannedFiles: [{ records, mtimeMs, size }] } = await adapter.readUsage({ since: created });
  assert.deepEqual([parserVersion, records], [3, [{ id: "reply", ts: new Date(created).toISOString(), model: "gpt-5", upstreamModel: "openai/gpt-5",
    workspacePath: root, freshInputTokens: 80, outputTokens: 30, reasoningTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 2 }]]);
  const warm = await adapter.readUsage({ knownFiles: { [path]: { mtimeMs, size, parserVersion } } });
  assert.deepEqual([warm.presentFiles, warm.scannedFiles, warm.notices], [[path], [], undefined]);
  assert.deepEqual((await adapter.readUsage({ knownFiles: { [path]: { mtimeMs, size } } })).scannedFiles, [{ path, mtimeMs, size, records }]);
  for (const knownFiles of [{}, { [path]: { mtimeMs, size, parserVersion, records: 0 } }])
    assert.match((await adapter.readUsage({ since: created + 1, knownFiles })).notices?.[0] ?? "", /opencode\.db.*尚未计入/);
  assert.deepEqual(createHash("sha256").update(await readFile(path)).digest(), createHash("sha256").update(data).digest());
});

test("OpenCode live events ignore user text, merge deltas and reuse the tool call ID", () => {
  const events: HarnessTurnEvent[] = [], stream = new OpenCodeTurnStream("session", "turn", event => events.push(event));
  const part = { sessionID: "session", messageID: "assistant", id: "part", type: "text", text: "" };
  stream.handle({ type: "message.part.updated", properties: { part: { ...part, messageID: "user", text: "prompt" } } });
  stream.handle({ type: "message.updated", properties: { info: { sessionID: "session", id: "assistant", role: "assistant" } } });
  stream.handle({ type: "message.part.updated", properties: { part } });
  stream.handle({ type: "message.part.delta", properties: { sessionID: "session", partID: "part", field: "text", delta: "reply" } });
  stream.finish([{ ...part, text: "reply" }, { ...part, id: "tool", type: "tool", tool: "read", callID: "call",
    state: { status: "error", error: "File missing" } }]);
  assert.deepEqual(events.filter((event) => event.type === "text-delta"), [{ type: "text-delta", messageId: "turn", delta: "reply" }]);
  const tool = events.find((event) => event.type === "tool-update");
  assert.deepEqual([tool?.callId, tool?.output], ["call", "File missing"]);
  const u = extractOpenCodeUsage({ id: "m1", role: "assistant", providerID: "anthropic", modelID: "claude-sonnet-4-6", tokens: { input: 2000, output: 180, reasoning: 60, cache: { read: 5000, write: 100 } }, time: { created: 1000, completed: 4000 } });
  assert.deepEqual([u?.inputTokens, u?.cacheReadTokens, u?.cacheWriteTokens, u?.outputTokens, u?.reasoningTokens, u?.turnDurationMs], [2000, 5000, 100, 180, 60, 3000]);
  const w = parseProviderContextWindows({ all: [{ id: "anthropic", models: { "claude-sonnet-4-6": { id: "claude-sonnet-4-6", limit: { context: 1_000_000 } } } }] });
  assert.deepEqual([w.get("anthropic/claude-sonnet-4-6"), w.get("claude-sonnet-4-6")], [1_000_000, 1_000_000]);
  assert.equal(extractOpenCodeUsage({ id: "z", role: "assistant", tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }), undefined);
});

test("OpenCode keeps confirmed usage across zero-init cancel and honors native window shrinking per provider", async (t) => {
  const turns = [
    { info: { id: "a1", role: "assistant", providerID: "pA", modelID: "m", tokens: { input: 30_000, output: 10 } }, parts: [{ id: "p1", type: "text", text: "ok" }] },
    { info: { id: "a2", role: "assistant", providerID: "pA", modelID: "m", error: { data: { message: "cancelled" } }, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }, parts: [] },
    { info: { id: "a3", role: "assistant", providerID: "p1m", modelID: "claude-sonnet-4-6", tokens: { input: 180_000, output: 10 } }, parts: [{ id: "p3", type: "text", text: "1m" }] },
    { info: { id: "a4", role: "assistant", providerID: "p200", modelID: "claude-sonnet-4-6", tokens: { input: 180_000, output: 10 } }, parts: [{ id: "p4", type: "text", text: "200k" }] },
    { info: { id: "a5", role: "assistant", providerID: "pB", modelID: "m", tokens: { input: 18_000, output: 10 } }, parts: [{ id: "p5", type: "text", text: "nolimit" }] },
  ];
  let idx = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === "/provider") res.end(JSON.stringify({ all: [{ id: "pA", models: { m: { limit: { context: 32_000 } } } }, { id: "p1m", models: { "claude-sonnet-4-6": { limit: { context: 1_000_000 } } } }, { id: "p200", models: { "claude-sonnet-4-6": { limit: { context: 200_000 } } } }] }));
    else if (req.url === "/event") { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(); }
    else res.end(JSON.stringify(turns[idx++]));
  }).unref();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore", detached: true });
  child.unref();
  const sizeRoot = await mkdtemp(join(tmpdir(), "opencode-http-size-"));
  t.after(() => rm(sizeRoot, { recursive: true, force: true }));
  const dir = join(sizeRoot, "opencode", "storage", "message", "s");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "m.json"), "日志");
  const session = new OpenCodeHttpSession({ child, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, username: "u", password: "p", nativeSessionId: "s", sizeEnv: { XDG_DATA_HOME: sizeRoot }, requestTimeoutMs: 5000 });
  t.after(async () => { child.kill("SIGKILL"); await session.close().catch(() => {}); server.closeAllConnections(); server.close(); });
  assert.equal(await session.fileSize(), Buffer.byteLength("日志"));
  assert.deepEqual([(await session.send("1")).metrics?.contextPercent, (await session.send("2")).complete, (await session.status()).metrics?.contextPercent], [94, false, 94]);
  assert.deepEqual([(await session.send("3")).metrics?.contextPercent, (await session.send("4")).metrics?.contextWindowTokens, (await session.status()).metrics?.contextPercent], [18, 200_000, 90]);
  assert.deepEqual([(await session.send("5")).metrics?.contextWindowTokens, (await session.status()).metrics?.contextPercent], [undefined, undefined]);
  await session.close();
  assert.equal(await session.fileSize(), null);
});
