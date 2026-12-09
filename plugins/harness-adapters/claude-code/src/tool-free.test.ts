import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createClaudeCodeAdapter } from "./index.js";

test("Claude tool-free launch applies on new sessions and resume; regular launches keep native defaults", async t => {
  const root = await mkdtemp(join(tmpdir(), "claude-options-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapter = createClaudeCodeAdapter();
  const options = { action: "new" as const, entryPath: process.execPath, cwd: root, environment: { configDir: root } };
  const ordinary = (await adapter.prepareLaunch(options)).args;
  assert.equal(adapter.capabilities.toolFreeSessions, true);
  assert.equal(ordinary.includes("--tools"), false);
  assert.equal(ordinary.includes("--safe-mode"), false);
  assert.equal(ordinary[ordinary.indexOf("--setting-sources") + 1], "user,project,local");
  for (const [permissionMode, expected] of [
    ["read-only", "plan"], ["edits", "acceptEdits"], ["full-access", "bypassPermissions"],
  ] as const) {
    const { args } = await adapter.prepareLaunch({ ...options, permissionMode });
    assert.equal(args[args.indexOf("--permission-mode") + 1], expected);
  }
  for (const action of ["new", "resume"] as const) {
    const { args } = await adapter.prepareLaunch({ ...options, action, nativeSessionId: "fixture",
      omitTools: true, permissionMode: "full-access", extraDirs: [join(root, "sibling")] });
    for (const key of ["--tools", "--setting-sources"]) assert.equal(args[args.indexOf(key) + 1], "");
    for (const key of ["--safe-mode", "--disable-slash-commands", "--strict-mcp-config", "--no-chrome"]) assert.ok(args.includes(key));
    assert.equal(args[args.indexOf("--disallowedTools") + 1], "mcp__*");
    assert.equal(args.includes("--permission-mode"), false);
    assert.equal(args.includes("--add-dir"), false);
  }
  await assert.rejects(adapter.prepareLaunch({ ...options, omitTools: true,
    skills: [{ name: "unexpected", dirPath: root }] }), /cannot mount/);
  await assert.rejects(adapter.openSession({ ...options, omitTools: true,
    mcpServers: [{ name: "unexpected", transport: "stdio", command: process.execPath }] }), /cannot mount/);
});
