import * as assert from "node:assert/strict";
import { test } from "node:test";
import { isSupportedQoderCnVersion, parseQoderCnVersion } from "./index.js";

test("qoder-cn parses its version and rejects another CLI", () => {
  assert.equal(parseQoderCnVersion("qoder-cn 1.2.3\n"), "1.2.3");
  assert.equal(parseQoderCnVersion("opencode v2.3.2"), null);
  assert.equal(isSupportedQoderCnVersion("1.2.3"), true);
  assert.equal(isSupportedQoderCnVersion("0.0.1"), false);
});
