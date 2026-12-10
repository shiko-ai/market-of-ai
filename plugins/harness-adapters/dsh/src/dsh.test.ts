import assert from "node:assert/strict";
import { appendFile, lstat, mkdir, mkdtemp, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import test, { type TestContext } from "node:test";
import { zstdCompressSync } from "node:zlib";
import type { HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";
import { findPathExecutables } from "@vortex-of-ai/ai-tide-core";
import { createDshAdapter, DSH_TARGET_ID, isSupportedDshVersion, parseDshVersion } from "./index.js";
import { listDshSessions, readDshHistory } from "./history.js";
import { buildDshPatchEntries } from "./launch.js";
import { dshExtraDirs } from "./shared.js";
import { completedDshTurn } from "./turn-evidence.js";
import { readDshLogAppend, readDshLogBaseline } from "./turn-log.js";
import { mapDshSessionEvents } from "./transcript.js";
import { readUsage as readDshUsage } from "./usage.js";

const version = "0.2.1-rc.2";
async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "dsh-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("dsh finds npm-global executables outside PATH", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await temporary(t));
  const entry = join(root, ".npm-global", "bin", "dsh");
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, "", { mode: 0o755 });
  const fixtureHome = t.mock.method(createRequire(import.meta.url)("node:os"), "homedir", () => root);
  syncBuiltinESMExports();
  const previous = process.env.PATH;
  t.after(() => {
    fixtureHome.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
  });
  process.env.PATH = join(root, "path");
  const extraDirs = dshExtraDirs().filter(dir => dir.startsWith(root + sep));
  assert.deepEqual(await findPathExecutables(["dsh"], { extraDirs }), [entry]);
});

test("dsh lists configured providers with the selected home settings overriding profile defaults", async t => {
  const root = await temporary(t);
  const acpProfile = join(root, "profiles", "acp");
  await mkdir(acpProfile, { recursive: true });
  await writeFile(join(acpProfile, "cordis.patch.yml"), [
    "- id: llm-pi-ai", "  config:", "    providers:",
    "      chosen:", "        models: [{ id: original }]",
    "      router:", "        models: [{ id: 'vendor/model' }]",
  ].join("\n"));
  await writeFile(join(root, "cordis.patch.yml"), [
    "---", "- id: llm-pi-ai", "  config:", "    providers:",
    "      chosen:", "        apiKey: fixture-credential", "        models: [{ id: override, name: 'Profile model' }]", "...",
  ].join("\n"));
  assert.deepEqual(await createDshAdapter().listModels({ entryPath: process.execPath, environment: { configDir: root } }), {
    source: "config", models: [
      { id: "chosen/override", providerId: "chosen", label: "Profile model" },
      { id: "router/vendor/model", providerId: "router" },
    ],
  });
});

test("dsh discovery accepts supported releases and rejects other CLIs and old versions", async (t) => {
  assert.deepEqual([version + "\n", "dsh v1.0.0", "opencode v2.3.2"].map(parseDshVersion), [version, "1.0.0", null]);
  assert.deepEqual([version, "0.2.0", "1.0.0", "0.1.9"].map(isSupportedDshVersion), [true, true, true, false]);
  const root = await temporary(t), adapter = createDshAdapter();
  for (const [release, available] of [[version, true], ["0.1.5", false]] as const) {
    const entry = join(root, "dsh-" + release);
    await writeFile(entry, `#!${process.execPath}\nif (process.argv.includes("--help")) console.log("Usage: dsh --profile acp"); else console.log(${JSON.stringify(release)});\n`, { mode: 0o755 });
    const result = await adapter.probe(entry);
    assert.deepEqual([result.targetId, result.version, result.available], [DSH_TARGET_ID, release, available]);
    if (!available) assert.match(result.reason ?? "", />=0\.2\.0/);
  }
  const nonAcp = join(root, "dsh-other");
  await writeFile(nonAcp, `#!${process.execPath}\nif (process.argv.includes("--help")) process.exit(1); else console.log(${JSON.stringify(version)});\n`, { mode: 0o755 });
  assert.deepEqual([(await adapter.probe(nonAcp)).available, (await adapter.probe(nonAcp)).reason], [false, "ACP_UNSUPPORTED"]);
});

