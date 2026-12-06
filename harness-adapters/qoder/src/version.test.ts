import * as assert from "node:assert/strict";
import { test } from "node:test";
import { isSupportedQoderVersion, parseQoderVersion } from "./index.js";

test("qoder parses its version and rejects another CLI", () => {
  assert.equal(parseQoderVersion("qoder 1.2.3\n"), "1.2.3");
  assert.equal(parseQoderVersion("opencode v2.3.2"), null);
  assert.equal(isSupportedQoderVersion("1.2.3"), true);
  assert.equal(isSupportedQoderVersion("0.0.1"), false);
});
