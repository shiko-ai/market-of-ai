import * as assert from "node:assert/strict";
import { test } from "node:test";
import { createOpenCodeAdapter } from "./index.js";

test("OpenCode refuses tool-free sessions through both adapter entry points", async () => {
  const adapter = createOpenCodeAdapter();
  const options = { entryPath: process.execPath, cwd: process.cwd(), action: "new" as const, omitTools: true };
  const unsupported = { code: "NOT_SUPPORTED", details: { code: "ADAPTER_TOOL_FREE_UNSUPPORTED" } };
  assert.notEqual(adapter.capabilities.toolFreeSessions, true);
  await assert.rejects(adapter.prepareLaunch(options), unsupported);
  await assert.rejects(adapter.openSession(options), unsupported);
});
