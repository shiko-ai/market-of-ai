import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import test, { type TestContext } from "node:test";
import type { HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";
import { findPathExecutables } from "@vortex-of-ai/ai-tide-core";
import { createZcodeAdapter, isSupportedZcodeVersion, parseZcodeVersion, ZCODE_TARGET_ID } from "./index.js";
import { zcodeProtocolMcpServers } from "./mcp.js";
import { prepareZcodeGatewayConfig, seedZcodeCliConfig } from "./provider.js";
import { zcodeExtraDirs } from "./shared.js";

async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "zcode-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("ZCode finds npm-global executables outside PATH", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await temporary(t));
  const entry = join(root, ".npm-global", "bin", "zcode");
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
  const extraDirs = zcodeExtraDirs().filter(dir => dir.startsWith(root + sep));
  assert.deepEqual(await findPathExecutables(["zcode"], { extraDirs }), [entry]);
});

test("ZCode lists configured model variants without exposing gateway or provider credentials", async t => {
  const root = await temporary(t), storage = join(root, ".zcode");
  await mkdir(join(storage, "v2"), { recursive: true });
  await writeFile(join(storage, "v2", "config.json"), JSON.stringify({ provider: {
    demo: { options: { apiKey: "fixture-key" }, models: { native: { name: "Native", reasoning: { variants: { off: {}, high: {} } } }, disabled: { enabled: false } } },
    disabled: { enabled: false, models: { hidden: {} } },
    "shiko-gateway": { models: { temporary: {} } },
  } }));
  assert.deepEqual(await createZcodeAdapter().listModels({ entryPath: join(root, "zcode"), environment: { homeDir: root } }), {
    source: "config", models: [{ id: "demo/native", label: "Native", providerId: "demo", reasoningEfforts: ["off", "high"] }],
  });
});

test("ZCode discovers supported builds and shares login through an isolated ZCODE_DATA_BASE_DIR", async (t) => {
  assert.deepEqual(["0.16.9\n", "zcode 1.0.0", "opencode v2.3.2"].map(parseZcodeVersion), ["0.16.9", "1.0.0", null]);
  assert.deepEqual(["0.16.9", "1.0.0", "0.15.9"].map(isSupportedZcodeVersion), [true, true, false]);
  const root = await temporary(t), adapter = createZcodeAdapter();
  for (const [version, supported] of [["0.16.9", true], ["0.12.0", false]] as const) {
    const entryPath = join(root, supported ? "zcode-ok" : "zcode-old");
    await writeFile(entryPath, `#!${process.execPath}\nconsole.log(${JSON.stringify(version)});\n`, { mode: 0o755 });
    const result = await adapter.probe(entryPath);
    assert.deepEqual([result.targetId, result.version, result.available], [ZCODE_TARGET_ID, version, supported]);
  }
  const app = join(root, "ZCode.app"), appEntry = join(app, "Contents", "Resources", "glm", "zcode.cjs"), badApp = join(root, "Bad.app");
  await Promise.all([mkdir(join(app, "Contents", "Resources", "glm"), { recursive: true }), mkdir(badApp)]);
  await writeFile(appEntry, `console.log("0.16.9");\n`, { mode: 0o755 });
  const appProbe = await adapter.probe(app), appLaunch = await adapter.prepareLaunch({ entryPath: app, cwd: root, action: "new" });
  assert.deepEqual([appProbe.available, appProbe.version, appProbe.entryPath, appLaunch.args[0]], [true, "0.16.9", appEntry, appEntry]);
  assert.deepEqual([(await adapter.probe(badApp)).available, (await adapter.probe(badApp)).reason], [false, "ENTRY_NOT_EXECUTABLE"]);
  const nativeDir = join(root, "native"), harnessDir = join(root, "member");
  const profile = join(harnessDir, ".zcode");
  await Promise.all([join(nativeDir, "cli"), join(nativeDir, "v2"), join(profile, "cli")].map(dir => mkdir(dir, { recursive: true })));
  const nativeConfig = join(nativeDir, "cli", "config.json");
  const config = join(profile, "cli", "config.json");
  await writeFile(nativeConfig, '{"mcp":{"personal":true}}', { mode: 0o600 });
  await symlink(nativeConfig, config);
  await writeFile(join(nativeDir, "v2", "provider_config.json"), '{"providers":[{"id":"demo"}]}', { mode: 0o600 });
  const installation = { targetId: ZCODE_TARGET_ID, displayName: "ZCode", kind: "cli" as const, entryPath: join(root, "zcode.cjs"), version: "0.16.9", available: true };
  const { environment } = await adapter.resolveLocation({ installation, harnessDir });
  assert.deepEqual([environment.homeDir, environment.env?.HOME, environment.env?.ZCODE_DATA_BASE_DIR, environment.env?.ZCODE_STORAGE_DIR],
    [harnessDir, harnessDir, harnessDir, profile]);
  assert.deepEqual(await adapter.loginStatus({ installation, environment }), { state: "logged-out" });
  await adapter.shareLogin({ nativeDir, harnessDir });
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")), {});
  assert.equal(await readFile(nativeConfig, "utf8"), '{"mcp":{"personal":true}}');
  assert.equal((await lstat(join(profile, "v2", "provider_config.json"))).isSymbolicLink(), true);
  assert.deepEqual(await adapter.loginStatus({ installation, environment }), { state: "logged-in" });
});

