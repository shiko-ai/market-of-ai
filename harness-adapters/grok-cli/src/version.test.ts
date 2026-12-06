import * as assert from "node:assert/strict";
import { test } from "node:test";
import { isSupportedGrokVersion, parseGrokVersion } from "./index.js";

test("grok-cli parses its version and rejects another CLI", () => {
  assert.equal(parseGrokVersion("grok-cli 1.2.3\n"), "1.2.3");
  assert.equal(parseGrokVersion("opencode v2.3.2"), null);
  assert.equal(isSupportedGrokVersion("1.2.3"), true);
  assert.equal(isSupportedGrokVersion("0.0.1"), false);
});
