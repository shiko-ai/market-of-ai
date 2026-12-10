import * as assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { HARNESS_STEER_REASONS, type HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { findPathExecutables } from "@vortex-of-ai/ai-tide-core";
import { OpenCodeAdapter } from "./index.js";
import { reconcileOpenCodeAccountAuth } from "./account-auth.js";
import { openCodeExtraDirs, openCodeLoginStatus } from "./location.js";

const installation: HarnessInstallation = { targetId: "opencode-cli", displayName: "OpenCode", kind: "cli", entryPath: join(homedir(), "tools", "opencode"), available: true, version: "1.19.5" };

test("OpenCode finds native and npm-global executables outside PATH", { skip: process.platform === "win32" }, async t => {
  const temporary = await mkdtemp(join(tmpdir(), "opencode-discovery-"));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = await realpath(temporary), require = createRequire(import.meta.url);
  const fs = require("node:fs/promises") as typeof import("node:fs/promises");
  const stat = fs.stat;
  const fixtureStat = t.mock.method(fs, "stat", (path: string) => stat(path.startsWith(root + sep) ? path : join(root, "missing")));
  const fixtureHome = t.mock.method(require("node:os"), "homedir", () => root);
  syncBuiltinESMExports();
  const previous = process.env.PATH;
  t.after(() => {
    fixtureStat.mock.restore();
    fixtureHome.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
  });
  process.env.PATH = join(root, "path");
  assert.deepEqual(await openCodeLoginStatus({ environment: {} }), { state: "unknown" });
  const entries = [join(root, ".opencode", "bin", "opencode"), join(root, ".npm-global", "bin", "opencode")];
  for (const entry of entries) {
    await mkdir(dirname(entry), { recursive: true });
    await writeFile(entry, "", { mode: 0o755 });
  }
  assert.deepEqual(await findPathExecutables(["opencode"], { extraDirs: openCodeExtraDirs() }), entries);
});

test("OpenCode reconciles detached credentials through a symlink parent and preserves account ownership", async t => {
  const root = await mkdtemp(join(tmpdir(), "shiko-opencode-account-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const backing = join(root, "backing"), alias = join(root, "alias");
  await mkdir(backing);
  await symlink(backing, alias, "junction");
  const adapter = new OpenCodeAdapter(), harnessDir = join(alias, "identity"), harnessData = join(harnessDir, "data");
  const [a, b] = ["first", "second"].map(id => join(alias, id));
  const auth = (dir: string) => join(dir, "opencode", "auth.json");
  for (const [accountDir, value] of [[a, "A"], [b, "B"]]) {
    await mkdir(join(accountDir, "data", "opencode"), { recursive: true });
    await writeFile(auth(join(accountDir, "data")), JSON.stringify({ credential: value }));
  }
  const share = (identityProfileDir: string) => adapter.shareLogin({ harnessDir, nativeDir: root, identityProfileDir });
  await writeFile(join(a, "auth.lock"), "");
  await utimes(join(a, "auth.lock"), new Date(0), new Date(0));
  await share(a);
  await assert.rejects(lstat(join(a, "auth.lock")), { code: "ENOENT" });
  const target = auth(harnessData), temp = target + ".new";
  await writeFile(join(harnessData, "opencode", "opencode.db"), "identity database");
  await writeFile(temp, '{"refreshed":"A"}');
  const refreshed = new Date(Date.now() + 1_000);
  await utimes(temp, refreshed, refreshed);
  await rename(temp, target);
  await reconcileOpenCodeAccountAuth(a, harnessData, true);
  assert.equal(await readFile(auth(join(a, "data")), "utf8"), '{"refreshed":"A"}');
  assert.equal((await lstat(auth(join(a, "data")))).mtime.getTime(), refreshed.getTime());
  assert.equal(await readlink(target), await realpath(auth(join(a, "data"))));
  await writeFile(temp, '{"outdated":"A"}');
  await rename(temp, target);
  await share(b);
  assert.equal(await readlink(target), await realpath(auth(join(b, "data"))));
  assert.equal(await readFile(target, "utf8"), '{"credential":"B"}');
  await reconcileOpenCodeAccountAuth(a, harnessData, true);
  assert.equal(await readFile(target, "utf8"), '{"credential":"B"}');
  await assert.rejects(lstat(join(b, "data", "opencode", "opencode.db")), { code: "ENOENT" });
  assert.equal(await readFile(join(harnessData, "opencode", "opencode.db"), "utf8"), "identity database");
});

test("OpenCode redirects XDG paths and shares only the native credential file", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "shiko-opencode-login-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nativeDir = join(root, "native"), harnessDir = join(root, "member"), adapter = new OpenCodeAdapter();
  const native = await adapter.resolveLocation({ installation });
  assert.equal(native.nativeDir, join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode"));
  assert.equal(native.environment.env?.XDG_CONFIG_HOME, process.env.XDG_CONFIG_HOME || undefined);
  const member = await adapter.resolveLocation({ installation, harnessDir });
  assert.deepEqual(member.environment.env, { HOME: homedir(), XDG_CONFIG_HOME: join(harnessDir, "config"),
    XDG_DATA_HOME: join(harnessDir, "data"), XDG_STATE_HOME: join(harnessDir, "state"),
    XDG_CACHE_HOME: join(harnessDir, "cache"), TMPDIR: join(harnessDir, "tmp") });
  await assert.rejects(adapter.resolveLocation({ installation, harnessDir: "relative" }));
  await mkdir(nativeDir); await writeFile(join(nativeDir, "auth.json"), "native-login", { mode: 0o600 });
  const previous = process.env.XDG_CONFIG_HOME, xdg = join(root, "xdg"), config = join(xdg, "opencode"), file = join(config, "opencode.json");
  process.env.XDG_CONFIG_HOME = xdg;
  t.after(() => { if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous; });
  await mkdir(config, { recursive: true });
  const contents = JSON.stringify({ mcp: { local: { type: "local", command: ["echo", "a"] }, remote: { type: "remote", url: "https://example.invalid" } } });
  await writeFile(file, contents);
  const { mcps } = await adapter.discoverNativeAssets();
  assert.deepEqual(mcps.map(({ config }) => [config.type, config.command, config.args]), [["stdio", "echo", ["a"]], ["http", undefined, undefined]]);
  assert.equal(adapter.loginSharing, "link");
  await adapter.shareLogin({ nativeDir, harnessDir });
  const auth = join(harnessDir, "data", "opencode", "auth.json");
  assert.equal((await lstat(auth)).isSymbolicLink(), true);
  const extension = join(harnessDir, "config", "opencode", "opencode.json");
  assert.ok((await lstat(extension)).isSymbolicLink());
  await adapter.shareLogin({ nativeDir, harnessDir, nativeExtensions: false });
  await assert.rejects(lstat(extension), { code: "ENOENT" });
  assert.equal(await readFile(file, "utf8"), contents);
  await writeFile(join(nativeDir, "auth.json"), "refreshed-login");
  assert.equal(await readFile(auth, "utf8"), "refreshed-login");
  await adapter.shareLogin({ nativeDir, harnessDir });
  await rm(auth); await writeFile(auth, "independent-login");
  await adapter.shareLogin({ nativeDir, harnessDir });
  assert.equal(await readFile(auth, "utf8"), "independent-login");
});

test("OpenCode stops during SSE handshake and steers an active turn", { timeout: 8_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "shiko-opencode-steer-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "opencode.cjs"), activity = join(root, "activity");
  await writeFile(entryPath, `#!${process.execPath}
const { createServer } = require("node:http");
const { appendFileSync, renameSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const log = (entry) => appendFileSync(${JSON.stringify(activity)}, entry + "\\n");
let first = true;
let active;
createServer(async (req, res) => {
  const reply = (body) => res.end(JSON.stringify(body));
  switch (req.url) {
    case "/global/health": return reply({ healthy: true });
    case "/session": return reply({ id: "ses_test" });
    case "/session/status": return reply(active ? { ses_test: { type: "busy" } } : {});
    case "/event":
      if (first) {
        first = false;
        return log("GET /event");
      }
      res.setHeader("content-type", "text/event-stream");
      res.once("close", () => log("SSE closed"));
      return res.write("data: {}\\n\\n");
    case "/session/ses_test/abort":
      log("POST /abort");
      return reply(true);
    case "/session/ses_test/message":
      log("POST /message");
      const auth = join(process.env.XDG_DATA_HOME, "opencode", "auth.json");
      writeFileSync(auth + ".new", '{"refreshed":true}');
      renameSync(auth + ".new", auth);
      active = reply;
      return;
    case "/session/ses_test/prompt_async": {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.writeHead(204).end();
      active({ info: { role: "assistant" }, parts: [{ type: "text", text: Buffer.concat(chunks).toString() }] });
      active = undefined;
      return;
    }
    default: return res.writeHead(404).end();
  }
}).listen(port, "127.0.0.1");
`, { mode: 0o755 });
  const adapter = new OpenCodeAdapter(), account = join(root, "account"), harnessDir = join(root, "member");
  const shared = join(account, "data", "opencode", "auth.json"), target = join(harnessDir, "data", "opencode", "auth.json");
  await mkdir(join(account, "data", "opencode"), { recursive: true });
  await writeFile(shared, '{"seed":true}');
  const { environment } = await adapter.resolveLocation({ installation, harnessDir, identityProfileDir: account });
  const session = await adapter.openSession({
    entryPath, cwd: root, action: "new", model: "prov/m1", systemPrompt: "sys", reasoningEffort: "high", environment,
  });
  t.after(() => session.close());
  async function waitFor(entry: string) {
    for (let i = 0; i < 100; i++) {
      const log = await readFile(activity, "utf8").catch(() => "");
      if (log.includes(entry)) return;
      await delay(10);
    }
    assert.fail("Missing request or stream event: " + entry);
  }

  assert.deepEqual(await session.steer!("idle"), { accepted: false, outcome: "not-sent", reason: HARNESS_STEER_REASONS.TURN_ENDED });
  const stopped = session.send("stop before submission");
  await waitFor("GET /event");
  await session.interrupt!();
  const result = await stopped;
  assert.equal(result.accepted, false);
  assert.equal(result.error, "Turn interrupted.");
  assert.equal(await readFile(activity, "utf8"), "GET /event\nPOST /abort\n");

  const active = session.send("primary");
  await waitFor("POST /message");
  assert.deepEqual(await session.steer!("mid-turn", { messageId: "steer-id" }), { accepted: true, mode: "native" });
  const turn = await active;
  assert.equal(turn.complete, true);
  assert.equal(await readFile(shared, "utf8"), '{"refreshed":true}');
  assert.equal(await readlink(target), await realpath(shared));
  assert.deepEqual(JSON.parse(turn.text ?? "{}"), {
    model: { providerID: "prov", modelID: "m1" }, system: "sys", variant: "high", parts: [{ type: "text", text: "mid-turn" }],
  });
  await waitFor("SSE closed");
  await rm(target);
  await writeFile(target, "incomplete credentials");
  await session.close();
  assert.equal(await readFile(shared, "utf8"), '{"refreshed":true}');
});
