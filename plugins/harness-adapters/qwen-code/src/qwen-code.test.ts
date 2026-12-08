import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { discoverQwenProjectCwds, locateQwenArchive, qwenArchiveRoots } from "./archive.js";
import { createQwenCodeAdapter, isConfiguredQwenMcpPermission, isSupportedQwenHelp, isSupportedQwenVersion,
  parseQwenCodeVersion, QWEN_CODE_TARGET_ID } from "./index.js";

const version = "0.29.2", help = "Qwen Code\n  --acp\n  --append-system-prompt\n  --auth-type\n  --include-directories";
const installation = { targetId: QWEN_CODE_TARGET_ID, displayName: "Qwen", kind: "cli" as const, entryPath: "qwen", version, available: true };
const security = (selectedType = "openai") => ({ security: { auth: { selectedType } } });
const json = (path: string, data: object, prefix = "") => writeFile(path, prefix + JSON.stringify(data));
const readJson = async (path: string) => JSON.parse(await readFile(path, "utf8"));
async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "qwen-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function profiles(t: TestContext) {
  const root = await temporary(t), nativeDir = join(root, "native"), harnessDir = join(root, "member");
  await Promise.all([mkdir(nativeDir), mkdir(harnessDir)]);
  const adapter = createQwenCodeAdapter(), source = join(nativeDir, "settings.json"), member = join(harnessDir, "settings.json"), dotenv = join(nativeDir, ".env");
  const configure = (data: object) => json(source, { ...security(), ...data });
  const share = () => adapter.shareLogin({ nativeDir, harnessDir });
  const state = async (configDir = harnessDir, model?: string) => (await adapter.loginStatus({ installation, environment: { configDir }, model })).state;
  return { adapter, nativeDir, harnessDir, source, member, dotenv, configure, share, state };
}

async function fakeCli(root: string, release = version, usage = help) {
  const entryPath = join(root, "qwen");
  await writeFile(entryPath, `#!${process.execPath}
import { serveAcp, configOption } from ${JSON.stringify(new URL("../../test/acp.mjs", import.meta.url).href)};
const { peer, on, replay, prompt } = await serveAcp(${JSON.stringify(import.meta.resolve("@vortex-of-ai/ai-tide-core"))}, { version: ${JSON.stringify(release)}, help: ${JSON.stringify(usage)} });
if (!process.argv.includes("--acp")) process.exit(2);
const mode = (value) => configOption("mode", value, ["default", "plan", "auto", "yolo"], "mode"), calls = [];
const model = "qwen3-coder-plus";
on("new", () => ({ sessionId: "fresh", ...configOption("model", model, [model]) }));
on("load", ({ sessionId }) => { replay(sessionId, "pong from qwen"); return mode("default"); });
on("set_config_option", ({ value }) => { calls.push(value); return mode(value); });
prompt(async sessionId => {
  if (sessionId !== "fresh") return JSON.stringify(calls);
  const request = (toolName) => peer.call("session/request_permission", {
    sessionId, toolCall: { _meta: { toolName } },
    options: ["allow_always", "allow_once", "reject_once"].map(kind => ({ optionId: kind, kind })),
  });
  return JSON.stringify([await request("mcp__readonly-mcp__ping"), await request("run_shell_command")]);
});
`, { mode: 0o755 });
  return entryPath;
}

test("Qwen lists model IDs from the selected profile and omits credentials", async t => {
  const { adapter, harnessDir } = await profiles(t);
  await json(join(harnessDir, "settings.json"), { modelProviders: { openai: [
    { id: "fixture", name: "Fixture model", apiKey: "fixture-key" },
    { name: "Missing model ID" },
  ] } });
  assert.deepEqual(await adapter.listModels({ entryPath: process.execPath, environment: { configDir: harnessDir } }), {
    source: "config", models: [{ id: "fixture", providerId: "openai", label: "Fixture model" }],
  });
});


test("Qwen discovery requires Qwen >=0.29.0 and the current ACP flags", async (t) => {
  assert.deepEqual([version, "git version 2.54.0", "claude 1.2.3"].map(parseQwenCodeVersion), [version, null, null]);
  assert.deepEqual(["0.9.0", "0.10.0", "0.28.9", "0.29.0", "1.0.0"].map(isSupportedQwenVersion), [false, false, false, true, true]);
  assert.deepEqual([help, "qwen --acp", "qwen --experimental-acp", "node [options]"].map(isSupportedQwenHelp), [true, false, false, false]);
  const root = await temporary(t), adapter = createQwenCodeAdapter(), old = await fakeCli(root, "0.10.0", "Qwen Code\n  --acp");
  assert.equal((await adapter.probe(process.execPath)).available, false);
  const { available, reason } = await adapter.probe(old);
  assert.deepEqual([available, />=0\.29\.0/.test(reason ?? "")], [false, true]);
});

