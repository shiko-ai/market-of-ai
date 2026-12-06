import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAgentDesktopAdapter, selectDesktopWindow, type DesktopAppProfile } from "./index.js";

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
