import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createZcodeAdapter, isSupportedZcodeVersion, parseZcodeVersion, ZCODE_TARGET_ID } from "./index.js";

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
  await Promise.all([mkdir(join(nativeDir, "cli"), { recursive: true }), mkdir(harnessDir)]);
  await writeFile(join(nativeDir, "cli", "config.json"), '{"token":"demo"}', { mode: 0o600 });
  const installation = { targetId: ZCODE_TARGET_ID, displayName: "ZCode", kind: "cli" as const, entryPath: join(root, "zcode.cjs"), version: "0.16.9", available: true };
  const { environment } = await adapter.resolveLocation({ installation, harnessDir });
  assert.equal(environment.env?.ZCODE_DATA_BASE_DIR, harnessDir);
  assert.deepEqual(await adapter.loginStatus({ installation, environment }), { state: "logged-out" });
  await adapter.shareLogin({ nativeDir, harnessDir });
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
  "session/send": () => ({ text: JSON.stringify(modeCalls) }),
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
    assert.deepEqual(JSON.parse((await session.send("hi")).text ?? ""), []);
    await session.close();
  }
});