test("dsh shares isolated login and managed patches while keeping local links and permission mode", async (t) => {
  const cwd = await temporary(t), [nativeDir, harnessDir, own] = ["native", "member", "own"].map(dir => join(cwd, dir));
  const patches = (dir: string) => [join(dir, "cordis.patch.yml"), join(dir, "profiles", "acp", "cordis.patch.yml")];
  await Promise.all([nativeDir, harnessDir, own].map(dir => mkdir(join(dir, "profiles", "acp"), { recursive: true })));
  const [source, managed, local] = [nativeDir, harnessDir, own].map(patches);
  const adapter = createDshAdapter(), entryPath = join(cwd, "dsh");
  const installation = { targetId: DSH_TARGET_ID, displayName: "dsh", kind: "cli" as const, entryPath, version, available: true };
  const { environment } = await adapter.resolveLocation({ installation, harnessDir });
  const status = () => adapter.loginStatus({ installation, environment });
  const share = (target = harnessDir) => adapter.shareLogin({ nativeDir, harnessDir: target });
  assert.equal(environment.env?.DSH_HOME, harnessDir);
  assert.deepEqual(await status(), { state: "logged-out" });
  await Promise.all([writeFile(join(nativeDir, ".credentials.yaml"), "refs:\n  DEEPSEEK_API_KEY: fixture\n", { mode: 0o600 }),
    writeFile(managed[1], "# Your patch layer\n[]\n"), ...source.map(path => writeFile(path, "- id: sandbox-policy\n  config:\n    mode: read-only\n"))]);
  await share();
  assert.deepEqual(await status(), { state: "logged-in" });
  assert.deepEqual(await Promise.all(managed.map(async path => (await lstat(path)).isSymbolicLink())), [true, true]);
  const previous = process.env.DSH_PERMISSION_MODE;
  process.env.DSH_PERMISSION_MODE = "danger-full-access";
  t.after(() => { if (previous === undefined) delete process.env.DSH_PERMISSION_MODE; else process.env.DSH_PERMISSION_MODE = previous; });
  const plan = await adapter.prepareLaunch({ entryPath, cwd, action: "resume", nativeSessionId: "s1", environment });
  assert.equal(plan.env.DSH_PERMISSION_MODE, "danger-full-access");
  for (const unsupported of ["read-only", "edits"] as const) {
    await assert.rejects(
      adapter.prepareLaunch({ entryPath, cwd, action: "resume", nativeSessionId: "s1", environment, permissionMode: unsupported }),
      { code: "FAILED_PRECONDITION", message: /does not support identity permission mode/ },
    );
    await assert.rejects(
      adapter.openSession({ entryPath, cwd, action: "new", environment, permissionMode: unsupported }),
      { code: "FAILED_PRECONDITION", message: /does not support identity permission mode/ },
    );
  }
  const restrictedPlan = await adapter.prepareLaunch({
    entryPath, cwd, action: "resume", nativeSessionId: "s1", environment, omitTools: true, permissionMode: "full-access",
  });
  assert.equal(restrictedPlan.env.DSH_PERMISSION_MODE, undefined);
  delete process.env.DSH_PERMISSION_MODE;
  for (const permissionMode of ["inherit", "full-access"] as const) {
    const launch = await adapter.prepareLaunch({ entryPath, cwd, action: "resume", nativeSessionId: "s1", environment, permissionMode });
    assert.equal(launch.env.DSH_PERMISSION_MODE, permissionMode === "full-access" ? "danger-full-access" : undefined);
  }
  const dotfile = join(cwd, "dotfile.yml"), custom = join(cwd, "custom.yml");
  for (const path of [dotfile, custom]) await writeFile(path, "- id: fixture\n");
  await rm(source[0]);
  await symlink(dotfile, source[0]);
  await share();
  const target = await realpath(dotfile);
  assert.equal(await readlink(managed[0]), target);
  await Promise.all([symlink(target, local[0]), symlink(custom, local[1])]);
  const ownedLinks = async () => assert.deepEqual(await Promise.all(local.map(path => readlink(path))), [target, custom]);
  await share(own);
  await ownedLinks();
  await Promise.all(source.map(path => rm(path)));
  await Promise.all([share(), share(own)]);
  for (const path of managed) await assert.rejects(lstat(path), { code: "ENOENT" });
  await ownedLinks();
});

test("dsh launch keeps the gateway key out of patches and adds prompt and skill configuration", () => {
  const env: Record<string, string> = {};
  const entries = buildDshPatchEntries({ entryPath: "dsh", cwd: tmpdir(), action: "new", systemPrompt: "identity",
    skills: [{ name: "review", dirPath: join(tmpdir(), "review") }],
    modelEndpoint: { providerId: "custom-gw", protocol: "anthropic-messages", baseUrl: "http://127.0.0.1:18321/g/fixture/v1/", apiKey: "fixture-key",
      defaultModelId: "claude-sonnet", models: [{ id: "claude-sonnet" }] } }, env);
  assert.equal(env.VORTEX_DSH_MODEL_KEY, "fixture-key");
  assert.doesNotMatch(JSON.stringify(entries), /fixture-key/);
  const patch = entries.find(entry => entry.id === "llm-pi-ai")?.config as
    { providers: { "custom-gw": { baseURL: string } } };
  assert.equal(new URL(patch.providers["custom-gw"].baseURL + "/v1/messages").pathname, "/g/fixture/v1/messages");
  for (const id of ["llm-pi-ai", "agent-default-model", "system-prompt", "skill-filesystem"]) assert.ok(entries.some(entry => entry.id === id), id);
});

