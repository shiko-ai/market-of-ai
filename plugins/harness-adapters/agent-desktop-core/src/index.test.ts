import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAgentDesktopAdapter, DesktopSession, selectDesktopWindow, type DesktopAppProfile } from "./index.js";

test("desktop window sessions cannot report a native conversation file size", async () => {
  const profile: DesktopAppProfile = { targetId: "desktop", displayName: "Fixture", appPaths: [], processNames: [], appNames: [], nativeDir: "." };
  const session = new DesktopSession(profile, 0, "Window", "Window", { entryPath: ".", cwd: ".", action: "new" });
  assert.equal(await session.fileSize(), null);
  await session.close();
  assert.equal(await session.fileSize(), null);
});

test("agent desktop probes an installed app and declares tier-2 desktop capabilities", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-desktop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "WorkBuddy.app");
  await mkdir(join(app, "Contents", "Info.plist"), { recursive: true });
  const profile: DesktopAppProfile = { targetId: "workbuddy-desktop", displayName: "WorkBuddy",
    appPaths: [app], processNames: ["WorkBuddy"], appNames: ["WorkBuddy"], nativeDir: root };
  const adapter = createAgentDesktopAdapter(profile);
  assert.equal(adapter.targetId, "workbuddy-desktop");
  assert.deepEqual([adapter.kind, adapter.capabilities.history, adapter.capabilities.mcp,
    adapter.capabilities.modelOverride, adapter.capabilities.steer], ["desktop", false, false, false, false]);
  const withMcp = createAgentDesktopAdapter({ ...profile, mcpConfigPaths: [join(root, "mcp.json")] });
  assert.equal(withMcp.capabilities.mcp, true);
  const probe = await adapter.probe(app);
  assert.deepEqual([probe.available, probe.kind], [true, "desktop"]);
  const missing = await adapter.probe(join(root, "Missing.app"));
  assert.deepEqual([missing.available, missing.reason], [false, "ENTRY_NOT_FOUND"]);
});

test("a desktop profile accepts only its own app bundle", { skip: process.platform !== "darwin" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "agent-desktop-bundles-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function app(name: string, id: string) {
    const path = join(root, name + ".app"), contents = join(path, "Contents");
    await mkdir(contents, { recursive: true });
    await writeFile(join(contents, "Info.plist"),
      '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>' + id + '</string></dict></plist>');
    return path;
  }
  const [cn, international] = await Promise.all([app("Domestic", "cn.fixture.app"), app("International", "com.fixture.app")]);
  const adapter = createAgentDesktopAdapter({ targetId: "intl", displayName: "Fixture", appPaths: [international],
    bundleIds: ["com.fixture.app"], processNames: ["Electron"], appNames: ["International"], nativeDir: root });
  assert.equal((await adapter.probe(cn)).reason, "DESKTOP_BUNDLE_ID_MISMATCH");
  const plan = await adapter.prepareLaunch({ action: "new", cwd: root, entryPath: cn });
  assert.deepEqual(plan.args, ["-a", international]);
});

test("a merged desktop installation uses its own data root while legacy bundles retain theirs",
  { skip: process.platform !== "darwin" }, async t => {
    const root = await mkdtemp(join(tmpdir(), "agent-desktop-profile-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const modernDir = join(root, "modern-data"), legacyDir = join(root, "legacy-data");
    const adapter = createAgentDesktopAdapter({
      targetId: "fixture", displayName: "Fixture", appPaths: [], processNames: ["Electron"], appNames: ["Fixture"],
      bundleIds: ["com.fixture.app", "com.fixture.legacy"], nativeDir: modernDir,
      mcpConfigPaths: [join(modernDir, "mcp.json")],
      legacyConfig: { bundleId: "com.fixture.legacy", nativeDir: legacyDir, mcpConfigPaths: [join(legacyDir, "mcp.json")] },
    });
    for (const [name, bundle, data] of [["New", "com.fixture.app", modernDir], ["Old", "com.fixture.legacy", legacyDir]]) {
      const path = join(root, name + ".app"), contents = join(path, "Contents");
      await mkdir(contents, { recursive: true });
      await writeFile(join(contents, "Info.plist"),
        '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>' + bundle + '</string></dict></plist>');
      const installation = await adapter.probe(path);
      assert.equal(installation.configDir, data);
      assert.equal((await adapter.resolveLocation({ installation })).nativeDir, data);
    }
  });
test("desktop window matching never replaces a missing requested title without opt-in", () => {
  const profile = { displayName: "Fixture", windowPattern: "Chat", windowMatch: "contains" as const };
  assert.equal(selectDesktopWindow(["Chat Archive", "Chat"], profile), "Chat");
  assert.equal(selectDesktopWindow(["Chat Archive", "Chat"], profile, "Chat Archive"), "Chat Archive");
  assert.throws(() => selectDesktopWindow(["Chat Archive"], profile, "Chat"), {
    code: "FAILED_PRECONDITION", details: { code: "DESKTOP_WINDOW_NOT_FOUND" },
  });
  assert.equal(selectDesktopWindow(["Chat Archive"], { ...profile, allowSingleWindowFallback: true }, "Chat"), "Chat Archive");
  assert.throws(() => selectDesktopWindow(["Chat One", "Chat Two"], profile), {
    code: "FAILED_PRECONDITION", details: { code: "DESKTOP_WINDOW_AMBIGUOUS", windows: ["Chat One", "Chat Two"] },
  });
  assert.throws(() => selectDesktopWindow(["Chat"], { ...profile, windowPattern: "[", windowMatch: "regex" }), {
    code: "FAILED_PRECONDITION", details: { code: "DESKTOP_WINDOW_PATTERN_INVALID" },
  });
});
