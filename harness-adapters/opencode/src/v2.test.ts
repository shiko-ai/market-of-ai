import * as assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { OpenCodeAdapter } from "./index.js";
import { exportOpenCodeV2Turn } from "./v2/history.js";
import { readOpenCodeTurnEvidence } from "./v2/turn-evidence.js";

async function temporaryRoot(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "opencode-compat-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("OpenCode routes the previous v1 and supported v2 installations to their native drivers", async (t) => {
  const root = await temporaryRoot(t);
  await mkdir(join(root, "data"));
  const adapter = new OpenCodeAdapter();
  for (const [version, available, command] of [["1.19.5", true, "serve"], ["2.2.6", false, null], ["2.3.1", false, null],
    ["2.3.2-beta.1", false, null], ["2.3.2", true, "acp"], ["2.4.2", true, "acp"], ["3.0.0", false, null]] as const) {
    const entryPath = join(root, version);
    await writeFile(entryPath, `#!/bin/sh\nprintf 'opencode v%s\\n' '${version}'\n`, { mode: 0o755 });
    const installation = await adapter.probe(entryPath);
    assert.equal(installation.available, available);
    const prepare = () => adapter.prepareLaunch({ entryPath, cwd: root, action: "new" });
    if (command) assert.equal((await prepare()).args[0], command);
    else await assert.rejects(prepare, { code: "NOT_SUPPORTED" });
    if (command === "acp") {
      const auth = await adapter.authStart({ installation: { ...installation, version: null }, environment: { dataDir: join(root, "data") } });
      assert.deepEqual(auth.terminalArgs, ["auth", "login", "--standalone"]);
    }
  }
});

function assistant(id: string, tokens: object, content: unknown[] = []) {
  return { id, type: "assistant", model: { id: "test-model" }, time: { completed: 1 }, tokens, content };
}

const input = { id: "new-request", type: "user", text: "same prompt" };
const read = { type: "tool", id: "native-call", name: "read",
  state: { status: "completed", input: { path: "materials.json" }, content: [{ type: "text", text: "read back" }] } };

test("OpenCode uses only the completed assistant steps for the same request, keeps native zero and omits any unreported total", () => {
  const previous = [{ ...input, id: "old-request" }, assistant("old-reply", { input: 888 }, [read])];
  const readStep = assistant("reply-1", { input: 12, output: 2, reasoning: 0, cache: { read: 0, write: 0 }, total: 14 }, [read]);
  const finalStep = assistant("reply-2", { input: 0, output: 4, reasoning: 0, cache: { read: 9, write: 0 } });
  assert.deepEqual(readOpenCodeTurnEvidence(previous, [...previous, input, readStep, finalStep], input.text), {
    nativeTurnId: input.id, observedModel: "test-model", toolObservable: true,
    toolCalls: [{ callId: "native-call", name: "read", status: "completed" }],
    turnUsage: { source: "opencode_native_completed_assistant_messages", inputTokens: 12, outputTokens: 6,
      cachedInputTokens: 9, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 },
  });
  assert.equal(readOpenCodeTurnEvidence(previous, [input, readStep], input.text), undefined);
  assert.equal(readOpenCodeTurnEvidence(previous, [...previous, input, readStep, { ...input, id: "other" }], input.text), undefined);
});

test("OpenCode distinguishes a recorded zero from missing usage or an unpaired tool", () => {
  const zero = readOpenCodeTurnEvidence([], [input, assistant("zero", { input: 0, total: 0 })], input.text);
  assert.equal(zero?.turnUsage?.totalTokens, 0);
  assert.deepEqual(zero?.toolCalls, []);
  assert.equal(zero?.toolObservable, true);
  const incomplete = assistant("partial", { input: -1 }, [{ ...read, state: { status: "running", input: {} } }]);
  const missing = readOpenCodeTurnEvidence([], [input, incomplete], input.text);
  assert.equal(missing?.turnUsage, undefined);
  assert.equal(missing?.toolObservable, undefined);
  assert.equal(missing?.toolCalls, undefined);
  assert.equal(readOpenCodeTurnEvidence([], [input, { ...incomplete, time: {} }], input.text), undefined);
  const errored = assistant("error-tool", { input: 1 }, [{ ...read, state: { status: "error", input: {}, error: { type: "tool" } } }]);
  assert.equal(readOpenCodeTurnEvidence([], [input, errored], input.text)?.toolCalls?.[0].status, "error");
});

