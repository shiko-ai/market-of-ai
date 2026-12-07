import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { traeArchiveHomes, withTraeArchiveCopy } from "./archive.js";
import { createTraeAdapter, isSupportedTraeHelp, isSupportedTraeVersion, parseTraeVersion, TRAE_TARGET_ID } from "./index.js";

const version = "0.218.0", versionOutput = "traecli 0.218.0\ninstallation: public";
const help = "Start the ACP server over stdio\nUsage: traecli acp serve [OPTIONS]";
const auth = (dir: string) => join(dir, "auth.json"), config = (dir: string) => join(dir, "traecli.toml");
async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "trae-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
function setNativeHome(t: TestContext, root: string, cli?: string) {
  for (const [key, value] of Object.entries({ TRAE_HOME: root, TRAECLI_HOME: cli })) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}
test("International Trae does not accept an unverified CLI distribution", async () => {
  assert.deepEqual([versionOutput, "1.2.0", "git version 2.54.0", "v23.11.0"].map(parseTraeVersion), [version, null, null, null]);
  assert.deepEqual(["0.217.9", version, "1.0.0"].map(isSupportedTraeVersion), [false, true, true]);
  assert.deepEqual([help, "Usage: node [options] script.js"].map(isSupportedTraeHelp), [true, false]);
  const adapter = createTraeAdapter();
  assert.deepEqual(await adapter.discover(), []);
  assert.equal((await adapter.probe(process.execPath)).reason, "TRAE_INTERNATIONAL_DISTRIBUTION_UNVERIFIED");
});

test("Trae isolates login and refreshes managed config for modern and legacy members", async (t) => {
  const root = await temporary(t), nativeDir = join(root, "native"), harnessDir = join(root, "member");
  const cli = join(nativeDir, "cli"), custom = join(root, "custom");
  await Promise.all([cli, custom, join(harnessDir, "sessions")].map(dir => mkdir(dir, { recursive: true })));
  setNativeHome(t, nativeDir);
  const adapter = createTraeAdapter(), installation = { targetId: TRAE_TARGET_ID, displayName: "Trae", kind: "cli" as const,
    entryPath: join(root, "traecli"), version, available: true };
  const locate = (harnessDir?: string) => adapter.resolveLocation({ installation, harnessDir });
  const status = async (harnessDir?: string) => (await adapter.loginStatus({ installation, environment: (await locate(harnessDir)).environment })).state;
  const share = (target = harnessDir) => adapter.shareLogin({ nativeDir, harnessDir: target });
  await writeFile(join(nativeDir, "config.json"), "{}");
  for (const credentials of [null, '{"auth_mode":"account"}']) {
    if (credentials) await writeFile(auth(cli), credentials);
    assert.equal(await status(nativeDir), "logged-out");
    await assert.rejects(share(), { details: { code: "LOGIN_REQUIRED", engineName: "Trae CLI", shareLogin: true } });
  }
  await writeFile(auth(cli), '{"auth_mode":"account","access_token":"fixture"}');
  await share();
  const { environment } = await locate(harnessDir), native = await locate();
  assert.deepEqual([environment.env?.TRAE_HOME, environment.env?.TRAECLI_HOME], [harnessDir, join(harnessDir, "cli")]);
  assert.deepEqual([native.nativeDir, native.environment.env?.TRAE_HOME, native.environment.env?.TRAECLI_HOME], [nativeDir, nativeDir, undefined]);
  for (const dir of [harnessDir, join(harnessDir, "cli")]) assert.ok((await stat(auth(dir))).isFile());
  assert.deepEqual([await status(), await status(harnessDir)], ["logged-in", "logged-in"]);
  await writeFile(auth(custom), '{"access_token":"custom"}');
  process.env.TRAECLI_HOME = custom;
  assert.deepEqual([(await locate()).environment.env?.TRAECLI_HOME, await status()], [custom, "logged-in"]);
  assert.equal((await adapter.loginStatus({ installation, environment: { env: { DOUBAO_API_KEY: "fixture" } } })).state, "logged-in");
  const ownLink = join(root, "own-link"), ownFile = join(root, "own-file"), managedCli = join(harnessDir, "cli"), localCli = join(ownLink, "cli");
  const read = (dir: string) => readFile(config(dir), "utf8");
  const dotfile = join(root, "dotfiles.toml"), customToml = join(root, "custom.toml");
  const rootConfig = '# preferences\r\nmodel = "first"\r\n', cliConfig = 'model_reasoning_effort = "low"\n', edited = 'model_reasoning_effort = "high"\n';
  await Promise.all([mkdir(localCli, { recursive: true }), mkdir(ownFile), writeFile(dotfile, rootConfig),
    writeFile(customToml, 'model = "custom"\n'), writeFile(config(custom), cliConfig)]);
  const dotfileTarget = await realpath(dotfile);
  const owned = 'approval_policy = "on-request"\n';
  await Promise.all([symlink(dotfile, config(nativeDir)), symlink(dotfileTarget, config(harnessDir)), symlink(dotfileTarget, config(ownLink)),
    symlink(customToml, config(localCli)), writeFile(config(ownFile), owned),
    writeFile(join(harnessDir, ".shiko-shared-config.json"), JSON.stringify({ "traecli.toml": dotfileTarget }))]);
  await Promise.all([share(), share()]);
  assert.deepEqual([await read(harnessDir), await read(managedCli)], [rootConfig, cliConfig]);
  for (const dir of [harnessDir, managedCli]) assert.ok((await lstat(config(dir))).isFile());
  const checkOwned = async () => {
    await Promise.all([share(ownLink), share(ownFile)]);
    assert.deepEqual(await Promise.all([readlink(config(ownLink)), readlink(config(localCli)), read(ownFile)]),
      [dotfileTarget, customToml, owned]);
  };
  await checkOwned();
  await writeFile(config(managedCli), edited);
  assert.equal(await read(custom), cliConfig);
  const updated = 'model = "second"\n';
  await Promise.all([writeFile(dotfile, updated), writeFile(config(custom), 'model_reasoning_effort = "medium"\n')]);
  await share();
  assert.deepEqual([await read(harnessDir), await read(managedCli)], [updated, edited]);
  await Promise.all([rm(config(nativeDir)), rm(config(custom))]);
  await share();
  await assert.rejects(lstat(config(harnessDir)), { code: "ENOENT" });
  assert.equal(await read(managedCli), edited);
  await checkOwned();
});

