import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";
import { createZcodeAdapter, isSupportedZcodeVersion, parseZcodeVersion, ZCODE_TARGET_ID } from "./index.js";
import { prepareZcodeMcp } from "./mcp.js";

async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "zcode-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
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
});

test("ZCode injects host MCP servers into the isolated CLI config and restores it", async (t) => {
  const root = await temporary(t), cli = join(root, "cli");
  await mkdir(cli, { recursive: true });
  const file = join(cli, "config.json");
  await writeFile(file, JSON.stringify({ plugins: { demo: true } }));
  const mcp = await prepareZcodeMcp(root, [{
    name: "shiko-group-chat", transport: "stdio", command: process.execPath, args: ["/tmp/host.mjs"], env: { SHIKO_HOME: root },
  }], { HOME: root });
  const merged = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(merged.mcp.servers["shiko-group-chat"].args, ["/tmp/host.mjs"]);
  assert.equal(merged.mcp.servers["shiko-group-chat"].env.SHIKO_HOME, root);
  assert.deepEqual(merged.plugins, { demo: true });
  await mcp.cleanup();
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { plugins: { demo: true } });
});