test("dsh reads multi-frame zstd transcripts and filters discovery by project", async (t) => {
  const root = await temporary(t), entryPath = join(root, "dsh"), environment = { dataDir: root, env: { DSH_HOME: root } };
  const frame = (...rows: object[]) => zstdCompressSync(Buffer.from(rows.map(row => JSON.stringify(row)).join("\n") + "\n"));
  const [id, otherId] = ["11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222"];
  const cwd = join(root, "project-a"), time = 1_760_000_000_000;
  const userText = { type: "text", text: "Hello dsh" };
  const turns = frame(
    { type: "user/message", seq: 1, time, data: { id: "u1", role: "user", content: [userText] } },
    { type: "assistant/message", seq: 2, time, data: { message: { id: "a1", role: "assistant", content: [
      { type: "reasoning", text: "Thinking..." }, { type: "tool-call", id: "tc1", name: "bash", arguments: { cmd: "ls" } }, { type: "text", text: "Done!" },
    ] } } },
    { type: "tool/result", seq: 3, time, data: { message: { id: "tr1", role: "tool", toolCallId: "tc1", isError: false, content: [{ type: "text", text: "file.txt" }] } } },
  );
  for (const [nativeId, project] of [[id, cwd], [otherId, join(root, "project-b")]]) {
    const archive = join(nativeId === id ? root : join(root, "sessions"), nativeId, "session-" + nativeId);
    await mkdir(archive, { recursive: true });
    const head = frame({ type: "session", version: 4, id: nativeId, createdAt: time, cwd: project });
    await writeFile(join(archive, "session.v4.jsonl.zstd"), nativeId === id ? Buffer.concat([head, turns]) : head);
  }
  await symlink(join(root, id), join(root, "sessions", id), "dir");
  assert.deepEqual((await listDshSessions({ entryPath, cwd, environment })).map(row => row.nativeSessionId), [id]);
  const { messages } = await readDshHistory({ entryPath, nativeSessionId: id, environment });
  assert.deepEqual([messages.map(({ role }) => role), messages[0].parts], [["user", "assistant"], [userText]]);
  const [reasoning, tool] = messages[1].parts;
  assert.equal(tool.type, "tool");
  assert.deepEqual([reasoning.type, tool.status, tool.output], ["reasoning", "completed", "file.txt"]);
});

test("dsh streams reasoning and tool updates, approving only MCP calls identified by update.title", async (t) => {
  const cwd = await temporary(t), entryPath = join(cwd, "dsh");
  await writeFile(entryPath, `#!${process.execPath}
import { serveAcp } from ${JSON.stringify(new URL("../../test/acp.mjs", import.meta.url).href)};
const { peer, on, update, prompt } = await serveAcp(${JSON.stringify(import.meta.resolve("@vortex-of-ai/ai-tide-core"))});
on("new", () => ({ sessionId: "dsh-s1", configOptions: [] }));
prompt(async sessionId => {
  update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "plan" } });
  const outcomes = [];
  for (const title of ["mcp__shiko-group-chat__send_message", "bash"]) {
    const toolCallId = "tc-" + outcomes.length;
    update(sessionId, { sessionUpdate: "tool_call", toolCallId, title, status: "in_progress", rawInput: { path: "a.ts" } });
    outcomes.push(await peer.call("session/request_permission", { sessionId, toolCall: { toolCallId },
      options: ["allow_once", "reject_once"].map(kind => ({ optionId: kind, kind })) }));
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput: "ok" });
  }
  return JSON.stringify(outcomes);
});
`, { mode: 0o755 });
  const session = await createDshAdapter().openSession({ entryPath, cwd, action: "new", environment: { dataDir: cwd },
    mcpServers: [{ name: "shiko-group-chat", transport: "stdio", command: process.execPath, args: ["-v"] }] });
  t.after(() => session.close());
  const archive = join(cwd, "sessions", "fixture", "session-dsh-s1");
  await mkdir(archive, { recursive: true });
  await writeFile(join(archive, "session.jsonl.zstd"), "legacy");
  assert.equal(await session.fileSize?.(), Buffer.byteLength("legacy"));
  await writeFile(join(archive, "session.v2.jsonl.zstd"), "old");
  await writeFile(join(archive, "session.v4.jsonl"), "new plain log");
  assert.equal(await session.fileSize?.(), Buffer.byteLength("new plain log"));
  await writeFile(join(archive, "session.v10.jsonl.zstd"), "not a zstd frame");
  assert.equal(await session.fileSize?.(), Buffer.byteLength("not a zstd frame"));
  const events: HarnessTurnEvent[] = [];
  session.onEvent(event => events.push(event));
  const result = await session.send("ping");
  const stream = events.filter(event => event.type === "reasoning-delta" || event.type === "tool-update" || event.type === "text-delta");
  assert.deepEqual(stream.map(event => event.type), ["reasoning-delta", "tool-update", "tool-update", "tool-update", "tool-update", "text-delta"]);
  assert.deepEqual(JSON.parse(result.text ?? ""), ["allow_once", "reject_once"].map(optionId => ({ outcome: { outcome: "selected", optionId } })));
});