test("ZCode resumes build and yolo sessions without changing their modes", async (t) => {
  const cwd = await temporary(t), entryPath = join(cwd, "zcode.cjs");
  await writeFile(entryPath, `
const { createInterface } = require("node:readline");
const modeCalls = [];
const handlers = {
  "session/resume": ({ sessionId }) => ({ session: { sessionId, mode: sessionId === "already-yolo" ? "yolo" : "build" } }),
  "session/setMode": (params) => { modeCalls.push(params); return { ok: true }; },
  "session/send": ({ sessionId, inputId }) => {
    const send = (turnId, payload) => console.log(JSON.stringify({
      method: "session/event", params: { sessionId, turnId, type: "turn.completed", payload }
    }));
    send("old", { inputId: "old", response: "stale" });
    setImmediate(() => send("current", { inputId, response: JSON.stringify(modeCalls), toolCallCount: 0 }));
    return { accepted: true, sessionId, stateRevision: 1 };
  },
  "runtime/capabilities": () => ({}), "session/subscribe": () => ({}), "session/close": () => ({}),
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (handlers[method]) console.log(JSON.stringify({ id, result: handlers[method](params) }));
});
`);
  const adapter = createZcodeAdapter(), resume = { entryPath, cwd, action: "resume" as const };
  for (const nativeSessionId of ["old-build", "already-yolo"]) {
    const session = await adapter.openSession({ ...resume, nativeSessionId });
    t.after(() => session.close());
    const events: HarnessTurnEvent[] = [];
    session.onEvent(event => events.push(event));
    const result = await session.send("hi");
    assert.deepEqual(JSON.parse(result.text ?? ""), []);
    assert.deepEqual(events.filter(e => e.type === "turn-completed").map(e => e.result), [result]);
    assert.deepEqual(result.toolCalls, []);
    await session.close();
  }

  const homeDir = join(cwd, "gateway-profile");
  const storage = join(homeDir, ".zcode");
  await mkdir(join(storage, "v2"), { recursive: true });
  const desktopConfig = join(storage, "v2", "config.json");
  const nativeConfig = JSON.stringify({ provider: { personal: { options: { apiKey: "personal-key" }, models: { native: {} } } } });
  await writeFile(desktopConfig, nativeConfig);
  const gateway = await adapter.openSession({ ...resume, nativeSessionId: "gateway-session",
    environment: { homeDir }, modelEndpoint: {
      protocol: "openai-chat", baseUrl: "https://gateway.example/v1", apiKey: "lease-key", defaultModelId: "model",
    } });
  t.after(() => gateway.close());
  const gatewayConfig = join(storage, "cli", "config.json");
  const config = JSON.parse(await readFile(gatewayConfig, "utf8"));
  assert.equal((await lstat(gatewayConfig)).mode & 0o777, 0o600);
  assert.equal(config.provider["shiko-gateway"].options.apiKey, "lease-key");
  assert.equal(config.provider.personal, undefined);
  await gateway.close();
  assert.deepEqual(JSON.parse(await readFile(gatewayConfig, "utf8")), {});
  assert.equal((await lstat(gatewayConfig)).mode & 0o777, 0o600);
  assert.equal(await readFile(desktopConfig, "utf8"), nativeConfig);
});