test("Trae launch routes OpenAI and Anthropic and opens, reads and resumes an ACP session", async (t) => {
  const cwd = await temporary(t), entryPath = join(cwd, "traecli"), adapter = createTraeAdapter();
  const modern = join(cwd, "cli"), legacy = join(cwd, "sessions"), calls = join(cwd, "cli-calls");
  const base = { entryPath, cwd, environment: { env: { TRAE_HOME: cwd, TRAECLI_HOME: modern } } };
  const archive = join(modern, "sessions"), rollout = join(modern, "archived_sessions", "rollout-1.jsonl");
  const model = "example-org/shiko-test-model";
  for (const [protocol, wire, baseUrl, expectedUrl] of [
    ["openai-chat", "chat_completions", "http://127.0.0.1:4001/v1", "http://127.0.0.1:4001/v1"],
    ["anthropic-messages", "anthropic_messages", "http://127.0.0.1:4002", "http://127.0.0.1:4002/v1"],
  ] as const) {
    const { args, env } = await adapter.prepareLaunch({ ...base, action: "new", model,
      modelEndpoint: { protocol, baseUrl, apiKey: "fixture", defaultModelId: model } });
    assert.deepEqual(args.slice(0, 2), ["acp", "serve"]);
    for (const flag of [`model="${model}"`, `model_providers.shiko_gateway.wire_api="${wire}"`, `model_providers.shiko_gateway.base_url="${expectedUrl}"`])
      assert.ok(args.includes(flag), flag);
    assert.equal(env.VORTEX_TRAE_MODEL_KEY, "fixture");
  }
  await writeFile(entryPath, `#!${process.execPath}
import { serveAcp } from ${JSON.stringify(new URL("../../test/acp.mjs", import.meta.url).href)};
const [mode, command] = process.argv.slice(2), appServer = mode === "app-server";
await (await import("node:fs/promises")).appendFile(${JSON.stringify(calls)}, mode + "\\n");
const { peer, on, replay, prompt } = await serveAcp(${JSON.stringify(import.meta.resolve("@vortex-of-ai/ai-tide-core"))}, {
  version: ${JSON.stringify(versionOutput)}, help: ${JSON.stringify(help)}, appServer, capabilities: { systemPrompt: {}, additionalDirectories: {} },
});
if (!appServer && (mode !== "acp" || command !== "serve")) process.exit(2);
peer.onRequest("thread/read", ({ threadId }) => ({ thread: { id: threadId, cwd: ${JSON.stringify(cwd)}, path: ${JSON.stringify(rollout)} } }));
let opened;
on("new", params => { opened = params; return { sessionId: "trae-s1" }; });
on("load", ({ sessionId }) => { replay(sessionId, "pong from trae"); return {}; });
prompt(() => JSON.stringify(opened));
`, { mode: 0o755 });
  const extraDirs = [join(cwd, "extra")], folders = [...extraDirs, archive, legacy, dirname(rollout)];
  const [probed] = await Promise.all([adapter.probe(entryPath), ...folders.map(dir => mkdir(dir, { recursive: true }))]);
  assert.deepEqual([probed.available, probed.version], [false, null]);
  const session = await adapter.openSession({ ...base, action: "new", model: "doubao-seed-1.6", systemPrompt: "identity", extraDirs });
  t.after(() => session.close());
  await writeFile(join(archive, "rollout-fixture-trae-s1.jsonl"), "日志");
  const before = await readFile(calls, "utf8");
  assert.deepEqual([await session.fileSize?.(), await readFile(calls, "utf8")], [Buffer.byteLength("日志"), before]);
  const turn = await session.send("ping"), { systemPrompt, additionalDirectories } = JSON.parse(turn.text ?? "");
  assert.deepEqual([turn.complete, systemPrompt, additionalDirectories],
    [true, { mode: "append", content: [{ type: "text", text: "identity" }] }, extraDirs]);
  await session.close();
  await Promise.all([writeFile(rollout, "vendor-specified log\n"), writeFile(join(legacy, "rollout-fixture-trae-s1.jsonl"), "日志")]);
  const saved = { ...base, nativeSessionId: "trae-s1", action: "resume" as const };
  assert.ok(Object.values((await adapter.prepareLaunch(saved)).env).every(value => !value.includes("rollout-1.jsonl")));
  const resumed = await adapter.openSession(saved);
  t.after(() => resumed.close());
  assert.equal(await resumed.fileSize?.(), Buffer.byteLength("vendor-specified log\n"));
  assert.deepEqual([(await adapter.readHistory(saved)).messages.length, (await resumed.history?.())?.messages.length], [2, 2]);
});

