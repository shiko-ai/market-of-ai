import * as assert from "node:assert/strict";
import { test } from "node:test";
import { createMiniMaxCodeAdapter, isSupportedMiniMaxCodeVersion, parseMiniMaxCodeVersion } from "./index.js";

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
