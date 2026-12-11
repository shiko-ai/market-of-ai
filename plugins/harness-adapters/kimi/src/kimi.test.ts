import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runProcess } from "@vortex-of-ai/ai-tide-core";
import { commonCliExtraDirs } from "@vortex-of-ai/ai-tide-core/adapter";
import { createKimiAdapter, KIMI_TARGET_ID, parseKimiVersion } from "./index.js";
import { readDaimonWire } from "./daimon-wire.js";
import { KimiDaimonSession } from "./daimon-session.js";
import { listKimiCliSessions, readKimiCliHistory } from "./history.js";
import { kimiGatewayConfig } from "./gateway.js";
import { prepareKimiDaimonMcp } from "./daimon-mcp.js";
import { kimiExtraDirs } from "./shared.js";

test("Kimi includes its native directory and the common CLI directories", () => {
  assert.deepEqual(kimiExtraDirs(), process.platform === "win32" ? [] : [join(homedir(), ".kimi-code", "bin"), ...commonCliExtraDirs()]);
});

test("Kimi lists model aliases and effort from the selected CLI profile", async t => {
  const root = await mkdtemp(join(tmpdir(), "kimi-models-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "kimi");
  const catalog = {
    models: {
      "chosen/alias": { provider: "chosen", model: "native-id", displayName: "Native model", supportEfforts: ["low", "high"] },
      fixed: { model: "fixed", supportEfforts: [] },
    },
    providers: [{ apiKey: "fixture-credential" }],
  };
  await writeFile(entryPath, [
    "#!" + process.execPath,
    `if (process.env.KIMI_CODE_HOME !== ${JSON.stringify(root)}) process.exit(4)`,
    'if (process.argv.slice(2).join(" ") !== "provider list --json") process.exit(5)',
    "console.log(" + JSON.stringify(JSON.stringify(catalog)) + ")",
  ].join("\n"), { mode: 0o755 });
  assert.deepEqual(await createKimiAdapter().listModels({ entryPath, environment: { homeDir: root, configDir: root } }), {
    source: "cli", models: [
      { id: "chosen/alias", providerId: "chosen", label: "Native model", reasoningEfforts: ["low", "high"] },
      { id: "fixed", reasoningEfforts: [] },
    ],
  });
});

test("Kimi passes native ACP an isolated Skills directory and releases it at close", async t => {
  const root = await mkdtemp(join(tmpdir(), "kimi-acp-skills-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "kimi"), received = join(root, "received.json");
  const skills = ["alpha", "beta"].map(name => ({ name, dirPath: join(root, name) }));
  for (const skill of skills) {
    await mkdir(skill.dirPath);
    await writeFile(join(skill.dirPath, "SKILL.md"), skill.name);
  }
  await writeFile(entryPath, [
    "#!" + process.execPath,
    'const fs = require("node:fs"), { join } = require("node:path"), { createInterface } = require("node:readline")',
    'const [flag, root, command] = process.argv.slice(2)',
    'if (flag !== "--skills-dir" || command !== "acp") process.exit(4)',
    'const mounts = fs.readdirSync(root).sort().map(name => fs.readFileSync(join(root, name, "SKILL.md"), "utf8"))',
    `fs.writeFileSync(${JSON.stringify(received)}, JSON.stringify({ root, mounts }))`,
    'createInterface({ input: process.stdin }).on("line", line => {',
    '  const { id, method } = JSON.parse(line);',
    '  if (id === undefined) return;',
    '  const result = method === "initialize" ? { protocolVersion: 1 } : { sessionId: "native" };',
    '  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));',
    '});',
  ].join("\n"), { mode: 0o755 });
  const adapter = createKimiAdapter();
  assert.equal(adapter.capabilities.skills, true);
  const session = await adapter.openSession({ entryPath, cwd: root, action: "new", skills, environment: { homeDir: root, configDir: root, tempDir: root } });
  try {
    assert.equal(await session.fileSize?.(), null);
    const dir = join(root, "sessions", "workspace", "session_native");
    await mkdir(join(dir, "agents", "main"), { recursive: true });
    await writeFile(join(dir, "state.json"), JSON.stringify({ workDir: root }));
    const wire = join(dir, "agents", "main", "wire.jsonl");
    await writeFile(wire, "日志");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志"));
    await writeFile(wire, "日志 plus");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志 plus"));
    const setup = JSON.parse(await readFile(received, "utf8"));
    assert.deepEqual(setup.mounts, ["alpha", "beta"]);
    await session.close();
    assert.equal(await session.fileSize?.(), null);
    await assert.rejects(lstat(setup.root), { code: "ENOENT" });
  } finally {
    await session.close();
  }
});

test("Kimi Daimon sizes its selected wire and returns null when missing or closed", async t => {
  const root = await mkdtemp(join(tmpdir(), "kimi-wire-size-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const wire = join(await realpath(root), "wire.jsonl");
  const plan = { command: "unused", args: [], cwd: root, env: {} };
  const session = new KimiDaimonSession(plan, { root: await realpath(root), wire, cwd: root, key: "fixture", kernelId: "fixture" });
  assert.equal(await session.fileSize(), null);
  await writeFile(wire, "日志");
  assert.equal(await session.fileSize(), Buffer.byteLength("日志"));
  await writeFile(wire, "日志 plus");
  assert.equal(await session.fileSize(), Buffer.byteLength("日志 plus"));
  await session.close();
  assert.equal(await session.fileSize(), null);
});

test("Kimi applies the selected native model and thinking effort before its first prompt", async t => {
  const root = await mkdtemp(join(tmpdir(), "kimi-acp-settings-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "kimi"), promptState = join(root, "prompt-state.json");
  await writeFile(entryPath, [
    "#!" + process.execPath,
    'const { writeFileSync } = require("node:fs"), { createInterface } = require("node:readline")',
    'let model = "fixture/default", effort = "low"; const changed = [];',
    'const configOptions = () => [{ id: "model", currentValue: model }, { id: "thinking", category: "thought_level", currentValue: effort }];',
    'createInterface({ input: process.stdin }).on("line", line => {',
    '  const { id, method, params } = JSON.parse(line);',
    '  if (id === undefined) return;',
    '  let result;',
    '  if (method === "initialize") result = { protocolVersion: 1 };',
    '  else if (method === "session/new") result = { sessionId: "native", configOptions: configOptions() };',
    '  else if (method === "session/set_config_option") {',
    '    if (params.configId === "model") { model = params.value; effort = "low"; }',
    '    else if (params.configId === "thinking" && model === "fixture/selected") effort = params.value;',
    '    changed.push(params.configId);',
    '    result = { configOptions: configOptions() };',
    '  } else if (method === "session/prompt") {',
    `    writeFileSync(${JSON.stringify(promptState)}, JSON.stringify({ model, effort, changed }));`,
    '    result = { stopReason: "end_turn" };',
    '  }',
    '  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));',
    '});',
  ].join("\n"), { mode: 0o755 });
  const session = await createKimiAdapter().openSession({
    entryPath, cwd: root, action: "new", model: "fixture/selected", reasoningEffort: "high",
    environment: { homeDir: root, configDir: root },
  });
  t.after(() => session.close());
  await session.send("First prompt");
  assert.deepEqual(JSON.parse(await readFile(promptState, "utf8")), {
    model: "fixture/selected", effort: "high", changed: ["model", "thinking"],
  });
});

test("parseKimiVersion extracts Kimi CLI versions and rejects other tools", () => {
  assert.deepEqual(["kimi 1.2.3\n", "v2.4.1", "opencode v2.3.2"].map(parseKimiVersion), ["1.2.3", "2.4.1", null]);
});

test("kimi probe recognizes CLI, daimon bundle, and arbitrary Kimi.app paths", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "kimi-probe-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cliBin = join(dir, "kimi"), daimonBin = join(dir, "daimon-bundle", "bin", "kimi-daimon");
  const daimonPkg = join(dir, "daimon-bundle", "app", "daimon"), app = join(dir, "vol", "Kimi.app"), badApp = join(dir, "Bad.app");
  const appRes = join(app, "Contents", "Resources", "resources"), appBin = join(appRes, "daimon-bundle", "bin", "kimi-daimon");
  const appPkg = join(appRes, "daimon-bundle", "app", "daimon");
  await Promise.all([join(dir, "daimon-bundle", "bin"), daimonPkg, join(appRes, "daimon-bundle", "bin"), appPkg, badApp].map((p) => mkdir(p, { recursive: true })));
  await Promise.all([
    writeFile(cliBin, "#!/bin/sh\necho 'kimi 2.4.1'\n"), writeFile(daimonBin, "#!/bin/sh\nexit 0\n"), writeFile(appBin, "#!/bin/sh\nexit 0\n"),
    writeFile(join(daimonPkg, "package.json"), JSON.stringify({ name: "@kimi/daimon", version: "1.0.14" })),
    writeFile(join(appPkg, "package.json"), JSON.stringify({ name: "@kimi/daimon", version: "1.0.14" })),
  ]);
  await Promise.all([cliBin, daimonBin, appBin].map((p) => chmod(p, 0o755)));
  const adapter = createKimiAdapter();
  const [cli, daimon, fromApp, bad] = await Promise.all([adapter.probe(cliBin), adapter.probe(daimonBin), adapter.probe(app), adapter.probe(badApp)]);
  assert.deepEqual([cli.targetId, cli.version, cli.available], [KIMI_TARGET_ID, "2.4.1", true]);
  assert.deepEqual([daimon.version, daimon.available], ["1.0.14", true]);
  const launch = await adapter.prepareLaunch({ entryPath: app, cwd: dir, action: "new" });
  assert.deepEqual([fromApp.available, fromApp.version, fromApp.entryPath, launch.command, launch.args], [true, "1.0.14", appBin, appBin, ["run"]]);
  assert.deepEqual([bad.available, bad.reason], [false, "ENTRY_NOT_EXECUTABLE"]);
});

test("kimi location and loginStatus detect config.toml and API key", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "kimi-loc-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nativeDir = join(dir, "native"), harnessDir = join(dir, "member"), adapter = createKimiAdapter();
  await Promise.all([mkdir(nativeDir, { recursive: true }), mkdir(harnessDir, { recursive: true })]);
  await writeFile(join(nativeDir, "config.toml"), "default_model = \"kimi-k2\"\n", { mode: 0o600 });
  const installation = { targetId: KIMI_TARGET_ID, displayName: "Kimi (Desktop / CLI)", kind: "cli" as const, entryPath: "/usr/local/bin/kimi", version: "2.4.1", available: true };
  const loc = await adapter.resolveLocation({ installation, harnessDir });
  assert.equal(loc.environment.env?.KIMI_SHARE_DIR, harnessDir);
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-out" });
  await adapter.shareLogin({ nativeDir, harnessDir });
  assert.deepEqual(await adapter.loginStatus({ installation, environment: loc.environment }), { state: "logged-in" });
});

test("Daimon shares the selected provider in an isolated config", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "shiko-daimon-login-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const native = join(dir, "native"), profile = join(dir, "profile"), adapter = createKimiAdapter();
  const installation = { targetId: KIMI_TARGET_ID, displayName: "Kimi", kind: "cli" as const,
    entryPath: join(dir, "kimi-daimon"), version: "1.0.14", available: true };
  const { environment } = await adapter.resolveLocation({ installation, harnessDir: profile });
  await mkdir(join(native, "daimon"), { recursive: true });
  await mkdir(profile);
  await writeFile(join(profile, "config.toml"), "default_model = 'unrelated'");
  assert.equal((await adapter.loginStatus({ installation, environment })).state, "logged-out");
  await writeFile(join(native, "daimon", "config.json"), JSON.stringify({
    model: { current: "mock", models: { mock: { provider: "test", model: "mock" } },
      providers: { test: { credential: "kimiCode" } } },
    credentials: { kimiCode: { apiKey: "fixture" }, kimiWeb: { accessToken: "unused-fixture" } },
  }));
  await adapter.shareLogin({ nativeDir: native, harnessDir: profile, installation });
  const file = join(profile, "daimon", "config.json");
  const config = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual([environment.env?.DAIMON_CONFIG_PATH, (await stat(file)).mode & 0o777], [file, 0o600]);
  assert.deepEqual(config.credentials, { kimiCode: { apiKey: "fixture" } });
  assert.equal(config.agents.entries.main.agentDir, join(await realpath(profile), "daimon", "agents", "main", "agent"));
  assert.equal((await adapter.loginStatus({ installation, environment })).state, "logged-in");
  assert.equal((await adapter.loginStatus({ installation, environment, model: "wrong" })).state, "logged-out");
});

test("Daimon removes only the native leading timestamp from the recorded prompt", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "shiko-daimon-wire-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wire = join(dir, "wire.jsonl"), marker = '<meta awareness="low" timestamp="2026-12-06 01:37" />';
  const prompt = marker + "\nkeep this user content";
  await writeFile(wire, [
    { type: "metadata", protocol_version: "1.5" },
    { type: "turn.prompt", turnId: 0, promptId: "prompt", origin: { kind: "user" },
      input: [{ type: "text", text: marker + "\n" + prompt }] },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const snapshot = await readDaimonWire({ root: dir, wire, cwd: dir, key: "fixture", kernelId: "fixture" });
  assert.equal(snapshot?.turns[0].prompt, prompt);
  assert.equal(snapshot?.turns[0].messages[0].parts[0].type, "text");
});

test("Daimon keeps a replayed assistant answer out of a continued turn and its history", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "shiko-daimon-response-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wire = join(dir, "wire.jsonl");
  const assistant = (id: string, text: string) => ({ type: "agent.message.appended", message: {
    meta: { source: "llm", messageId: id }, message: { role: "assistant", content: [{ type: "text", text }] },
  } });
  const loop = (event: Record<string, unknown>) => ({ type: "context.append_loop_event", event });
  const turn = (turnId: number, ...frames: ReturnType<typeof assistant>[]) => [
    { type: "turn.prompt", turnId, promptId: `prompt-${turnId}`, origin: { kind: "user" }, input: `ask-${turnId}` },
    loop({ type: "step.begin", turnId, step: 1, uuid: `step-${turnId}` }),
    loop({ type: "step.end", turnId, step: 1, uuid: `step-${turnId}`, messageId: "old", finishReason: "end_turn" }),
    ...frames, { type: "turn.ended", turnId, reason: "completed" },
    { type: "prompt.completed", promptId: `prompt-${turnId}`, reason: "completed" },
  ];
  await writeFile(wire, [{ type: "metadata", protocol_version: "1.5" },
    ...turn(0, assistant("old", "first answer")),
    ...turn(1, assistant("new", "second answer"), assistant("old", "first answer")),
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const snapshot = await readDaimonWire({ root: dir, wire, cwd: dir, key: "fixture", kernelId: "fixture" });
  assert.deepEqual(snapshot?.turns.map(entry => entry.text), ["first answer", undefined]);
  assert.deepEqual(snapshot?.turns[1].messages.map(message => message.id), ["prompt-1"]);
});

test("Kimi CLI lists native sessions and reads protocol 1.4 wire history", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "shiko-kimi-cli-history-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = join(root, "sessions", "wd_fixture", "session_fixture");
  await mkdir(join(session, "agents", "main"), { recursive: true });
  await writeFile(join(session, "state.json"), JSON.stringify({
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:01:00.000Z",
    title: "fixture title", workDir: root, agents: { main: { type: "main" } },
  }));
  const loop = (event: Record<string, unknown>) => ({ type: "context.append_loop_event", event });
  await writeFile(join(session, "agents", "main", "wire.jsonl"), [
    { type: "metadata", protocol_version: "1.4" },
    { type: "turn.prompt", turnId: 0, promptId: "prompt", origin: { kind: "user" }, input: [{ type: "text", text: "hello" }] },
    loop({ type: "step.begin", turnId: 0, step: 1, uuid: "step" }),
    loop({ type: "step.end", turnId: 0, step: 1, uuid: "step", messageId: "answer", finishReason: "end_turn" }),
    { type: "agent.message.appended", message: { meta: { source: "llm", messageId: "answer" },
      message: { role: "assistant", content: [{ type: "text", text: "world" }] } } },
    { type: "prompt.completed", promptId: "prompt", reason: "completed" },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const environment = { dataDir: root };
  const rows = await listKimiCliSessions({ entryPath: "/usr/bin/kimi", environment });
  assert.deepEqual(rows.map(row => [row.nativeSessionId, row.title, row.cwd]), [["session_fixture", "fixture title", root]]);
  const history = await readKimiCliHistory({ environment, nativeSessionId: "session_fixture" });
  assert.deepEqual(history.messages.map(message => [message.role, message.parts[0]?.type === "text" ? message.parts[0].text : undefined]),
    [["user", "hello"], ["assistant", "world"]]);
});

test("Kimi gateway config selects the requested alias and maps the upstream model", () => {
  const generated = kimiGatewayConfig({
    protocol: "anthropic-messages", baseUrl: "https://gateway.example/v1", apiKey: "sk-test",
    defaultModelId: "model-a", models: [{ id: "model-a" }, { id: "model-b", requestModel: "upstream-b" }],
  }, "model-b");
  assert.equal(generated.model, "shiko-gateway/model-b");
  assert.match(generated.config, /^default_model = "shiko-gateway\/model-b"$/m);
  assert.match(generated.config, /\[providers\."shiko-gateway"\]\ntype = "anthropic"/);
  assert.match(generated.config, /\[models\."shiko-gateway\/model-b"\]\nprovider = "shiko-gateway"\nmodel = "upstream-b"/);
});

test("Kimi gateway ACP and TUI share history while removing credentials at close", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "kimi-gateway-history-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "kimi"), dataDir = join(root, "profile"), nativeSessionId = "session_gateway";
  const nativeConfig = join(dataDir, "config.toml"), original = '[providers.native]\napi_key = "personal-key"\n';
  await mkdir(dataDir);
  await writeFile(nativeConfig, original);
  await writeFile(entryPath, [
    "#!" + process.execPath,
    'const fs = require("node:fs"), { join } = require("node:path"), { createInterface } = require("node:readline")',
    'const profile = process.env.KIMI_CODE_HOME',
    'if (profile !== process.env.KIMI_SHARE_DIR || process.env.KIMI_API_KEY) process.exit(4)',
    'const [mode, id] = process.argv.slice(2)',
    'const config = fs.readFileSync(join(profile, "config.toml"), "utf8")',
    'if (!config.includes("gateway.example/v1") || !config.includes("sk-test") || config.includes("personal-key")) process.exit(5)',
    `const sessionId = ${JSON.stringify(nativeSessionId)}`,
    'const directory = join(profile, "sessions", "wd_fixture", sessionId), state = join(directory, "state.json")',
    'if (mode === "-S") {',
    '  if (id !== sessionId || !fs.existsSync(state)) process.exit(6)',
    '  console.log(fs.readFileSync(state, "utf8"));',
    '} else if (mode === "acp") {',
    '  createInterface({ input: process.stdin }).on("line", line => {',
    '    const { id, method, params } = JSON.parse(line);',
    '    if (id === undefined) return;',
    '    if (method === "session/new") {',
    '      fs.mkdirSync(directory, { recursive: true });',
    '      fs.writeFileSync(state, JSON.stringify({workDir: params.cwd, title: "ACP transcript"}));',
    '    }',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: method === "initialize" ? { protocolVersion: 1 } : { sessionId } }));',
    '  });',
    '} else process.exit(7);',
  ].join("\n"), { mode: 0o755 });
  const adapter = createKimiAdapter();
  const environment = { homeDir: root, dataDir, tempDir: root, env: { KIMI_API_KEY: "personal-key" } };
  const modelEndpoint = { protocol: "openai-chat" as const, baseUrl: "https://gateway.example/v1", apiKey: "sk-test" };
  const options = { entryPath, cwd: root, action: "new" as const, model: "model-a", modelEndpoint, environment };
  const session = await adapter.openSession(options);
  t.after(() => session.close());
  const gatewayConfig = join(dataDir, "shiko-gateway", "config.toml");
  assert.equal((await lstat(gatewayConfig)).mode & 0o777, 0o600);
  await session.close();
  await assert.rejects(lstat(gatewayConfig), { code: "ENOENT" });
  assert.deepEqual((await adapter.listNativeSessions({ entryPath, environment })).map(row => row.nativeSessionId), [nativeSessionId]);
  const resume = { ...options, action: "resume" as const, nativeSessionId };
  const plan = await adapter.prepareTuiLaunch({ options: resume });
  try {
    const result = await runProcess(entryPath, plan.args, { cwd: root, env: plan.env });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { workDir: root, title: "ACP transcript" });
  } finally { await plan.cleanup?.(); }
  await assert.rejects(lstat(gatewayConfig), { code: "ENOENT" });
  assert.equal(await readFile(nativeConfig, "utf8"), original);
  await assert.rejects(adapter.prepareTuiLaunch({ options: { ...resume, nativeSessionId: "session_missing" } }),
    { code: "FAILED_PRECONDITION", details: { code: "KIMI_GATEWAY_HISTORY_UNAVAILABLE" } });
});

test("Kimi Daimon restores only untouched session MCP entries and keeps other config fields", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "kimi-daimon-mcp-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "daimon", "runtime", "kimi-code", "home");
  await mkdir(home, { recursive: true });
  const file = join(home, "mcp.json");
  const original = { command: "personal-host" };
  await writeFile(file, JSON.stringify({ settings: { logging: true },
    mcpServers: { personal: { command: "tool" }, "shiko-group-chat": original } }));
  const mcp = await prepareKimiDaimonMcp(root, [
    { name: "shiko-group-chat", transport: "stdio", command: process.execPath, args: ["/tmp/host.mjs"], env: { SHIKO_HOME: root } },
    { name: "remote", transport: "http", url: "https://example.test/mcp", headers: { Authorization: "Bearer x" } },
  ]);
  const merged = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(Object.keys(merged.mcpServers).sort(), ["personal", "remote", "shiko-group-chat"]);
  assert.equal(merged.mcpServers["remote"].url, "https://example.test/mcp");
  merged.mcpServers.remote = { url: "https://edit.example.test/mcp" };
  await writeFile(file, JSON.stringify(merged));
  await mcp.cleanup();
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { settings: { logging: true }, mcpServers: {
    personal: { command: "tool" }, "shiko-group-chat": original, remote: { url: "https://edit.example.test/mcp" },
  } });
});
