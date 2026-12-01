import * as assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HostMcpSyncResult } from "@vortex-of-ai/ai-law-contracts";
import { JsonRpcPeer, LineTransport } from "@vortex-of-ai/ai-tide-core";
import { adapterVersion } from "./adapter-version.js";
import { AntigravityBridgeHost } from "./bridge-host.js";

test("upgrades the tool cache and clears the stale state only after an aligned sidecar hello", { timeout: 6_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ag-catalog-"));
  const dir = join(root, "runtime");
  await mkdir(dir);
  const cache = join(dir, "antigravity-secretary-mcp-tools.json");
  await writeFile(cache, JSON.stringify({ tools: [{ name: "legacy" }] }));
  const host = new AntigravityBridgeHost(dir);
  const peers: JsonRpcPeer[] = [];
  t.after(async () => {
    peers.forEach((peer) => peer.close());
    await host.close();
    await rm(root, { recursive: true, force: true });
  });
  await host.start();
  async function hello(version?: string) {
    const next = new Promise<HostMcpSyncResult>((resolve) => {
      const off = host.onHostMcpChange((result) => { off(); resolve(result); });
    });
    const socket = connect(host.bridgeSocketPath);
    const peer = new JsonRpcPeer(new LineTransport({ input: socket, output: socket, onClose: () => socket.destroy() }));
    peers.push(peer);
    await once(socket, "connect");
    peer.notify("bridge.hello", { adapterVersion: version });
    return next;
  }

  assert.equal((await hello()).reason, "BRIDGE_VERSION_MISMATCH");
  const tools = [{ name: "read_memory" }, { name: "list_setup_resources" }];
  const catalog = { providerPluginId: "shiko.as-ai-has-written", providerVersion: "0.4.0", channels: {
    "shiko-secretary": { tools, count: tools.length, fingerprint: "catalog-digest" },
  } };
  const updated = await host.syncHostMcp(catalog);
  assert.deepEqual(updated.updatedChannels, ["shiko-secretary"]);
  assert.equal(updated.hostReloadRequired, true);
  const saved = JSON.parse(await readFile(cache, "utf8"));
  assert.equal(saved.providerVersion, catalog.providerVersion);
  assert.equal(saved.adapterVersion, adapterVersion);
  assert.deepEqual(saved.tools, tools);
  assert.deepEqual((await host.syncHostMcp(catalog)).updatedChannels, []);
  assert.equal((await hello(adapterVersion)).hostReloadRequired, false);
});
