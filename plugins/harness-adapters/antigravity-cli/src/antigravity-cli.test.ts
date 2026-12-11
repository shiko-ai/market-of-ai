import * as assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createAntigravityCliAdapter, isSupportedAntigravityCliVersion, parseAntigravityCliVersion,
  parseAntigravityModels, splitAntigravityModelEffort,
} from "./index.js";

const MODELS_JSON = JSON.stringify({
  status: "SUCCESS",
  num_turns: 0,
  command: { name: "models", data: { models: [
    { id: "gemini-3-pro", label: "Gemini 3 Pro" },
    { id: "gemini-3-flash", label: "Gemini 3 Flash" },
    { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
    { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (xhigh)" },
  ] } },
});

test("agy usage refresh runs only on explicit request and projects independent supported buckets", async t => {
  const root = await mkdtemp(join(process.cwd(), ".agy-quota-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "agy-fixture.mjs");
  const stamp = join(root, "args.json");
  const groups = [{ buckets: [{ id: "gemini-5h", remaining_fraction: 0.75 }, { id: "3p-weekly", remaining_fraction: 0.125 },
    { id: "unknown", remaining_fraction: 0.1 }] }];
  await writeFile(executable, [
    "#!" + process.execPath,
    'import * as fs from "node:fs";',
    'fs.writeFileSync(' + JSON.stringify(stamp) + ', JSON.stringify({ args: process.argv.slice(2), home: process.env.HOME }));',
    'console.log(' + JSON.stringify(JSON.stringify({ groups })) + ');',
  ].join("\n"), { mode: 0o700 });
  const adapter = createAntigravityCliAdapter();
  const passive = { environment: { configDir: root }, entryPath: executable, manual: false };
  assert.equal(await adapter.readQuotaOffline(passive), null);
  await assert.rejects(readFile(stamp), { code: "ENOENT" });
  const active = { ...passive, manual: true };
  const quota = await adapter.readQuotaOffline(active);
  assert.deepEqual(quota?.windows?.map(window => [window.key, window.usedPercent]), [["gemini-5h", 25], ["3p-weekly", 87.5]]);
  assert.deepEqual(JSON.parse(await readFile(stamp, "utf8")), { args: ["usage", "--json"], home: root });
});

function fakeScript(argvFile: string, stateFile: string,
  options: { acpHelp?: boolean; modelsOutput?: string; modelsExit?: number } = {}) {
  const acpHelp = options.acpHelp !== false;
  return `#!${process.execPath}
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(argvFile)}, args.join(" "));
if (args.includes("--version")) { process.stdout.write("agy 1.5.0\\n", () => process.exit(0)); }
else if (args[0] === "acp" && args[1] === "--help") {
  process.stdout.write(${JSON.stringify(acpHelp ? "Usage: agy acp\n" : "unknown command\n")}, () => process.exit(${acpHelp ? 0 : 1}));
}
else if (args.includes("models")) {
  process.stdout.write(${JSON.stringify(options.modelsOutput ?? MODELS_JSON)}, () => process.exit(${options.modelsExit ?? 0}));
}
else {
const { JsonRpcPeer, LineTransport } = await import(${JSON.stringify(import.meta.resolve("@vortex-of-ai/ai-tide-core"))});
const peer = new JsonRpcPeer(new LineTransport({ input: process.stdin, output: process.stdout }));
const sessionId = "fixture-agy";
const state = { model: "gemini-3-flash", thoughtLevel: "low", calls: [], modelAttempts: [] };
const thoughtLevels = (model) => model === "gemini-3-flash"
  ? ["low", "medium"] : ["low", "medium", "high", "xhigh", "max"];
const configOptions = () => [
  { id: "model", currentValue: state.model, options: [
    { value: "gemini-3-flash", name: "Gemini 3 Flash" },
    { value: "gemini-3-pro", name: "Gemini 3 Pro" },
    { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
  ] },
  { id: "thought_level", currentValue: state.thoughtLevel,
    options: thoughtLevels(state.model).map(value => ({ value })) },
];
const save = () => writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
save();
peer.onRequest("initialize", () => ({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] }));
peer.onRequest("session/new", () => ({ sessionId, configOptions: configOptions() }));
peer.onRequest("session/set_config_option", ({ configId, value }) => {
  if (configId === "model") {
    state.modelAttempts.push(value);
    if (value !== "gemini-3-flash" && value !== "gemini-3-pro" && value !== "gemini-4-hydrogen") {
      save();
      throw new Error("unknown model " + value);
    }
    state.model = value;
    if (!thoughtLevels(value).includes(state.thoughtLevel)) state.thoughtLevel = "low";
  } else if (configId === "thought_level") {
    if (!thoughtLevels(state.model).includes(value)) {
      throw new Error("thought level " + value + " is not available for " + state.model);
    }
    state.thoughtLevel = value;
  } else {
    throw new Error("unknown config option " + configId);
  }
  state.calls.push(configId + "=" + value);
  save();
  return { configOptions: configOptions() };
});
peer.onRequest("session/prompt", async () => {
  const outcomes = [];
  for (const name of ["mcp__team__echo", "shell"]) {
    const options = ["allow_once", "reject_once"].map(kind => ({ kind, optionId: kind }));
    const outcome = await peer.call("session/request_permission", {
      sessionId, toolCall: { toolCallId: name, name }, options,
    });
    outcomes.push(outcome.outcome.optionId);
  }
  peer.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: JSON.stringify(outcomes) } } });
  return { stopReason: "end_turn" };
});
}
`;
}

async function fakeAgy(t: { after(callback: () => unknown): void },
  options: { acpHelp?: boolean; modelsOutput?: string; modelsExit?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), "shiko-agy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const argvFile = join(root, "argv.txt");
  const stateFile = join(root, "state.json");
  const script = join(root, "agy.mjs");
  await writeFile(script, fakeScript(argvFile, stateFile, options), { mode: 0o700 });
  await chmod(script, 0o700);
  return { root, script, argvFile, stateFile };
}

test("antigravity-cli parses versions and requires ACP-capable 1.5+", () => {
  assert.deepEqual(["agy 1.5.0\n", "v1.6.2", "agy 1.4.9"].map(parseAntigravityCliVersion),
    ["1.5.0", "1.6.2", "1.4.9"]);
  assert.equal(parseAntigravityCliVersion("opencode v2.3.2"), null);
  assert.deepEqual(["1.5.0", "1.4.9", "2.0.0"].map(isSupportedAntigravityCliVersion), [true, false, true]);
});

test("antigravity-cli probes agy --version and rejects builds without agy acp", async (t) => {
  const adapter = createAntigravityCliAdapter();
  const good = await fakeAgy(t);
  const info = await adapter.probe(good.script);
  assert.deepEqual([info.version, info.available], ["1.5.0", true]);
  const old = await fakeAgy(t, { acpHelp: false });
  const rejected = await adapter.probe(old.script);
  assert.deepEqual([rejected.version, rejected.available, rejected.reason], ["1.5.0", false, "ACP_UNSUPPORTED"]);
});

test("antigravity-cli reads command.data.models and degrades empty on CLI failure", async (t) => {
  const adapter = createAntigravityCliAdapter();
  const good = await fakeAgy(t);
  const listed = await adapter.listModels({ entryPath: good.script, environment: { env: {} }, timeoutMs: 3_000 });
  assert.equal(await readFile(good.argvFile, "utf8"), "--output-format json models");
  assert.deepEqual(listed.models.map((model) => [model.id, model.label]),
    [["gemini-3-pro", "Gemini 3 Pro"], ["gemini-3-flash", "Gemini 3 Flash"],
      ["gemini-4-hydrogen", "Gemini 4 Hydrogen"], ["gemini-4-hydrogen-xhigh", "Gemini 4 Hydrogen (xhigh)"]]);
  assert.equal(listed.source, "cli");
  assert.equal(listed.models.some((model) => "reasoningEfforts" in model), false);
  assert.deepEqual(parseAntigravityModels('{"models":[{"id":"root-shape"}]}'), []);

  const failing = await fakeAgy(t, { modelsExit: 1 });
  const empty = await adapter.listModels({ entryPath: failing.script, environment: { env: {} }, timeoutMs: 3_000 });
  assert.deepEqual(empty.models, []);
});

test("antigravity-cli applies thought_level after the model switch", async (t) => {
  const fixture = await fakeAgy(t);
  const adapter = createAntigravityCliAdapter();
  const session = await adapter.openSession({
    entryPath: fixture.script, cwd: fixture.root, action: "new",
    model: "gemini-3-pro", reasoningEffort: "high",
  });
  t.after(() => session.close());
  const state = JSON.parse(await readFile(fixture.stateFile, "utf8"));
  assert.deepEqual(state.calls, ["model=gemini-3-pro", "thought_level=high"]);
  assert.deepEqual([state.model, state.thoughtLevel], ["gemini-3-pro", "high"]);
});

test("antigravity-cli maps a combo model id to the ACP base model before the thought level", async (t) => {
  assert.deepEqual(splitAntigravityModelEffort("gemini-4-hydrogen-xhigh"),
    { model: "gemini-4-hydrogen", effort: "xhigh" });
  assert.deepEqual(splitAntigravityModelEffort("gemini-3-pro"), { model: "gemini-3-pro" });
  const adapter = createAntigravityCliAdapter();
  for (const [reasoningEffort, expected] of [[undefined, "xhigh"], ["high", "high"]] as const) {
    const fixture = await fakeAgy(t);
    const session = await adapter.openSession({
      entryPath: fixture.script, cwd: fixture.root, action: "new",
      model: "gemini-4-hydrogen-xhigh", reasoningEffort,
    });
    try {
      const state = JSON.parse(await readFile(fixture.stateFile, "utf8"));
      assert.deepEqual(state.modelAttempts, ["gemini-4-hydrogen"]);
      assert.deepEqual(state.calls, ["model=gemini-4-hydrogen", "thought_level=" + expected]);
      assert.deepEqual([state.model, state.thoughtLevel], ["gemini-4-hydrogen", expected]);
    } finally {
      await session.close();
    }
  }
});

test("antigravity-cli declines an effort excluded by the attached model", async t => {
  const { script: entryPath, root: cwd, stateFile } = await fakeAgy(t);
  await assert.rejects(createAntigravityCliAdapter().openSession({
    entryPath, cwd, action: "new", model: "gemini-3-flash", reasoningEffort: "max",
  }), /does not offer the requested reasoning effort/);
  assert.deepEqual(JSON.parse(await readFile(stateFile, "utf8")).calls, []);
});

test("antigravity-cli runs an ACP turn and only approves configured MCP", async (t) => {
  const fixture = await fakeAgy(t);
  const adapter = createAntigravityCliAdapter();
  const session = await adapter.openSession({
    entryPath: fixture.script, cwd: fixture.root, action: "new",
    mcpServers: [{ name: "team", transport: "stdio", command: process.execPath }],
  });
  t.after(() => session.close());
  assert.equal(await session.fileSize?.(), 0);
  const result = await session.send("Check permissions");
  assert.ok((await session.fileSize?.())! > 0);
  await session.close();
  assert.equal(await session.fileSize?.(), null);
  assert.equal(result.complete, true);
  assert.deepEqual(JSON.parse(result.text ?? ""), ["allow_once", "reject_once"]);
});
