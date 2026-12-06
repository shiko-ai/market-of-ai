import * as assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMiniMaxCodeAdapter, isSupportedMiniMaxCodeVersion, parseMiniMaxCodeVersion } from "./index.js";

test("MiniMax Code sets the provider model and thinking effort before its first prompt", async t => {
  const root = await mkdtemp(join(tmpdir(), "mcode-acp-model-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "mcode"), promptState = join(root, "prompt.json");
  await writeFile(entryPath, [
    "#!" + process.execPath,
    "const { writeFileSync } = require('node:fs'), { createInterface } = require('node:readline');",
    'let model = "m:default:first:u", effort = "low"; const changes = [];',
    'const selected = process.env.MCODE_FIXTURE_MODEL;',
    'const choices = [{ value: model, name: "Default" }, { value: selected, name: "Fixture" }];',
    'const configOptions = () => [{ id: "model", currentValue: model, options: choices }, { id: "thinkingEffort", currentValue: effort }];',
    'createInterface({ input: process.stdin }).on("line", line => {',
    '  const { id, method, params } = JSON.parse(line);',
    '  if (id === undefined) return;',
    '  let result;',
    '  if (method === "initialize") result = { protocolVersion: 1, agentCapabilities: {} };',
    '  else if (method === "session/new") result = { sessionId: "fixture", configOptions: configOptions() };',
    '  else if (method === "session/set_config_option") {',
    '    if (params.configId === "model" && params.value === selected) { model = params.value; effort = "low"; }',
    '    if (params.configId === "thinkingEffort" && model === selected) effort = params.value;',
    '    changes.push(params.configId);',
    '    result = { configOptions: configOptions() };',
    '  } else if (method === "session/prompt") {',
    `    writeFileSync(${JSON.stringify(promptState)}, JSON.stringify({ model, effort, changes }));`,
    '    result = { stopReason: "end_turn" };',
    '  }',
    '  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));',
    '});',
  ].join("\n"), { mode: 0o755 });
  for (const model of ["m:byok:vendor%2Ffixture:u", "m:byok:vendor%2Ffixture:v:turbo"]) {
    const session = await createMiniMaxCodeAdapter().openSession({
      entryPath, cwd: root, action: "new", model: "byok/vendor/fixture", reasoningEffort: "high",
      environment: { homeDir: root, env: { MCODE_FIXTURE_MODEL: model } },
    });
    try {
      await session.send("First prompt");
      assert.deepEqual(JSON.parse(await readFile(promptState, "utf8")), {
        model, effort: "high", changes: ["model", "thinkingEffort"],
      });
    } finally { await session.close(); }
  }
});

test("MiniMax Code lists enabled provider models from its CLI snapshot", async t => {
  const homeDir = await mkdtemp(join(tmpdir(), "mcode-models-")), entryPath = join(homeDir, "mcode");
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const snapshot = { providers: [
    { providerId: "byok", enabled: true, maskedApiKey: "fixture", models: [{ modelId: "fixture", displayName: "Fixture" }] },
    { providerId: "disabled", enabled: false, models: [{ modelId: "hidden" }] },
  ] };
  await writeFile(entryPath, [
    "#!" + process.execPath,
    'if (process.argv.slice(2).join(" ") !== "provider list --json") process.exit(3)',
    "console.log(" + JSON.stringify(JSON.stringify(snapshot)) + ")",
  ].join("\n"), { mode: 0o755 });
  assert.deepEqual(await createMiniMaxCodeAdapter().listModels({ entryPath, environment: { homeDir } }), {
    source: "cli", models: [{ id: "byok/fixture", providerId: "byok", label: "Fixture" }],
  });
});

test("minimax-code parses its version and rejects another CLI", () => {
  assert.equal(parseMiniMaxCodeVersion("minimax-code 1.2.3\n"), "1.2.3");
  assert.equal(parseMiniMaxCodeVersion("opencode v2.3.2"), null);
  assert.equal(isSupportedMiniMaxCodeVersion("1.2.3"), true);
  assert.equal(isSupportedMiniMaxCodeVersion("0.0.1"), false);
});

test("minimax-code reads login credentials only from its launch environment", async (t) => {
  const name = "MINIMAX_API_KEY";
  const previous = process.env[name];
  process.env[name] = "parent-only";
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
  const adapter = createMiniMaxCodeAdapter();
  assert.deepEqual(await adapter.loginStatus({}), { state: "unknown" });
  assert.deepEqual(await adapter.loginStatus({ environment: { env: { [name]: "profile-key" } } }), { state: "logged-in" });
});