test("Qwen isolates home and shares only matching auth, provider models and credential fields", async (t) => {
  const { adapter, nativeDir, harnessDir, source, member, dotenv, configure, share, state } = await profiles(t);
  const { environment } = await adapter.resolveLocation({ installation, harnessDir }), isolatedHome = join(harnessDir, "home");
  assert.deepEqual([environment.env?.QWEN_HOME, environment.homeDir, environment.env?.HOME], [harnessDir, isolatedHome, isolatedHome]);
  assert.notEqual(isolatedHome, homedir());
  assert.equal((await adapter.resolveLocation({ installation })).environment.env?.QWEN_RUNTIME_DIR, undefined);
  await configure(security("anthropic"));
  for (const env of ["", "OPENAI_API_KEY=unmatched\n"]) {
    await writeFile(dotenv, env);
    assert.equal(await state(nativeDir), "logged-out");
    await assert.rejects(share(), { details: { code: "LOGIN_REQUIRED", engineName: "Qwen Code", shareLogin: true } });
  }
  const openai = [{ id: "model-a", envKey: "KEY_A" }, { id: "model-b", envKey: "KEY_B" }, { id: "implicit" }]
    .map(model => ({ ...model, baseUrl: "http://localhost/" + model.id }));
  await json(source, { ...security(), model: { name: "model-a" }, modelProviders: { openai },
    env: { KEY_A: "a", KEY_B: "b", OPENAI_API_KEY: "settings", OPENAI_BASE_URL: "http://localhost/settings", UNRELATED: "private" },
    mcpServers: { native: { command: "true" } }, plugins: ["private"] }, "// JSONC comment\n");
  await writeFile(dotenv, "OPENAI_API_KEY=dotenv\nOPENAI_BASE_URL=http://localhost/dotenv # note\nOPENAI_MODEL=model-a # note\nUNRELATED_SECRET=private\n");
  await symlink(dotenv, join(harnessDir, ".env"));
  assert.equal(await state(nativeDir), "logged-in");
  await share();
  await assert.rejects(lstat(join(harnessDir, ".env")), { code: "ENOENT" });
  assert.ok((await lstat(member)).isFile());
  const settings = await readJson(member), ids = settings.modelProviders.openai.map(({ id }: { id: string }) => id);
  assert.deepEqual([ids, settings.mcpServers, settings.plugins, await state()], [openai.map(({ id }) => id), undefined, undefined, "logged-in"]);
  assert.deepEqual(settings.env, { KEY_A: "a", KEY_B: "b", OPENAI_API_KEY: "dotenv", OPENAI_BASE_URL: "http://localhost/dotenv", OPENAI_MODEL: "model-a" });
  await json(member, { ...settings, theme: "Default Light", preferredEditor: "vim" });
  await share();
  const { theme, preferredEditor } = await readJson(member);
  assert.deepEqual([theme, preferredEditor], ["Default Light", "vim"]);
  assert.equal((await adapter.loginStatus({ installation, environment: { env: { DASHSCOPE_API_KEY: "fixture" } } })).state, "logged-in");
});

test("Qwen route-specific login handles duplicate models and revokes only managed login keys", async (t) => {
  const { nativeDir, member, dotenv, configure, share, state } = await profiles(t);
  const openai = [{ id: "shared", baseUrl: "http://localhost/a", envKey: "KEY_A" },
    { id: "shared", baseUrl: "http://localhost/b", envKey: "KEY_B" }, { id: "alternative", envKey: "KEY_B" }];
  const source = { model: { name: "shared", baseUrl: openai[0].baseUrl }, modelProviders: { openai }, env: { KEY_B: "fixture" } };
  const sync = async (settings: object) => { await configure(settings); await share(); };
  await sync(source);
  assert.deepEqual([await state(), await state(undefined, "alternative")], ["logged-out", "logged-in"]);
  source.model.baseUrl = openai[1].baseUrl!;
  await sync(source);
  assert.deepEqual([await state(), await state(undefined, "shared"), await state(undefined, "unknown")], ["logged-in", "logged-out", "logged-out"]);
  await sync({ ...source, env: { OPENAI_API_KEY: "default" } });
  assert.equal(await state(undefined, "unknown"), "logged-in");
  await sync(source);
  const saved = await readJson(member);
  await json(member, { ...saved, model: { ...saved.model, maxSessionTurns: 7 }, env: { ...saved.env, MEMBER_ONLY: "keep", QWENCLOUD_API_KEY: "old" } });
  await writeFile(dotenv, "OPENAI_API_KEY=fixture\nOPENAI_MODEL=new-model\n");
  await sync({});
  const { model, env } = await readJson(member);
  assert.deepEqual([model, env], [{ maxSessionTurns: 7 }, { MEMBER_ONLY: "keep", OPENAI_API_KEY: "fixture", OPENAI_MODEL: "new-model" }]);
  await writeFile(dotenv, "QWENCLOUD_API_KEY=fixture\n");
  assert.equal(await state(nativeDir), "logged-out");
  await assert.rejects(share(), { details: { code: "LOGIN_REQUIRED", engineName: "Qwen Code", shareLogin: true } });
});