test("dsh only attributes a new closed v4 turn and treats usage and tool evidence independently", async (t) => {
  const root = await temporary(t);
  const options = { entryPath: "dsh", nativeSessionId: "dsh-s1", environment: { env: { DSH_HOME: root } } };
  const dir = join(root, "sessions", "project", options.nativeSessionId);
  const path = join(dir, "session.v4.jsonl.zstd");
  const frame = (rows: object[]) => zstdCompressSync(Buffer.from(rows.map(row => JSON.stringify(row)).join("\n") + "\n"));
  await mkdir(dir, { recursive: true });
  await writeFile(path, frame([{ type: "session", version: 4, id: options.nativeSessionId }]));
  const before = await readDshLogBaseline(options);
  const usage = { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 5 };
  const message = { id: "response", role: "assistant", source: { model: "native" }, content: [{ type: "text", text: "ok" }] };
  const step = { turn: 1, step: 1 };
  const rows = [
    ["turn/start", { turn: 1 }], ["step/start", step],
    ["user/message", { source: { kind: "user" }, content: "test" }],
    ["assistant/message", { ...step, message, usage, stream: [
      { chunk: { type: "usage", usage } }, { chunk: { type: "finish", reason: { kind: "stop" } } },
    ] }],
    ["step/end", step], ["turn/end", { turn: 1, reason: { kind: "completed" } }],
  ].map(([type, data], seq) => ({ type, seq, time: 1_750_000_000_000 + seq, data }));
  await appendFile(path, Buffer.concat([frame(rows.slice(0, 3)), frame(rows.slice(3))]));
  const log = await readDshLogAppend(options, before);
  assert.ok(log);
  const reconcile = (acp: Record<string, unknown>[], permissionDenied = false) =>
    completedDshTurn(log, "test", { usage: acp, tools: [], permissionDenied });
  const verified = reconcile([{ used: 5 }]);
  assert.equal(verified.observedModel, "native");
  assert.equal(verified.turnUsage?.cachedInputTokens, 0);
  assert.deepEqual(verified.toolCalls, []);
  const stale = reconcile([{ used: 5, messageId: "prior" }]);
  assert.equal(stale.turnUsage, undefined);
  assert.deepEqual(stale.toolCalls, []);
  const denied = reconcile([{ used: 5 }], true);
  assert.equal(denied.turnUsage?.totalTokens, 5);
  assert.equal(denied.toolObservable, undefined);
  assert.deepEqual(completedDshTurn(log, "another prompt", { usage: [], tools: [], permissionDenied: false }), {});
  assert.equal(await readDshLogAppend(options, await readDshLogBaseline(options)), undefined);
  const localUsage = await readDshUsage(DSH_TARGET_ID, root);
  assert.equal(localUsage.scannedFiles.length, 1);
  assert.equal(localUsage.scannedFiles[0].records[0]?.freshInputTokens, 3);
  assert.equal(localUsage.scannedFiles[0].records[0]?.outputTokens, 2);
});

test("dsh history withholds a conflicting model and leaves unverified tool results pending", () => {
  const callId = "read-1";
  const assistant = { type: "assistant/message", data: {
    message: { id: "response", source: { model: "recorded-model" }, content: [{ type: "tool-call", id: callId, name: "read" }] },
    stream: [{ chunk: { type: "finish", replayState: { response: { model: "different-model" } } } }],
  } };
  const result = { role: "tool", toolCallId: callId, isError: false, source: { callId }, content: "read result" };
  const history = (...results: object[]) => mapDshSessionEvents([
    assistant, ...results.map(message => ({ type: "tool/result", data: { message } })),
  ])[0];
  for (const uncertain of [{ ...result, isError: undefined }, { ...result, source: { callId: "other" } }]) {
    const row = history(uncertain);
    assert.equal(row.observedModel, undefined);
    assert.deepEqual(row.parts[0], { type: "tool", name: "read", callId, status: "pending", input: undefined });
  }
  const [verified] = history({ ...result, source: {}, isError: true }).parts;
  const [ambiguous] = history(result, result).parts;
  assert.equal(verified.type === "tool" && verified.status, "error");
  assert.equal(ambiguous.type === "tool" && ambiguous.status, "pending");
});
