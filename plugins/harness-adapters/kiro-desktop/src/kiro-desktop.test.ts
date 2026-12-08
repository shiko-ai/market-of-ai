import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKiroDesktopAdapter, profile } from "./index.js";

test("kiro-desktop validates bundleId dev.kiro.desktop and honest beta dispatchOnly metadata", async (t) => {
  const adapter = createKiroDesktopAdapter();
  assert.equal(adapter.targetId, "kiro-desktop");
  assert.equal(adapter.kind, "desktop");
  assert.equal(adapter.capabilities.dispatchOnly, true);
  assert.equal(adapter.capabilities.releaseTier, "beta");
  assert.deepEqual(profile.bundleIds, ["dev.kiro.desktop"]);

  const root = await mkdtemp(join(tmpdir(), "kiro-desktop-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const validApp = join(root, "Kiro.app");
  await mkdir(join(validApp, "Contents"), { recursive: true });
  await writeFile(
    join(validApp, "Contents", "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.kiro.desktop</string><key>CFBundleShortVersionString</key><string>0.9.5</string></dict></plist>`,
  );
  const probed = await adapter.probe(validApp);
  assert.equal(probed.available, true);
  assert.equal(probed.version, "0.9.5");
});