test("ZCode maps host MCP servers to the app-server protocol shape", () => {
  assert.deepEqual(zcodeProtocolMcpServers([
    { name: "shiko-group-chat", transport: "stdio", command: process.execPath, args: ["/tmp/host.mjs"], env: { SHIKO_HOME: "home" } },
    { name: "remote", transport: "http", url: "https://example.test/mcp", headers: { Authorization: "Bearer x" } },
  ]), [
    { name: "shiko-group-chat", command: process.execPath, args: ["/tmp/host.mjs"], env: [{ name: "SHIKO_HOME", value: "home" }] },
    { name: "remote", type: "http", url: "https://example.test/mcp", headers: [{ name: "Authorization", value: "Bearer x" }] },
  ]);
});

test("ZCode gateway config isolates its lease and restores the original provider and model", async (t) => {
  const root = await temporary(t), cli = join(root, "cli"), file = join(cli, "config.json");
  await mkdir(cli, { recursive: true });
  const previous = { plugins: { demo: true }, model: { main: "native/model" },
    provider: { native: { name: "Native", kind: "anthropic", options: { apiKey: "personal-key", baseURL: "https://native" } } } };
  await writeFile(file, JSON.stringify(previous));
  const endpoint = {
    protocol: "openai-chat" as const, baseUrl: "https://gateway.example/v1", apiKey: "lease-key",
    defaultModelId: "model-a", models: [{ id: "model-a" }],
  };
  const gateway = await prepareZcodeGatewayConfig(root, endpoint, "model-a");
  t.after(gateway.restore);
  const generated = JSON.parse(await readFile(file, "utf8"));
  assert.equal(generated.model.main, "shiko-gateway/model-a");
  assert.deepEqual(generated.provider["shiko-gateway"].options, {
    baseURL: "https://gateway.example/v1", apiKey: "lease-key", apiKeyRequired: true,
  });
  assert.equal(generated.provider.native, undefined);
  assert.deepEqual(generated.plugins, { demo: true });
  await writeFile(file, JSON.stringify({ ...generated, plugins: { demo: false } }));
  await assert.rejects(prepareZcodeGatewayConfig(root, { ...endpoint, apiKey: "other-lease" }, "model-a"), { code: "BUSY" });
  await gateway.restore();
  await gateway.restore();
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { ...previous, plugins: { demo: false } });
});

test("ZCode seeds the headless CLI config from the desktop provider registry", async (t) => {
  const root = await temporary(t), storage = join(root, ".zcode");
  await mkdir(join(storage, "v2"), { recursive: true });
  await writeFile(join(storage, "v2", "config.json"), JSON.stringify({ provider: {
    disabled: { name: "Disabled", enabled: false, options: { apiKey: "x" }, models: { m: {} } },
    native: { name: "Native", kind: "anthropic", enabled: true, options: { apiKey: "key", baseURL: "https://native" }, models: { "glm-5": {} } },
  } }));
  await seedZcodeCliConfig(storage, [storage]);
  const cli = JSON.parse(await readFile(join(storage, "cli", "config.json"), "utf8"));
  assert.equal(cli.model.main, "native/glm-5");
  assert.equal(cli.provider.native.options.apiKey, "key");
  assert.equal(cli.provider.disabled, undefined);
});
