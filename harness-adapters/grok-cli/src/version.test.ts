import * as assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createGrokAdapter, isSupportedGrokVersion, parseGrokVersion } from "./index.js";

test("Grok reads the native model roster with scoped CLI credentials", async t => {
  const homeDir = await mkdtemp(join(tmpdir(), "grok-models-")), entryPath = join(homeDir, "grok");
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const stdout = "You are using XAI_API_KEY.\n\nDefault model: default-fixture\n\nAvailable models:\n  * default-fixture (default)\n  - alternate-fixture\n";
  await writeFile(entryPath, [
    "#!" + process.execPath,
    'if (process.argv[2] !== "models" || process.env.XAI_API_KEY !== "scoped-fixture-key") process.exit(3)',
    "console.log(" + JSON.stringify(stdout) + ")",
  ].join("\n"), { mode: 0o755 });
  assert.deepEqual(await createGrokAdapter().listModels({
    entryPath, environment: { homeDir, env: { XAI_API_KEY: "scoped-fixture-key" } },
  }), { source: "cli", models: [{ id: "default-fixture" }, { id: "alternate-fixture" }] });
});

test("Grok ignores the uncredentialed placeholder without hiding configured models", async t => {
  const homeDir = await mkdtemp(join(tmpdir(), "grok-placeholder-")), entryPath = join(homeDir, "grok");
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const output = "You are not authenticated.\n\nAvailable models:\n  * default (default)\n  - custom\n";
  await writeFile(entryPath, "#!" + process.execPath + "\nconsole.log(" + JSON.stringify(output) + ")\n", { mode: 0o755 });
  assert.deepEqual(await createGrokAdapter().listModels({ entryPath, environment: { homeDir } }),
    { source: "cli", models: [{ id: "custom" }] });
});

test("Grok gateway puts its Messages route in a separate home without saving its key", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "grok-gateway-")), adapter = createGrokAdapter();
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entryPath = process.execPath, baseUrl = "http://127.0.0.1:18321/g/fixture", apiKey = "scoped-grok-fixture";
  const plan = await adapter.prepareLaunch({ cwd, entryPath, action: "new", environment: { homeDir: cwd },
    modelEndpoint: { protocol: "anthropic-messages", baseUrl, defaultModelId: "provider/fixture", apiKey } });
  const config = await readFile(join(plan.env.GROK_HOME, "config.toml"), "utf8");
  assert.ok(config.includes(JSON.stringify(baseUrl + "/v1")));
  assert.match(config, /api_backend = "messages"/);
  assert.equal(config.includes(apiKey), false);
  assert.deepEqual(plan.args, ["agent", "--model", "shiko_gateway", "stdio"]);
  assert.equal(Object.values(plan.env).includes(apiKey), true);
});

test("grok-cli parses its version and rejects another CLI", () => {
  assert.equal(parseGrokVersion("grok-cli 1.2.3\n"), "1.2.3");
  assert.equal(parseGrokVersion("opencode v2.3.2"), null);
  assert.equal(isSupportedGrokVersion("1.2.3"), true);
  assert.equal(isSupportedGrokVersion("0.0.1"), false);
});

test("grok-cli reads login credentials only from its launch environment", async (t) => {
  const name = "XAI_API_KEY";
  const previous = process.env[name];
  process.env[name] = "parent-only";
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
  const adapter = createGrokAdapter();
  assert.deepEqual(await adapter.loginStatus({}), { state: "unknown" });
  assert.deepEqual(await adapter.loginStatus({ environment: { env: { [name]: "profile-key" } } }), { state: "logged-in" });
});

test("Grok uses the child authentication method and approves only configured MCP tools", async (t) => {
  const parentKey = process.env.XAI_API_KEY;
  process.env.XAI_API_KEY = "parent-only";
  t.after(() => {
    if (parentKey === undefined) delete process.env.XAI_API_KEY;
    else process.env.XAI_API_KEY = parentKey;
  });
  const cwd = await mkdtemp(join(tmpdir(), "grok-permissions-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entryPath = join(cwd, "grok.mjs");
  await writeFile(entryPath, `#!${process.execPath}
import { JsonRpcPeer, LineTransport } from ${JSON.stringify(import.meta.resolve("@vortex-of-ai/ai-tide-core"))};
const peer = new JsonRpcPeer(new LineTransport({ input: process.stdin, output: process.stdout }));
const sessionId = "fixture-grok";
peer.onRequest("initialize", () => ({ protocolVersion: 1, agentCapabilities: {},
  authMethods: [{ id: "xai.api_key" }, { id: "cached_token" }],
}));
peer.onRequest("authenticate", ({ methodId }) => {
  const supportedMethod = process.env.XAI_API_KEY ? "xai.api_key" : "cached_token";
  if (methodId !== supportedMethod) throw new Error("Selected credential is absent from the child process.");
  return {};
});
peer.onRequest("session/new", () => ({ sessionId }));
peer.onRequest("session/prompt", async () => {
  const outcomes = [];
  for (const name of ["mcp__team__echo", "mcp__other__echo", "shell"]) {
    const choices = ["allow_once", "reject_once"].map(kind => ({ kind, optionId: kind }));
    const outcome = process.argv.includes("--always-approve")
      ? { outcome: { outcome: "selected", optionId: "allow_once" } }
      : await peer.call("session/request_permission", {
        sessionId, toolCall: { toolCallId: name, name }, options: choices,
      });
    outcomes.push(outcome.outcome.optionId);
  }
  peer.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: JSON.stringify(outcomes) } } });
  return { stopReason: "end_turn" };
});
`, { mode: 0o700 });
  const session = await createGrokAdapter().openSession({ entryPath, cwd, action: "new",
    mcpServers: [{ name: "team", transport: "stdio", command: process.execPath }] });
  t.after(() => session.close());
  const result = await session.send("Check permissions");
  assert.equal(result.complete, true);
  assert.deepEqual(JSON.parse(result.text ?? ""), ["allow_once", "reject_once", "reject_once"]);
});
