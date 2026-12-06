import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAgentDesktopAdapter } from "./index.js";
import { loadDesktopProfile } from "./profile.js";

test("agent desktop profile overrides window matching and focus settings", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-desktop-profile-"));
  const previous = process.env.SHIKO_HOME;
  process.env.SHIKO_HOME = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.SHIKO_HOME;
    else process.env.SHIKO_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  const defaults = { targetId: "fixture", displayName: "Fixture", appPaths: ["/Applications/Fixture.app"],
    processNames: ["Fixture"], appNames: ["Fixture"], nativeDir: "/tmp/fixture" };
  assert.equal(await loadDesktopProfile(defaults), defaults);
  await mkdir(join(root, "agent-desktop"), { recursive: true });
  const profile = join(root, "agent-desktop", "fixture.json");
  const adapter = createAgentDesktopAdapter(defaults);
  assert.equal(adapter.capabilities.dispatchOnly, true);
  await writeFile(profile, "{");
  await assert.rejects(adapter.loginStatus(), { code: "FAILED_PRECONDITION" });
  await writeFile(profile, JSON.stringify({
    processNames: ["Fixture 2"], submitKey: "cmd-enter", windowMatch: "regex", windowPattern: "^Sol\\d+",
    promptPreamble: "reply via MCP", restoreFocus: true, submitDelayMs: 400,
    mcpConfigPaths: ["~/.fixture/mcp.json"],
  }));
  assert.deepEqual(await loadDesktopProfile(defaults), { ...defaults, processNames: ["Fixture 2"],
    submitKey: "cmd-enter", windowMatch: "regex", windowPattern: "^Sol\\d+", promptPreamble: "reply via MCP",
    restoreFocus: true, submitDelayMs: 400, mcpConfigPaths: ["~/.fixture/mcp.json"] });
  assert.deepEqual(await adapter.loginStatus(), { state: "unknown" });
});
