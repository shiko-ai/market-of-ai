import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createZedDesktopAdapter, profile } from "./index.js";

test("zed-desktop validates dev.zed.Zed / Preview bundleIds, context_servers MCP key, and honest non-Electron isolation", async (t) => {
  const adapter = createZedDesktopAdapter();
  assert.equal(adapter.targetId, "zed-desktop");
  assert.equal(adapter.kind, "desktop");
  assert.equal(adapter.capabilities.dispatchOnly, true);
  assert.equal(adapter.capabilities.releaseTier, "beta");
  assert.equal(adapter.capabilities.mcp, true);
  assert.equal(adapter.capabilities.skills, false);
  assert.equal(adapter.capabilities.isolatedProfile, false);
  assert.equal(profile.mcpConfigKey, "context_servers");
  assert.deepEqual(profile.bundleIds, ["dev.zed.Zed", "dev.zed.Zed-Preview"]);

  const root = await mkdtemp(join(tmpdir(), "zed-desktop-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const validApp = join(root, "Zed.app");
  await mkdir(join(validApp, "Contents"), { recursive: true });
  await writeFile(
    join(validApp, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.zed.Zed</string><key>CFBundleShortVersionString</key><string>0.180.2</string></dict></plist>`,
  );
  const probed = await adapter.probe(validApp);
  assert.equal(probed.available, true);
  assert.equal(probed.version, "0.180.2");
});
