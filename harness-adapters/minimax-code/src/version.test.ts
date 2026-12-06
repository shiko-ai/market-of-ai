import * as assert from "node:assert/strict";
import { test } from "node:test";
import { isSupportedMiniMaxCodeVersion, parseMiniMaxCodeVersion } from "./index.js";

test("minimax-code parses its version and rejects another CLI", () => {
  assert.equal(parseMiniMaxCodeVersion("minimax-code 1.2.3\n"), "1.2.3");
  assert.equal(parseMiniMaxCodeVersion("opencode v2.3.2"), null);
  assert.equal(isSupportedMiniMaxCodeVersion("1.2.3"), true);
  assert.equal(isSupportedMiniMaxCodeVersion("0.0.1"), false);
});
