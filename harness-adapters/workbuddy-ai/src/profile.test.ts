import * as assert from "node:assert/strict";
import { test } from "node:test";
import { adapterPlugin, createWorkbuddyAiAdapter, profile } from "./index.js";

test("WorkBuddy AI desktop profile matches its plugin manifest", () => {
  assert.equal(profile.targetId, "workbuddy-ai-desktop");
  assert.equal(adapterPlugin.manifest.id, "vortex.adapter.workbuddy-ai");
  assert.deepEqual(profile.mcpConfigPaths, ["~/.workbuddy-ai/mcp.json", "~/.workbuddy-ai/.mcp.json"]);
  assert.equal(createWorkbuddyAiAdapter().capabilities.mcp, true);
});
