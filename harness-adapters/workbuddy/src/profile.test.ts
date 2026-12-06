import * as assert from "node:assert/strict";
import { test } from "node:test";
import { adapterPlugin, createWorkbuddyAdapter, profile } from "./index.js";

test("WorkBuddy desktop profile matches its plugin manifest", () => {
  assert.equal(profile.targetId, "workbuddy-desktop");
  assert.equal(adapterPlugin.manifest.id, "vortex.adapter.workbuddy");
  assert.deepEqual(profile.mcpConfigPaths, ["~/.workbuddy/mcp.json", "~/.workbuddy/.mcp.json"]);
  assert.equal(createWorkbuddyAdapter().capabilities.mcp, true);
});
