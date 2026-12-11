import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CODEBUDDY_TARGET_ID, createCodebuddyAdapter, isSupportedCodebuddyHelp, isSupportedCodebuddyVersion, parseCodebuddyVersion } from "./index.js";
import { resolveCodebuddyAuthId } from "./location.js";

const version = "2.188.1", help = "Usage: codebuddy|cbc [options]\n  --acp\n  --append-system-prompt\n  --add-dir";
const productId = "Tencent-Cloud.coding-copilot";
const installation = (entryPath: string) => ({ targetId: CODEBUDDY_TARGET_ID, displayName: "CodeBuddy", kind: "cli" as const, entryPath, version, available: true });
const json = (path: string, value: object, prefix = "") => writeFile(path, prefix + JSON.stringify(value));
test("CodeBuddy lists models in its selected profile and respects availableModels", async t => {
  const configDir = await temporary(t);
  await json(join(configDir, "models.json"), {
    models: [{ id: "chosen", name: "Chosen model", apiKey: "fixture-key" }, { id: "hidden" }],
    availableModels: ["chosen", "known-alias"],
  });
  assert.deepEqual(await createCodebuddyAdapter().listModels({ entryPath: process.execPath, environment: { configDir } }), {
    source: "config", models: [{ id: "chosen", label: "Chosen model" }, { id: "known-alias" }],
  });
});

async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "codebuddy-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
function setEnv(t: TestContext, values: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}
async function fakeCli(root: string) {
  const entry = join(root, "codebuddy");
  await writeFile(entry, `#!${process.execPath}
import { serveAcp, configOption } from ${JSON.stringify(new URL("../../test/acp.mjs", import.meta.url).href)};
const { on, replay, prompt } = await serveAcp(${JSON.stringify(import.meta.resolve("@vortex-of-ai/ai-tide-core"))}, { version: ${JSON.stringify(version)}, help: ${JSON.stringify(help)} });
if (!process.argv.includes("--acp")) process.exit(2);
const mode = (value) => configOption("mode", value, ["default", "plan", "acceptEdits", "bypassPermissions"], "mode");
const calls = [], reply = "pong from codebuddy", model = "glm-5.0";
on("new", () => ({ sessionId: "fresh", ...configOption("model", model, [model]) }));
on("load", ({ sessionId }) => { replay(sessionId, reply); return mode("default"); });
on("set_config_option", params => { calls.push(params); return mode(params.value); });
prompt(sessionId => sessionId === "with-mode" ? JSON.stringify(calls) : reply);
`, { mode: 0o755 });
  return entry;
}

test("CodeBuddy version, help and discovery reject other CLIs and unsupported releases", async () => {
  assert.deepEqual([version, "git version 2.54.0", "qwen-code 0.29.2"].map(parseCodebuddyVersion), [version, null, null]);
  assert.deepEqual(["1.9.0", "2.0.0", "2.187.9", "2.188.0", version].map(isSupportedCodebuddyVersion), [false, false, false, true, true]);
  assert.deepEqual([help, "Usage: node [options] script.js"].map(isSupportedCodebuddyHelp), [true, false]);
  const adapter = createCodebuddyAdapter();
  assert.deepEqual(adapter.capabilities.supportedModelProtocols, ["openai-chat", "openai-responses"]);
  assert.equal((await adapter.probe(process.execPath)).available, false);
});

