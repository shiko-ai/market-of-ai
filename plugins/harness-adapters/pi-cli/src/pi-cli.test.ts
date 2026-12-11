import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPiCliAdapter, isSupportedPiHelp, isSupportedPiVersion, parsePiModels, parsePiVersion } from "./index.js";

test("pi-cli version, help, and models parser work cleanly", () => {
  assert.equal(parsePiVersion("0.73.1\n"), "0.73.1");
  assert.equal(parsePiVersion("claude 1.2.3"), null);
  assert.equal(isSupportedPiVersion("0.73.1"), true);
  assert.equal(isSupportedPiVersion("0.20.0"), false);
  assert.equal(isSupportedPiHelp("Usage: pi [options]\n  --mode <mode>  text, json, or rpc\n"), true);
  assert.deepEqual(
    parsePiModels("anthropic/claude-sonnet-4\nopenai  gpt-5\n"),
    [
      { id: "anthropic/claude-sonnet-4", providerId: "anthropic" },
      { id: "openai/gpt-5", providerId: "openai" },
    ],
  );
});

test("pi-cli RPC session supports steer, LF framing with U+2028, 3-protocol models.json loopback without /v1/v1, and local usage scan", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-rpc-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const seenPaths: string[] = [];
  const server = createServer((req, res) => {
    seenPaths.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;

  const fakeBin = join(root, "fake-pi");
  await writeFile(
    fakeBin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("0.73.1"); process.exit(0); }
if (args.includes("--help")) { console.log("Usage: pi [options]\\n  --mode <mode>  Output mode: text, json, or rpc\\n"); process.exit(0); }
if (args.includes("--list-models")) { console.log("anthropic/claude-sonnet-4\\nopenai/gpt-5"); process.exit(0); }
let buf = "";
let steered = "";
process.stdin.on("data", async (chunk) => {
  buf += chunk.toString("utf8");
  let idx = buf.indexOf("\\n");
  while (idx >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (line.trim()) {
      const cmd = JSON.parse(line);
      if (cmd.type === "get_state") {
        process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "get_state", success: true, data: { sessionId: "pi-sess-1", sessionFile: path.join(args[args.indexOf("--session-dir") + 1], "pi-sess-1.jsonl") } }) + "\\n");
      } else if (cmd.type === "steer") {
        steered = cmd.message;
        process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "steer", success: true, data: { disposition: "queued" } }) + "\\n");
      } else if (cmd.type === "prompt") {
        process.stdout.write(JSON.stringify({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
        const modelsPath = path.join(process.env.PI_CODING_AGENT_DIR, "models.json");
        let reply = "pi\\u2028ok";
        if (fs.existsSync(modelsPath)) {
          const raw = fs.readFileSync(modelsPath, "utf8");
          if (raw.includes("sk-pi-secret")) throw new Error("plaintext key leaked to models.json");
          const cfg = JSON.parse(raw);
          const p = cfg.providers.shiko;
          const suffix = p.api === "anthropic-messages" ? "/v1/messages" : p.api === "openai-responses" ? "/responses" : "/chat/completions";
          const res = await fetch(p.baseUrl + suffix, { method: "POST" });
          reply = p.api + ":" + res.status;
        }
        setTimeout(() => {
          const text = steered ? reply + "|steered:" + steered : reply;
          process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } }) + "\\n");
          process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
        }, 60);
      }
    }
    idx = buf.indexOf("\\n");
  }
});
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const adapter = createPiCliAdapter();
  assert.equal(adapter.capabilities.releaseTier, "ga");
  assert.equal(adapter.capabilities.steer, true);

  const probed = await adapter.probe(fakeBin);
  assert.equal(probed.available, true);
  assert.equal((await adapter.listModels({ entryPath: fakeBin })).models.length, 2);

  // Test U+2028 safe framing + live steer without gateway
  const baseLoc = await adapter.resolveLocation({ installation: probed, identityProfileDir: join(root, "plain") });
  const plainSession = await adapter.openSession({ entryPath: fakeBin, cwd: root, action: "new", environment: baseLoc.environment });
  assert.equal(plainSession.nativeSessionId, "pi-sess-1");
  const sessionFile = join(baseLoc.environment!.configDir!, "sessions", "pi-sess-1.jsonl");
  assert.equal(await plainSession.fileSize?.(), null);
  await writeFile(sessionFile, "日志");
  assert.equal(await plainSession.fileSize?.(), Buffer.byteLength("日志"));
  await writeFile(sessionFile, "日志 plus");
  assert.equal(await plainSession.fileSize?.(), Buffer.byteLength("日志 plus"));
  const pendingTurn = plainSession.send("start work");
  await new Promise((r) => setTimeout(r, 15));
  const steerRes = await plainSession.steer!("focus on tests");
  assert.deepEqual(steerRes, { accepted: true, mode: "native" });
  const plainTurn = await pendingTurn;
  assert.equal(plainTurn.complete, true);
  assert.equal(plainTurn.text, "pi\u2028ok|steered:focus on tests");
  await plainSession.close();
  assert.equal(await plainSession.fileSize?.(), null);

  // Test 3-protocol loopback gateway rejecting double /v1 and zero plaintext key on disk
  for (const [protocol, expectedPath] of [
    ["openai-chat", "/v1/chat/completions"],
    ["openai-responses", "/v1/responses"],
    ["anthropic-messages", "/v1/messages"],
  ] as const) {
    const loc = await adapter.resolveLocation({
      installation: probed,
      identityProfileDir: join(root, `gw-${protocol}`),
      isolatedConfig: true,
    });
    const session = await adapter.openSession({
      entryPath: fakeBin,
      cwd: root,
      action: "new",
      model: "claude-sonnet-4",
      environment: loc.environment,
      modelEndpoint: {
        protocol,
        baseUrl: `http://127.0.0.1:${port}/v1/`,
        apiKey: "sk-pi-secret",
        defaultModelId: "claude-sonnet-4",
      },
    });
    const turn = await session.send("ping");
    assert.equal(turn.complete, true);
    assert.ok(turn.text?.includes(":200"));
    await session.close();
    assert.equal(seenPaths.at(-1), expectedPath);
    assert.ok(!seenPaths.at(-1)?.includes("/v1/v1"));
  }

  // Test local usage scan from sessions/*.jsonl
  const usageRoot = join(root, "usage-agent");
  const sessionsDir = join(usageRoot, "sessions");
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(
    join(sessionsDir, "sess-1.jsonl"),
    JSON.stringify({
      id: "e1",
      timestamp: "2026-12-08T01:00:00Z",
      message: {
        role: "assistant",
        model: "claude-sonnet-4",
        usage: { input: 500, output: 120, cacheRead: 200, cacheWrite: 50 },
      },
    }) + "\n",
  );
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = usageRoot;
  t.after(() => {
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevDir;
  });
  const usage = await adapter.readUsage();
  assert.equal(usage.scannedFiles.length, 1);
  assert.equal(usage.scannedFiles[0]?.records[0]?.inputTokens, 500);
  assert.equal(usage.scannedFiles[0]?.records[0]?.outputTokens, 120);
  assert.equal(usage.scannedFiles[0]?.records[0]?.cacheReadTokens, 200);
});
