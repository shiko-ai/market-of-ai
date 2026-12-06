import * as assert from "node:assert/strict";
import { test } from "node:test";
import { adapterPlugin, profile } from "./index.js";

test("TraeWork CN desktop profile matches its plugin manifest", () => {
  assert.equal(profile.targetId, "traework-cn-desktop");
  assert.equal(adapterPlugin.manifest.id, "vortex.adapter.traework-cn");
});
