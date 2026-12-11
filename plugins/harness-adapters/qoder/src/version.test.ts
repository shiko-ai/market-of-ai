import * as assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createQoderAdapter, isSupportedQoderVersion, parseQoderVersion } from "./index.js";

test("qoder parses its version and rejects another CLI", () => {
  assert.equal(parseQoderVersion("qoder 1.2.3\n"), "1.2.3");
  assert.equal(parseQoderVersion("opencode v2.3.2"), null);
  assert.equal(isSupportedQoderVersion("1.2.3"), true);
  assert.equal(isSupportedQoderVersion("0.0.1"), false);
});

test("qoder reads login credentials only from its launch environment", async (t) => {
  const name = "QODER_PERSONAL_ACCESS_TOKEN";
  const previous = process.env[name];
  process.env[name] = "parent-only";
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
  const adapter = createQoderAdapter();
  assert.deepEqual(await adapter.loginStatus({}), { state: "unknown" });
  assert.deepEqual(await adapter.loginStatus({ environment: { env: { [name]: "profile-key" } } }), { state: "logged-in" });
});
test("qoder reads the model list from its selected CLI configuration", async t => {
  const homeDir = await mkdtemp(join(tmpdir(), "qoder-models-")), entryPath = join(homeDir, "qoder");
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const args = ["--list-models", "--config-dir", homeDir];
  await writeFile(entryPath, [
    "#!" + process.execPath,
    `if (JSON.stringify(process.argv.slice(2)) !== ${JSON.stringify(JSON.stringify(args))}) process.exit(3)`,
    'console.log("Available models:\\n  auto  Automatic routing\\n  fixture-model - Preview\\n")',
  ].join("\n"), { mode: 0o755 });
  assert.deepEqual(await createQoderAdapter().listModels({ entryPath, environment: { homeDir, configDir: homeDir } }), {
    source: "cli", models: [{ id: "auto" }, { id: "fixture-model" }],
  });
});

test("qoder passes the selected effort before the first ACP prompt even without an effort option", async t => {
  const root = await mkdtemp(join(tmpdir(), "qoder-acp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "qoder"), stateFile = join(root, "prompt.json");
  await writeFile(entryPath, [
    "#!" + process.execPath,
    'const { writeFileSync } = require("node:fs"), { createInterface } = require("node:readline");',
    'const args = process.argv.slice(2); if (!args.includes("--acp")) process.exit(3);',
    'const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;',
    'const model = flag("--model") ?? "default", effort = flag("--reasoning-effort") ?? "low";',
    'createInterface({ input: process.stdin }).on("line", line => {',
    '  const { id, method } = JSON.parse(line);',
    '  if (id === undefined) return;',
    '  let result;',
    '  if (method === "initialize") result = { protocolVersion: 1, agentCapabilities: {} };',
    '  else if (method === "session/new") result = { sessionId: "fixture", configOptions: [{ id: "model", currentValue: model, options: [{value: "fixture"}] }] };',
    '  else if (method === "session/prompt") {',
    `    writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ model, effort }));`,
    '    result = { stopReason: "end_turn" };',
    '  }',
    '  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));',
    '});',
  ].join("\n"), { mode: 0o755 });
  const session = await createQoderAdapter().openSession({
    entryPath, cwd: root, action: "new", model: "fixture", reasoningEffort: "high", environment: { homeDir: root },
  });
  t.after(() => session.close());
  assert.equal(await session.fileSize?.(), 0);
  await session.send("First prompt");
  assert.ok((await session.fileSize?.())! > 0);
  await session.close();
  assert.equal(await session.fileSize?.(), null);
  assert.deepEqual(JSON.parse(await readFile(stateFile, "utf8")), { model: "fixture", effort: "high" });
});
