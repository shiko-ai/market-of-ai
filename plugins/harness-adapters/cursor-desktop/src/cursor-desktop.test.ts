import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCursorDesktopAdapter, profile } from "./index.js";

test("cursor-desktop declares accurate macOS bundleId, native paths, and rejects mismatched bundles", async (t) => {
  const adapter = createCursorDesktopAdapter();
  assert.equal(adapter.targetId, "cursor-desktop");
  assert.equal(adapter.kind, "desktop");
  assert.equal(adapter.capabilities.dispatchOnly, true);
  assert.equal(adapter.capabilities.releaseTier, "beta");
  assert.equal(adapter.capabilities.mcp, true);
  assert.equal(adapter.capabilities.skills, true);
  assert.equal(adapter.capabilities.isolatedProfile, true);
  assert.deepEqual(profile.bundleIds, ["com.todesktop.230313mzl4w4u92"]);

  const root = await mkdtemp(join(tmpdir(), "cursor-desktop-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const wrongApp = join(root, "Fake.app");
  await mkdir(join(wrongApp, "Contents"), { recursive: true });
  await writeFile(
    join(wrongApp, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.other</string><key>CFBundleShortVersionString</key><string>1.0.0</string></dict></plist>`,
  );
  const wrongProbe = await adapter.probe(wrongApp);
  assert.equal(wrongProbe.available, false);
  assert.equal(wrongProbe.reason, "DESKTOP_BUNDLE_ID_MISMATCH");

  const validApp = join(root, "Cursor.app");
  await mkdir(join(validApp, "Contents"), { recursive: true });
  await writeFile(
    join(validApp, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.todesktop.230313mzl4w4u92</string><key>CFBundleShortVersionString</key><string>2.4.0</string></dict></plist>`,
  );
  const validProbe = await adapter.probe(validApp);
  assert.equal(validProbe.available, true);
  assert.equal(validProbe.version, "2.4.0");
});
