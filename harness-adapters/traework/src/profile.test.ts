import * as assert from "node:assert/strict";
import { test } from "node:test";
import { adapterPlugin, createTraeworkAdapter, profile } from "./index.js";

test("TraeWork desktop profile matches its plugin manifest", () => {
  assert.equal(profile.targetId, "traework-desktop");
  assert.equal(adapterPlugin.manifest.id, "vortex.adapter.traework");
  assert.deepEqual(profile.mcpConfigPaths, ["~/Library/Application Support/TRAE SOLO/User/mcp.json", "~/Library/Application Support/TraeWork/User/mcp.json"]);
  assert.equal(createTraeworkAdapter().capabilities.mcp, true);
});
