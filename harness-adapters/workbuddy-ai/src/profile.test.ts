import * as assert from "node:assert/strict";
import { test } from "node:test";
import { adapterPlugin, profile } from "./index.js";

test("WorkBuddy AI desktop profile matches its plugin manifest", () => {
  assert.equal(profile.targetId, "workbuddy-ai-desktop");
  assert.equal(adapterPlugin.manifest.id, "vortex.adapter.workbuddy-ai");
});
