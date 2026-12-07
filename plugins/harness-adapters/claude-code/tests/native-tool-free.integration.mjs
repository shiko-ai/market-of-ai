import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createClaudeCodeAdapter } from "../dist/index.js";

import { discoverClaudeExecutables } from "../dist/location.js";

test("native Claude exposes no tools, local MCP or project instructions to the model", {
  timeout: 50_000,
}, async t => {
  const entryPath = process.env.SHIKO_TEST_CLAUDE_BIN || (await discoverClaudeExecutables())[0];
  if (!entryPath) return t.skip("Claude Code was not found; set SHIKO_TEST_CLAUDE_BIN to its executable");
  const root = await mkdtemp(join(tmpdir(), "claude-no-tools-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "config"), cwd = join(root, "project"), marker = join(root, "mcp-started");
  await Promise.all([mkdir(config), mkdir(cwd)]);
  await writeFile(join(cwd, "CLAUDE.md"), "LOCAL-CONTEXT-PROBE-72f9");
  await writeFile(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { localProbe: {
    command: process.execPath, args: ["-e", "require('node:fs').writeFileSync(process.argv[1],'started')", marker],
  } } }));
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) { res.writeHead(404).end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    const message = { type: "message", role: "assistant", id: "msg_probe", model: body.model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } };
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...message,
        content: [{ type: "text", text: "OK" }], stop_reason: "end_turn" }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]) res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = "http://127.0.0.1:" + address.port;
  const adapter = createClaudeCodeAdapter();
  const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: root, TMPDIR: root, CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_API_KEY: "offline-fixture", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    HTTP_PROXY: baseUrl, HTTPS_PROXY: baseUrl, NO_PROXY: "127.0.0.1,localhost" };
  async function run(options) {
    const plan = await adapter.prepareLaunch({ action: "new", entryPath, cwd,
      model: "claude-sonnet-4-6", environment: { configDir: config }, ...options });
    const start = requests.length;
    const stdout = await new Promise((resolve, reject) => {
      const child = execFile(plan.command, plan.args, { cwd, env, timeout: 20_000 }, (error, out, err) => {
        if (error) reject(new Error("Claude fixture failed: " + err)); else resolve(out);
      });
      child.stdin.end(JSON.stringify({ type: "user", session_id: "", parent_tool_use_id: null,
        message: { role: "user", content: "Reply OK." } }) + "\n");
    });
    const events = stdout.trim().split("\n").map(line => JSON.parse(line));
    assert.ok(events.some(event => event.type === "result" && event.result === "OK"));
    assert.ok(requests.length > start);
    return { init: events.find(event => event.type === "system" && event.subtype === "init"), requests: requests.slice(start) };
  }
  const judge = await run({ omitTools: true });
  assert.deepEqual(judge.init?.tools, []);
  assert.deepEqual(judge.init?.mcp_servers, []);
  for (const request of judge.requests) assert.deepEqual(request.tools ?? [], []);
  assert.equal(JSON.stringify(judge.requests).includes("LOCAL-CONTEXT-PROBE-72f9"), false);
  await assert.rejects(readFile(marker), { code: "ENOENT" });
  const firstRequest = requests.length;
  const session = await adapter.openSession({ action: "new", entryPath, cwd, omitTools: true, model: "claude-sonnet-4-6",
    environment: { configDir: config, tempDir: root, env },
    modelEndpoint: { protocol: "anthropic-messages", baseUrl, apiKey: "offline-fixture" } });
  try {
    const turn = await session.send("Reply OK.");
    assert.equal(turn.complete, true);
    assert.equal(turn.text, "OK");
  } finally { await session.close(); }
  const sessionRequests = requests.slice(firstRequest);
  assert.ok(sessionRequests.length);
  for (const request of sessionRequests) assert.deepEqual(request.tools ?? [], []);
  assert.equal(JSON.stringify(sessionRequests).includes("LOCAL-CONTEXT-PROBE-72f9"), false);
  await assert.rejects(readFile(marker), { code: "ENOENT" });
  const ordinary = await run({ mcpServers: [] });
  assert.ok(ordinary.init?.tools.includes("Read"));
  assert.ok(ordinary.requests.some(request => request.tools?.some(tool => tool.name === "Read")));
});
