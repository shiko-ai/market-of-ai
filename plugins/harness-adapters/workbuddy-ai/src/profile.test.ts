import * as assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapterPlugin, createWorkbuddyAiAdapter, profile } from "./index.js";

test("WorkBuddy AI desktop profile matches its plugin manifest", () => {
  assert.equal(profile.targetId, "workbuddy-ai-desktop");
  assert.equal(adapterPlugin.manifest.id, "vortex.adapter.workbuddy-ai");
  assert.deepEqual(profile.mcpConfigPaths, ["~/.workbuddy-ai/mcp.json", "~/.workbuddy-ai/.mcp.json"]);
  assert.equal(createWorkbuddyAiAdapter().capabilities.mcp, true);
});

test("workbuddy-ai gateway sizes its own bundled CLI session file", { skip: process.platform !== "darwin" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "workbuddy-size-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "Fixture.app"), contents = join(app, "Contents");
  const cli = join(app, profile.bundledCliRelPath!);
  await mkdir(join(contents, "Resources", "app.asar.unpacked", "cli", "bin"), { recursive: true });
  await writeFile(join(contents, "Info.plist"), '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.workbuddy.workbuddy-ai</string></dict></plist>');
  await writeFile(cli, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const configDir = join(root, "profile");
  const session = await createWorkbuddyAiAdapter().openSession({
    entryPath: app, cwd: root, action: "resume", nativeSessionId: "thread",
    environment: { homeDir: root, configDir },
    modelEndpoint: { baseUrl: "http://127.0.0.1:1", apiKey: "fixture", defaultModelId: "test-model" },
  });
  try {
    assert.equal(await session.fileSize?.(), null);
    const dir = join(configDir, "shiko-profile", "projects", "workspace");
    await mkdir(dir, { recursive: true });
    const file = join(dir, "thread.jsonl");
    await writeFile(file, "日志");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志"));
    await writeFile(file, "日志 plus");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志 plus"));
  } finally { await session.close(); }
  assert.equal(await session.fileSize?.(), null);
});
