import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWindsurfDesktopAdapter, profile } from "./index.js";

test("windsurf-desktop validates bundleId com.exafunction.windsurf and honest beta dispatchOnly metadata", async (t) => {
  const adapter = createWindsurfDesktopAdapter();
  assert.equal(adapter.targetId, "windsurf-desktop");
  assert.equal(adapter.kind, "desktop");
  assert.equal(adapter.capabilities.dispatchOnly, true);
  assert.equal(adapter.capabilities.releaseTier, "beta");
  assert.deepEqual(profile.bundleIds, ["com.exafunction.windsurf"]);

  const root = await mkdtemp(join(tmpdir(), "windsurf-desktop-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const validApp = join(root, "Windsurf.app");
  await mkdir(join(validApp, "Contents"), { recursive: true });
  await writeFile(
    join(validApp, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.exafunction.windsurf</string><key>CFBundleShortVersionString</key><string>1.12.0</string></dict></plist>`,
  );
  const probed = await adapter.probe(validApp);
  assert.equal(probed.available, true);
  assert.equal(probed.version, "1.12.0");
});