test("Trae finds both archive layouts and cleans a disposable moved-workspace replay", async (t) => {
  const root = await temporary(t), home = join(root, ".trae"), current = join(home, "cli"), custom = join(root, "custom");
  const env = { TRAE_HOME: home }, date = join("sessions", "2026", "12", "01"), archived = "archived conversation\n";
  const rollout = join(home, date, "rollout-1.jsonl");
  for (const [dir, roots] of [[join(home, date), [home]], [join(current, "sessions"), [current, home]]] as const) {
    await mkdir(dir, { recursive: true });
    assert.deepEqual(await traeArchiveHomes(env), roots);
  }
  assert.deepEqual(await traeArchiveHomes({ ...env, TRAECLI_HOME: custom }), [custom]);
  await writeFile(rollout, archived);
  let temporaryHome: string | undefined;
  await assert.rejects(withTraeArchiveCopy({ home, rollout, cwd: join(root, "old-project") }, async (environment, cwd) => {
    temporaryHome = environment.homeDir;
    const copy = join(environment.env!.TRAECLI_HOME, date, "rollout-1.jsonl");
    assert.deepEqual([await readFile(copy, "utf8"), (await stat(cwd)).isDirectory()], [archived, true]);
    await writeFile(copy, "vendor metadata\n");
    throw new Error("replay stopped");
  }), /replay stopped/);
  await assert.rejects(stat(temporaryHome!), { code: "ENOENT" });
  assert.equal(await readFile(rollout, "utf8"), archived);
});