test("Qwen permits unambiguous configured MCP names and rejects truncation and ambiguity", () => {
  const long = "s".repeat(64), intact = "s".repeat(49);
  const configured = ["shiko-readonly", long, "foo.bar", "trailing_"];
  for (const [toolName, allowed, servers = configured] of [
    [`mcp__${intact}__info`, true, [intact]], ["mcp__shiko-readonly__get_token", true],
    [("mcp__" + long + "__").slice(0, 55) + "_1a2b3c4", false], ["mcp__foo_bar__ping", false],
    ["mcp__foo_bar__exec", true, ["foo_bar"]], ["mcp__foo_bar__exec_1a2b3c4", false, ["foo_bar"]],
    ["mcp__shiko-readonly___leading_underscore", false], ["mcp__untrusted__exec", false], ["run_shell_command", false],
  ] as const) assert.equal(isConfiguredQwenMcpPermission({ toolCall: { _meta: { toolName } } }, new Set(servers)), allowed, toolName);
});

test("Qwen shares and revokes native permissions while preserving member rules", async (t) => {
  const { configure, member, source, dotenv, share } = await profiles(t);
  const local = { permissions: { deny: ["Bash"] }, tools: { exclude: ["rm"] } };
  await writeFile(dotenv, "OPENAI_API_KEY=fixture\n");
  await json(member, local);
  const auto = { approvalMode: "auto", tools: { autoAccept: true, allowed: ["Bash(git status)"] } };
  const added = { permissions: { deny: ["Edit"], allow: ["Read"] } }, merged = { deny: ["Bash", "Edit"], allow: ["Read"] };
  const withGrep = { ...merged, allow: ["Read", "Grep"] };
  for (const [native, expected] of [
    [{ mcpServers: { native: { command: "true" } }, plugins: ["native"] }, local],
    [auto, { ...local, ...auto, tools: { ...local.tools, ...auto.tools } }], [{}, local],
    [added, { ...local, permissions: merged }], [null, { ...local, permissions: withGrep }],
    [{}, { ...local, permissions: { deny: ["Bash"], allow: ["Grep"] } }],
  ] as const) {
    if (native) await configure(native);
    else {
      await json(member, { ...await readJson(member), permissions: withGrep });
      await writeFile(source, "{ invalid json");
    }
    await share();
    const { permissions, tools, approvalMode, mcpServers, plugins } = await readJson(member);
    assert.deepEqual({ permissions, tools, ...(approvalMode && { approvalMode }), mcpServers, plugins }, { ...expected, mcpServers: undefined, plugins: undefined });
  }
});

test("Qwen discovers a long first record and resolves current, custom and prior archive roots", async (t) => {
  const home = await temporary(t), config = join(home, ".qwen"), work = join(home, "work"), project = join(work, "project");
  const previous = join(config, "run"), chats = join(previous, "projects", "project-id", "chats"), environment = { env: { HOME: home, QWEN_HOME: config } };
  await mkdir(chats, { recursive: true });
  await writeFile(join(chats, "old-session.jsonl"), JSON.stringify({ text: "x".repeat(9000), cwd: project }) + "\n");
  assert.deepEqual(await discoverQwenProjectCwds(previous, work), [work, project]);
  assert.deepEqual(await discoverQwenProjectCwds(previous, join(home, "unrelated"), { includeFilterRoot: false }), []);
  assert.deepEqual(await locateQwenArchive(environment, undefined, "old-session"), { root: previous, cwd: project });
  const second = join(work, "second"), runtime = join(project, "runtime");
  await Promise.all([json(join(config, "settings.json"), { advanced: { runtimeOutputDir: "~/advanced" } }),
    mkdir(join(second, "runtime", "projects"), { recursive: true })]);
  assert.deepEqual(await qwenArchiveRoots(environment, project), [join(home, "advanced"), previous]);
  await Promise.all([writeFile(join(config, ".env"), "QWEN_RUNTIME_DIR=./runtime\n"), json(join(config, "usage_record.jsonl"), { project: second })]);
  assert.deepEqual(await qwenArchiveRoots(environment, project, undefined, { currentOnly: true }), [runtime]);
  for (const scope of [undefined, project])
    assert.deepEqual(await qwenArchiveRoots(environment, project, scope), [runtime, ...(scope ? [] : [join(second, "runtime")]), previous]);
  assert.deepEqual(await qwenArchiveRoots({ env: { ...environment.env, QWEN_RUNTIME_DIR: previous } }, project), [previous]);
});