test("CodeBuddy isolates the matching product or enterprise account and rejects unknown account sources", async (t) => {
  const root = await temporary(t), profile = join(root, "home"), nativeDir = join(profile, ".codebuddy"), harnessDir = join(root, "member");
  const local = join(profile, "AppData", "Local"), data = join(profile, ".local", "share");
  const support = process.platform === "darwin" ? join(profile, "Library", "Application Support") : process.platform === "win32" ? local : data;
  const authDir = join(support, "CodeBuddyExtension", "Data", "Public", "auth"), pkg = join(root, "pkg");
  setEnv(t, { HOME: profile, LOCALAPPDATA: local, XDG_DATA_HOME: data, CODEBUDDY_AUTH_FILE_PATH: undefined });
  await Promise.all([nativeDir, harnessDir, authDir, join(pkg, "bin")].map(dir => mkdir(dir, { recursive: true })));
  const entry = join(pkg, "bin", "codebuddy"), product = { authentication: { id: productId } };
  await Promise.all([writeFile(entry, "#!/bin/sh\n"), json(join(pkg, "product.json"), product),
    json(join(nativeDir, "credentials.json"), { thirdPartyPlugin: { secret: "fixture" } }), json(join(nativeDir, "settings.json"), {})]);
  assert.equal(await resolveCodebuddyAuthId(entry), productId);
  const adapter = createCodebuddyAdapter(), install = installation(entry), auth = join(harnessDir, "auth.info");
  const share = () => adapter.shareLogin({ nativeDir, harnessDir, installation: install });
  const status = async () => adapter.loginStatus({ installation: install, environment: (await adapter.resolveLocation({ installation: install, harnessDir })).environment });
  const unrelated = join(authDir, "workbuddy-desktop.info"), selected = join(authDir, productId + ".info");
  await writeFile(unrelated, "unrelated");
  await assert.rejects(share(), { details: { code: "LOGIN_REQUIRED", engineName: "CodeBuddy Code CN", shareLogin: true } });
  await writeFile(selected, "matching");
  await utimes(selected, 0, 1);
  await share();
  assert.deepEqual([await readFile(auth, "utf8"), (await status()).state], ["matching", "logged-in"]);
  await assert.rejects(lstat(join(harnessDir, "credentials.json")), { code: "ENOENT" });
  process.env.CODEBUDDY_AUTH_FILE_PATH = unrelated;
  await share();
  assert.equal(await readlink(auth), await realpath(unrelated));
  delete process.env.CODEBUDDY_AUTH_FILE_PATH;
  await writeFile(join(root, "empty.info"), "{}");
  assert.equal((await adapter.loginStatus({ installation: install, environment: { env: { CODEBUDDY_AUTH_FILE_PATH: join(root, "empty.info") } } })).state,
    "logged-out");

  const customization = join(pkg, "customization.json"), enterpriseId = productId + "-custom-copilot_corp_example_com_8443";
  await json(customization, { endpoint: "https://copilot.corp.example.com:8443/api" });
  assert.equal(await resolveCodebuddyAuthId(entry), enterpriseId);
  const enterprise = join(authDir, enterpriseId + ".info");
  await json(enterprise, { accessToken: "fixture" });
  await share();
  assert.deepEqual([await readlink(auth), (await status()).state], [await realpath(enterprise), "logged-in"]);
  await json(customization, { branding: { binaryName: "corpbuddy" } });
  assert.equal(await resolveCodebuddyAuthId(entry), productId + "-custom-corpbuddy");

  const shimDir = join(root, "node_modules", ".bin"), vendor = ".pnpm/@tencent-ai+codebuddy-code@2.188.1/node_modules/@tencent-ai/codebuddy-code";
  const vendorDir = join(shimDir, "..", vendor), shim = join(shimDir, "codebuddy"), orphan = join(root, "unknown");
  await Promise.all([shimDir, vendorDir].map(dir => mkdir(dir, { recursive: true })));
  await Promise.all([writeFile(join(vendorDir, "cli.js"), "#!/usr/bin/env node\n"),
    json(join(vendorDir, "product.json"), product), json(join(vendorDir, "customization.json"), { endpoint: "http://127.0.0.1:1" })]);
  await writeFile(shim, '#!/bin/sh\nbasedir=$(dirname "$0")\nexec node "$basedir/../' + vendor + '/cli.js" "$@"\n');
  assert.equal(await resolveCodebuddyAuthId(shim), productId + "-custom-127_0_0_1_1");
  await writeFile(orphan, "#!/bin/sh\necho unknown\n");
  assert.equal(await resolveCodebuddyAuthId(orphan), undefined);
  await assert.rejects(adapter.shareLogin({ nativeDir, harnessDir, installation: installation(orphan) }),
    { details: { code: "ACCOUNT_SOURCE_UNRESOLVED" } });
});

