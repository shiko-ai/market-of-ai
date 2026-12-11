import * as assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createQoderCnAdapter, isSupportedQoderCnVersion, parseQoderCnVersion } from "./index.js";

test("qoder-cn parses its version and rejects another CLI", () => {
  assert.equal(parseQoderCnVersion("qoder-cn 1.2.3\n"), "1.2.3");
  assert.equal(parseQoderCnVersion("opencode v2.3.2"), null);
  assert.equal(isSupportedQoderCnVersion("1.2.3"), true);
  assert.equal(isSupportedQoderCnVersion("0.0.1"), false);
});

test("qoder-cn reads login credentials only from its launch environment", async (t) => {
  const name = "QODERCN_PERSONAL_ACCESS_TOKEN";
  const previous = process.env[name];
  process.env[name] = "parent-only";
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
  const adapter = createQoderCnAdapter();
  assert.deepEqual(await adapter.loginStatus({}), { state: "unknown" });
  assert.deepEqual(await adapter.loginStatus({ environment: { env: { [name]: "profile-key" } } }), { state: "logged-in" });
});
test("qoder-cn reads the model list from its selected CLI configuration", async t => {
  const homeDir = await mkdtemp(join(tmpdir(), "qoder-cn-models-")), entryPath = join(homeDir, "qoder");
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const args = ["--list-models", "--config-dir", homeDir];
  await writeFile(entryPath, [
    "#!" + process.execPath,
    `if (JSON.stringify(process.argv.slice(2)) !== ${JSON.stringify(JSON.stringify(args))}) process.exit(3)`,
    'console.log("Available models:\\n  auto  Automatic routing\\n  fixture-model - Preview\\n")',
  ].join("\n"), { mode: 0o755 });
  assert.deepEqual(await createQoderCnAdapter().listModels({ entryPath, environment: { homeDir, configDir: homeDir } }), {
    source: "cli", models: [{ id: "auto" }, { id: "fixture-model" }],
  });
});

test("qoder-cn sends the selected profile, model and reasoning options to the ACP launcher", async t => {
  const configDir = await mkdtemp(join(tmpdir(), "qodercn-profile-"));
  t.after(() => rm(configDir, { recursive: true, force: true }));
  const { args, env } = await createQoderCnAdapter().prepareLaunch({
    entryPath: process.execPath, cwd: configDir, action: "new", model: "fixture", reasoningEffort: "high",
    environment: { configDir },
  });
  assert.ok(args.includes("--acp"));
  for (const [flag, value] of [["--config-dir", configDir], ["--model", "fixture"], ["--reasoning-effort", "high"]])
    assert.equal(args[args.indexOf(flag) + 1], value);
  assert.equal(env.QODERCN_CONFIG_DIR, configDir);
});

test("qoder-cn counts the current ACP transcript and returns null after close", async t => {
  const root = await mkdtemp(join(tmpdir(), "qoder-cn-acp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "qoder");
  await writeFile(entryPath, [
    "#!" + process.execPath,
    'const { createInterface } = require("node:readline");',
    'createInterface({ input: process.stdin }).on("line", line => {',
    '  const { id, method } = JSON.parse(line); if (id === undefined) return;',
    '  const result = method === "initialize" ? { protocolVersion: 1 } : method === "session/new" ? { sessionId: "fixture" } : { stopReason: "end_turn" };',
    '  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));',
    '});',
  ].join("\n"), { mode: 0o755 });
  const session = await createQoderCnAdapter().openSession({ entryPath, cwd: root, action: "new", environment: { homeDir: root, configDir: root } });
  try {
    assert.equal(await session.fileSize?.(), 0);
    await session.send("日志");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志"));
  } finally { await session.close(); }
  assert.equal(await session.fileSize?.(), null);
});
