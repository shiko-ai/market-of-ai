import * as assert from "node:assert/strict";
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
