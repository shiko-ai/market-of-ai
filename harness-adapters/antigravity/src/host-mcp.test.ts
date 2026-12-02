import * as assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HostMcpSyncResult } from "@vortex-of-ai/ai-law-contracts";
import { JsonRpcPeer, LineTransport } from "@vortex-of-ai/ai-tide-core";
import { adapterVersion } from "./adapter-version.js";
import { AntigravityBridgeHost } from "./bridge-host.js";
import { createAntigravityAdapter } from "./index.js";
import { defaultAntigravityConfigDir, defaultAntigravityDataDir, isolatedAntigravityDataDir } from "./location.js";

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

test("isolates Antigravity setup and native discovery for a non-default Shiko home", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ag-guard-"))), home = join(root, "host"), shikoHome = join(root, "shiko");
  const previous = new Map(["HOME", "USERPROFILE", "SHIKO_HOME", "ANTIGRAVITY_CONFIG_DIR", "ANTIGRAVITY_APP_DATA_DIR"].map(key => [key, process.env[key]]));
  let adapter: ReturnType<typeof createAntigravityAdapter> | undefined;
  t.after(async () => { for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    try { await adapter?.dispose(); } finally { await rm(root, { recursive: true, force: true }); } });
  process.env.HOME = process.env.USERPROFILE = home; delete process.env.ANTIGRAVITY_CONFIG_DIR; delete process.env.ANTIGRAVITY_APP_DATA_DIR;
  for (const value of ["", "  ", join(home, ".shiko")]) { process.env.SHIKO_HOME = value; assert.equal(defaultAntigravityConfigDir(), join(home, ".gemini", "config")); assert.equal(defaultAntigravityDataDir(), join(home, ".gemini", "antigravity")); }
  assert.equal(isolatedAntigravityDataDir(), undefined);
  process.env.SHIKO_HOME = shikoHome; process.env.ANTIGRAVITY_CONFIG_DIR = ` ${join(root, "config")} `; process.env.ANTIGRAVITY_APP_DATA_DIR = ` ${join(root, "data")} `;
  assert.equal(defaultAntigravityConfigDir(), join(root, "config")); assert.equal(defaultAntigravityDataDir(), join(root, "data")); delete process.env.SHIKO_HOME; delete process.env.ANTIGRAVITY_CONFIG_DIR; delete process.env.ANTIGRAVITY_APP_DATA_DIR;
  assert.equal(isolatedAntigravityDataDir(shikoHome), join(shikoHome, "antigravity-isolated", "antigravity"));
  const config = join(shikoHome, "antigravity-isolated", "config"); adapter = createAntigravityAdapter({ homeDir: shikoHome }); await adapter.prepare();
  for (const file of ["config.json", "mcp_config.json", "sidecars/shiko-antigravity-bridge/sidecar.json"]) assert.ok(JSON.parse(await readFile(join(config, file), "utf8")));
  for (const dir of [join(home, ".gemini", "skills", "host-root"), join(home, ".gemini", "antigravity", "plugins", "host-plugin", "skills", "host-skill"), join(config, "skills", "isolated")]) { await mkdir(dir, { recursive: true }); await writeFile(join(dir, "SKILL.md"), "fixture"); }
  const { skills, plugins } = await adapter.discoverNativeAssets(); assert.deepEqual(skills.map(asset => asset.name), ["isolated"]); assert.deepEqual(plugins, []); await assert.rejects(readFile(join(home, ".gemini", "config", "config.json")), { code: "ENOENT" });
});
