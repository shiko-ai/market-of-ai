import * as assert from "node:assert/strict";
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