test("OpenCode reports only the new turn's complete native USD estimate, including an observed zero", () => {
  const prior = [{...input, id: "prior"}, {...assistant("old-answer", {}), cost: 95}];
  const first = {...assistant("step-a", {}), cost: 0.01};
  const last = {...assistant("step-b", {}), cost: 0.02};
  const estimate = (messages: unknown[]) =>
    readOpenCodeTurnEvidence(prior, [...prior, input, ...messages], input.text)?.turnUsage?.estimatedCost;
  assert.deepEqual(estimate([first, last, {id:"end",type:"idle"}]), {
    amount: 0.03, currency: "USD", source: "opencode_assistant_message_cost", responseIds: ["step-a", "step-b"],
  });
  assert.equal(estimate([{...first, cost: 0}])?.amount, 0);
  for (const cost of [undefined, null, -1, NaN, Infinity, "0.03"]) {
    assert.equal(estimate([first, {...last, cost}]), undefined);
  }
  assert.equal(estimate([first, first]), undefined);
  assert.equal(estimate([first, {id:"compact", type:"compaction"}, last]), undefined);
});

test("OpenCode v2 accepts its exported message envelope only for the requested native session", async (t) => {
  const root = await temporaryRoot(t);
  const entryPath = join(root, "opencode");
  await writeFile(entryPath, `#!/bin/sh\nprintf '%s\\n' '{"info":{"id":"ses_expected"},"messages":[]}'\n`, { mode: 0o755 });
  const options = { entryPath, cwd: root, nativeSessionId: "ses_expected" };
  assert.deepEqual(await exportOpenCodeV2Turn(options), []);
  assert.equal(await exportOpenCodeV2Turn({ ...options, nativeSessionId: "ses_other" }), undefined);
});

const legacyCli = process.env.SHIKO_TEST_OPENCODE_V1, acpCli = process.env.SHIKO_TEST_OPENCODE_V2;

async function profile(root: string) {
  const dirs = { homeDir: join(root, "home"), configDir: join(root, "config"), dataDir: join(root, "data"),
    stateDir: join(root, "state"), cacheDir: join(root, "cache"), tempDir: join(root, "tmp") };
  await Promise.all(Object.values(dirs).map(dir => mkdir(dir, { recursive: true })));
  const models = join(root, "models.json");
  await writeFile(models, "{}");
  return { ...dirs, env: { OPENCODE_MODELS_PATH: models, OPENCODE_DISABLE_AUTOUPDATE: "1" } };
}

test("real OpenCode v2 reads and resumes the conversation created by v1", { skip: !legacyCli || !acpCli, timeout: 70_000 }, async t => {
  const cwd = await temporaryRoot(t), environment = await profile(join(cwd, "profile"));
  const server = createServer((request, response) => {
    request.resume();
    const chunk = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({ id: "test", object: "chat.completion.chunk",
      created: 1, model: "trial", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(chunk({ role: "assistant", content: "migration reply" }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const adapter = new OpenCodeAdapter(), options = { cwd, environment, modelEndpoint: { providerId: "trial", protocol: "openai-chat" as const,
    defaultModelId: "trial", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "local-test" } };
  const first = await adapter.openSession({ ...options, entryPath: legacyCli!, action: "new" });
  const nativeSessionId = first.nativeSessionId;
  try { assert.equal((await first.send("v1 migration test")).text, "migration reply"); } finally { await first.close(); }
  assert.ok(nativeSessionId);
  const history = await adapter.readHistory({ cwd, environment, entryPath: acpCli!, nativeSessionId });
  assert.ok(history.messages.some(message => message.parts.some(part => part.type === "text" && part.text === "v1 migration test")));
  const resumed = await adapter.openSession({ ...options, entryPath: acpCli!, action: "resume", nativeSessionId });
  try { assert.equal(resumed.nativeSessionId, nativeSessionId); } finally { await resumed.close(); }
});

test("real OpenCode v2 shares an identity and logs out the selected member with an unversioned installation", { skip: !acpCli, timeout: 40_000 }, async t => {
  const root = await temporaryRoot(t), identity = join(root, "identity"), member = join(root, "member");
  const source = await profile(identity), target = await profile(member), data = join(source.dataDir, "opencode");
  await mkdir(data);
  await writeFile(join(data, "auth.json"), JSON.stringify({ openai: { type: "api", key: "local-test" } }), { mode: 0o600 });
  const adapter = new OpenCodeAdapter(), installation = { ...await adapter.probe(acpCli!), version: null };
  await adapter.shareLogin({ installation, identityProfileDir: identity, harnessDir: member, nativeDir: join(root, "native", "opencode") });
  assert.equal((await adapter.loginStatus({ installation, environment: target })).state, "logged-in");
  await assert.rejects(access(join(target.dataDir, "opencode", "auth.json")), { code: "ENOENT" });
  assert.equal((await adapter.authLogout({ installation, environment: target })).loggedOut, true);
  assert.equal((await adapter.loginStatus({ installation, environment: target })).state, "logged-out");
  const alias = await profile(join(root, "alias"));
  await symlink(data, join(alias.dataDir, "opencode"), "dir");
  await assert.rejects(adapter.authLogout({ installation, environment: alias }), { code: "FAILED_PRECONDITION" });
  assert.equal((await adapter.loginStatus({ installation, environment: source })).state, "logged-in");
});
