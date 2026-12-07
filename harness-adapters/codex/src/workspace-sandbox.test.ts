import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CodexAdapter } from "./index.js";
import { CodexStdioMcpProxy } from "./mcp-router.js";

test("Codex keeps its native tool boundary until an outer write launcher is present", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "codex-boundary-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const adapter = new CodexAdapter();
  const plan = (env: Record<string, string>) => adapter.prepareLaunch({
    action: "new", cwd, entryPath: process.execPath, environment: { env },
  });
  const arg = 'sandbox_mode="danger-full-access"';
  for (const env of [{}, { SHIKO_SANDBOX_EXEC: "/sandbox/launcher" }, { SHIKO_SANDBOX_WRITE_BOUNDARY: "1" }])
    assert.equal((await plan(env as Record<string, string>)).args.includes(arg), false);
  assert.ok((await plan({ SHIKO_SANDBOX_EXEC: "/sandbox/launcher", SHIKO_SANDBOX_WRITE_BOUNDARY: "1" })).args.includes(arg));
});

test("the Codex host MCP proxy uses the same execution prefix and temporary root", { skip: process.platform !== "darwin" }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "codex-mcp-boundary-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), outside = join(root, "outside");
  await mkdir(workspace);
  const launcher = join(root, "launch"), script = join(workspace, "server.cjs");
  const profile = "(version 1)(allow default)(deny file-write*)(allow file-write* (subpath " + JSON.stringify(workspace) + "))";
  await writeFile(launcher, "#!/bin/sh\nexec /usr/bin/sandbox-exec -p '" + profile.replaceAll("'", "'\\''") + "' \"$@\"\n", { mode: 0o700 });
  await writeFile(script, `
const fs = require("node:fs"), readline = require("node:readline");
let denial;
try { fs.writeFileSync(process.argv[2], "unexpected"); }
catch (error) { denial = error.code; }
fs.writeFileSync(process.env.TMPDIR + "/marker", denial + ":" + String(process.env.SHIKO_SANDBOX_EXEC));
readline.createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (request.id !== undefined) process.stdout.write(JSON.stringify({
    jsonrpc: "2.0", id: request.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "test", version: "1" } }
  }) + "\\n");
});
`);
  const proxy = await CodexStdioMcpProxy.spawn({
    name: "shiko-group-chat", transport: "stdio", command: process.execPath, args: [script, outside],
    env: { TMPDIR: root, SHIKO_SANDBOX_EXEC: "caller-controlled" },
  }, { SHIKO_SANDBOX_EXEC: launcher, TMPDIR: workspace, TMP: workspace, TEMP: workspace });
  try {
    await proxy.ensureInitialized();
    assert.equal(await readFile(join(workspace, "marker"), "utf8"), "EPERM:undefined");
    await assert.rejects(readFile(outside), { code: "ENOENT" });
  } finally { await proxy.close(); }
});
