import * as assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMiniMaxCodeAdapter, isSupportedMiniMaxCodeVersion, parseMiniMaxCodeVersion } from "./index.js";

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
