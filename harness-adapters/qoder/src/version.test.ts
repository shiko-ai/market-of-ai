import * as assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
