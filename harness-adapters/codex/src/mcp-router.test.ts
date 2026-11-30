import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { JsonRpcPeer, LineTransport } from "@vortex-of-ai/ai-tide-core";
import { CodexAdapter } from "./index.js";
import { CodexMcpHost, HOST_MCP_SERVER_NAMES } from "./mcp-router.js";

async function pingChannels(host: CodexMcpHost): Promise<void> {
  await Promise.all(HOST_MCP_SERVER_NAMES.map(async name => {
    const client = connect(host.mcpSocketPathFor(name));
    const peer = new JsonRpcPeer(new LineTransport({ input: client, output: client, onClose: () => client.destroy() }));
    const reply = await peer.call("ping", {}, 1_000).finally(() => peer.close());
    assert.deepEqual(reply, {});
  }));
}

test("Codex preserves host sockets through recovery and checks the desktop before reopening", async (t) => {
  const runtimeDir = await mkdtemp(join(tmpdir(), "shiko-cx-test-"));
  let installed = false, quit = 0;
  const adapter = new CodexAdapter({ runtimeDir, hasDesktopApp: async () => installed, quitDesktopApp: async () => { quit++; return false; } });
  const host = new CodexMcpHost(runtimeDir), replacement = adapter.mcpHost!;
  const blockedPath = dirname(host.mcpSocketPath);
  t.after(async () => {
    await host.close();
    await replacement.close();
    await rm(blockedPath, { force: true });
    await rm(runtimeDir, { recursive: true, force: true });
  });
  await mkdir(dirname(blockedPath), { recursive: true });
  await writeFile(blockedPath, "keep");
  await assert.rejects(Promise.all([host.start(), host.start()]));
  assert.equal(await readFile(blockedPath, "utf8"), "keep");
  await unlink(blockedPath);
  await host.start();
  await pingChannels(host);
  await replacement.start();
  await host.close();
  await pingChannels(replacement);
  const installation = { targetId: adapter.targetId, displayName: adapter.displayName, kind: adapter.kind, entryPath: process.execPath, version: null, available: true };
  const reopen = { action: "reopen-desktop", installation, cwd: tmpdir() } as const;
  if (!adapter.capabilities.openDesktop) return assert.rejects(adapter.recover(reopen), { code: "NOT_SUPPORTED" });
  for (const [present, code] of [[false, "DESKTOP_APP_NOT_INSTALLED"], [true, "DESKTOP_QUIT_TIMEOUT"]] as const) {
    installed = present;
    await assert.rejects(adapter.recover(reopen), { code: "FAILED_PRECONDITION", details: { code } });
  }
  assert.equal(quit, 1);
});