test("CodeBuddy probes, launches and resumes with projected permissions over ACP", async (t) => {
  const cwd = await temporary(t), entryPath = await fakeCli(cwd), adapter = createCodebuddyAdapter(), extra = join(cwd, "extra");
  await mkdir(extra);
  const configDir = join(cwd, "profile");
  const base = { entryPath, cwd, environment: { homeDir: cwd, configDir } }, model = "example-org/shiko-test-model";
  await assert.rejects(adapter.openSession({ ...base, action: "new", permissionMode: "read-only",
    modelEndpoint: { protocol: "openai-chat", baseUrl: "http://127.0.0.1:1", apiKey: "fixture" } }),
    { code: "FAILED_PRECONDITION", message: /gateway sessions/ });
  await assert.rejects(adapter.openSession({ ...base, action: "new", permissionMode: "read-only" }),
    { code: "FAILED_PRECONDITION", message: /does not advertise/ });
  const { args } = await adapter.prepareLaunch({ ...base, action: "new", model, reasoningEffort: "high", systemPrompt: "identity", extraDirs: [extra] });
  assert.ok(args.includes("--acp"));
  for (const [flag, value] of [["--model", model], ["--effort", "high"], ["--append-system-prompt", "identity"], ["--add-dir", extra]])
    assert.equal(args[args.indexOf(flag) + 1], value);
  const probed = await adapter.probe(entryPath);
  assert.deepEqual([probed.available, probed.version], [true, version]);
  const session = await adapter.openSession({ ...base, action: "new", model: "glm-5.0", reasoningEffort: "high" });
  t.after(() => session.close());
  assert.equal(await session.fileSize?.(), null);
  const sessionDir = join(configDir, "projects", "workspace");
  await mkdir(sessionDir, { recursive: true });
  const sessionFile = join(sessionDir, "fresh.jsonl");
  await writeFile(sessionFile, "日志");
  assert.equal(await session.fileSize?.(), Buffer.byteLength("日志"));
  await writeFile(sessionFile, "日志 plus");
  assert.equal(await session.fileSize?.(), Buffer.byteLength("日志 plus"));
  const turn = await session.send("ping");
  assert.deepEqual([turn.complete, turn.text], [true, "pong from codebuddy"]);
  await session.close();
  assert.equal(await session.fileSize?.(), null);
  const saved = { ...base, nativeSessionId: "fresh" };
  const resumed = await adapter.openSession({ ...saved, action: "resume" });
  t.after(() => resumed.close());
  assert.deepEqual([(await adapter.readHistory(saved)).messages.length, (await resumed.history?.())?.messages.length], [2, 2]);
  await resumed.close();

  const nativeDir = join(cwd, "native"), harnessDir = join(cwd, "member"), auth = join(cwd, "auth.info");
  await Promise.all([nativeDir, harnessDir, join(cwd, ".codebuddy")].map(dir => mkdir(dir, { recursive: true })));
  await writeFile(auth, "fixture");
  setEnv(t, { CODEBUDDY_AUTH_FILE_PATH: auth });
  const from = join(nativeDir, "settings.json"), to = join(harnessDir, "settings.json"), member = { permissions: { deny: ["Write"] }, theme: "dark" };
  const share = async () => { await adapter.shareLogin({ nativeDir, harnessDir }); return JSON.parse(await readFile(to, "utf8")); };
  await json(to, member);
  const bypass = { defaultMode: "bypassPermissions", allow: ["Read"] }, edits = { deny: ["Edit"], allow: ["Read"] };
  const merged = { deny: ["Write", "Edit"], allow: ["Read"] }, grep = { ...merged, allow: ["Read", "Grep"] };
  for (const [native, expected] of [
    [{ permissions: bypass, mcpServers: { nativeOnly: { command: "echo" } } }, { ...member.permissions, ...bypass }],
    [{}, member.permissions], [{ permissions: edits }, merged], [null, grep], [{}, { deny: ["Write"], allow: ["Grep"] }],
  ] as const) {
    if (expected === merged) await json(to, member, "\uFEFF");
    if (native) await json(from, native);
    else {
      await json(to, { ...member, permissions: grep });
      await writeFile(from, "{ broken");
    }
    const { permissions, mcpServers, theme } = await share();
    assert.deepEqual([permissions, mcpServers, theme], [expected, undefined, "dark"]);
  }
  await Promise.all([json(from, { permissions: { defaultMode: "plan" } }), writeFile(to, "{ member-broken")]);
  await assert.rejects(share());
  assert.equal(await readFile(to, "utf8"), "{ member-broken");
  await json(to, member);
  const nativeSessionId = "with-mode";
  for (const [defaultMode, expected] of [["plan", [{ sessionId: nativeSessionId, configId: "mode", value: "plan" }]], ["auto", []]] as const) {
    await json(join(cwd, ".codebuddy", "settings.json"), { permissions: { defaultMode } });
    const session = await adapter.openSession({ entryPath, cwd, action: "resume", nativeSessionId, environment: { configDir: harnessDir } });
    t.after(() => session.close());
    assert.deepEqual(JSON.parse((await session.send("hi")).text ?? ""), expected);
    await session.close();
  }
  for (const [permissionMode, value] of [
    ["read-only", "plan"], ["edits", "acceptEdits"], ["full-access", "bypassPermissions"],
  ] as const) {
    const session = await adapter.openSession({ entryPath, cwd, action: "resume", nativeSessionId, environment: { configDir: harnessDir }, permissionMode });
    try { assert.deepEqual(JSON.parse((await session.send("hi")).text ?? ""), [{ sessionId: nativeSessionId, configId: "mode", value }]); }
    finally { await session.close(); }
  }
});

test("CodeBuddy gateway sizes its own headless transcript", async t => {
  const root = await temporary(t), entryPath = await fakeCli(root), configDir = join(root, "gateway");
  const session = await createCodebuddyAdapter().openSession({
    entryPath, cwd: root, action: "resume", nativeSessionId: "thread",
    environment: { homeDir: root, configDir },
    modelEndpoint: { baseUrl: "http://127.0.0.1:1", apiKey: "fixture", defaultModelId: "fixture" },
  });
  try {
    assert.equal(await session.fileSize?.(), null);
    const dir = join(configDir, "shiko-profile", "projects", "workspace");
    await mkdir(dir, { recursive: true });
    const file = join(dir, "thread.jsonl");
    await writeFile(file, "日志");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志"));
    await writeFile(file, "日志 plus");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志 plus"));
  } finally { await session.close(); }
  assert.equal(await session.fileSize?.(), null);
});