test("Qwen projects gateway flags, authorizes MCP once, and replays with the effective resume mode", async (t) => {
  const cwd = await temporary(t), entryPath = await fakeCli(cwd), adapter = createQwenCodeAdapter(), base = { entryPath, cwd };
  await assert.rejects(adapter.openSession({ ...base, action: "new", permissionMode: "read-only" }),
    { code: "FAILED_PRECONDITION", message: /does not advertise/ });
  const model = "example-org/shiko-test-model", extra = join(cwd, "extra"), baseUrl = "http://127.0.0.1:4000/g/fixture/v1", apiKey = "fixture";
  await mkdir(extra);
  const { args, env } = await adapter.prepareLaunch({ ...base, action: "new", model, systemPrompt: "identity", extraDirs: [extra],
    modelEndpoint: { protocol: "anthropic-messages", baseUrl, apiKey, defaultModelId: model } });
  assert.ok(args.includes("--acp"));
  for (const [flag, value] of [["--auth-type", "anthropic"], ["--model", model], ["--append-system-prompt", "identity"], ["--include-directories", extra]])
    assert.equal(args[args.indexOf(flag) + 1], value);
  assert.equal(new URL(env.ANTHROPIC_BASE_URL + "/v1/messages").pathname, "/g/fixture/v1/messages");
  assert.deepEqual([env.ANTHROPIC_API_KEY, env.ANTHROPIC_MODEL], [apiKey, model]);
  const responses = await adapter.prepareLaunch({ ...base, action: "new", model,
    modelEndpoint: { protocol: "openai-responses", baseUrl, apiKey } });
  assert.equal(responses.args[responses.args.indexOf("--auth-type") + 1], "openai-responses");
  assert.equal(new URL(responses.env.OPENAI_BASE_URL + "/responses").pathname, "/g/fixture/v1/responses");
  const probe = await adapter.probe(entryPath);
  assert.deepEqual([probe.available, probe.version], [true, version]);
  const session = await adapter.openSession({ ...base, action: "new", model: "qwen3-coder-plus",
    mcpServers: [{ name: "readonly-mcp", transport: "stdio", command: process.execPath, args: ["-v"] }] });
  t.after(() => session.close());
  const { complete, text } = await session.send("ping"), decisions = ["allow_once", "reject_once"].map(optionId => ({ outcome: { outcome: "selected", optionId } }));
  assert.deepEqual([complete, JSON.parse(text ?? "")], [true, decisions]);
  await session.close();
  assert.equal((await adapter.readHistory({ ...base, nativeSessionId: "fresh" })).messages.length, 2);
  const qwenHome = join(cwd, "profile"), system = join(cwd, "system.json");
  const chats = join(qwenHome, "projects", "fixture", "chats");
  await Promise.all([mkdir(join(cwd, ".qwen")), mkdir(chats, { recursive: true })]);
  await writeFile(join(chats, "saved.jsonl"), "日志");
  const project = join(cwd, ".qwen", "settings.json"), environment = { env: { QWEN_HOME: qwenHome, QWEN_CODE_SYSTEM_SETTINGS_PATH: system } };
  await json(join(qwenHome, "settings.json"), { tools: { approvalMode: "plan" } });
  for (const [projectSettings, systemSettings] of [
    [{ tools: { autoAccept: true } }, {}], [{ tools: { approvalMode: "yolo" } }, { tools: { approvalMode: "plan" } }],
  ]) {
    await Promise.all([json(project, projectSettings), json(system, systemSettings)]);
    const resumed = await adapter.openSession({ ...base, environment, action: "resume", nativeSessionId: "saved" });
    t.after(() => resumed.close());
    assert.equal(await resumed.fileSize?.(), Buffer.byteLength("日志"));
    assert.deepEqual([(await resumed.history?.())?.messages.length, JSON.parse((await resumed.send("hi")).text ?? "")], [2, ["plan"]]);
    await resumed.close();
    assert.equal(await resumed.fileSize?.(), null);
  }
  for (const [permissionMode, nativeMode] of [["read-only", "plan"], ["edits", "auto"], ["full-access", "yolo"]] as const) {
    const resumed = await adapter.openSession({ ...base, environment, action: "resume", nativeSessionId: "saved", permissionMode });
    try { assert.deepEqual(JSON.parse((await resumed.send("hi")).text ?? ""), [nativeMode]); }
    finally { await resumed.close(); }
  }
});
