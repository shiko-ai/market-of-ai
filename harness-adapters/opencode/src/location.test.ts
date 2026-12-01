import * as assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { HARNESS_STEER_REASONS, type HarnessInstallation } from "@vortex-of-ai/ai-law-contracts";
import { OpenCodeAdapter } from "./index.js";

const installation: HarnessInstallation = { targetId: "opencode-cli", displayName: "OpenCode", kind: "cli", entryPath: join(homedir(), "tools", "opencode"), available: true, version: "1.19.5" };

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
const { appendFileSync } = require("node:fs");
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
  const session = await new OpenCodeAdapter().openSession({
    entryPath, cwd: root, action: "new", model: "prov/m1", systemPrompt: "sys", reasoningEffort: "high",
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
  assert.deepEqual(JSON.parse(turn.text ?? "{}"), {
    model: { providerID: "prov", modelID: "m1" }, system: "sys", variant: "high", parts: [{ type: "text", text: "mid-turn" }],
  });
  await waitFor("SSE closed");
});
