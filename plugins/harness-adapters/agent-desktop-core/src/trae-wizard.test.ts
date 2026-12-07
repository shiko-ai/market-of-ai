import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { runTraeWizard, selectDesktopWizardWindow, type TraeWizardDriver, type TraeWizardWindow } from "./trae-wizard.js";
import { configureTraeGateway } from "./trae-gateway.js";

test("native desktop driver probes over loopback and uses the verified permit to submit and read back", { skip: process.platform !== "darwin" }, async t => {
  const root = await mkdtemp(join(process.cwd(), ".trae-gateway-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await access(fileURLToPath(new URL("./shiko-ax-helper", import.meta.url)), constants.X_OK);
  const requests: Array<{ authorization?: string; model: string }> = [];
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    requests.push({ authorization: req.headers.authorization, model: JSON.parse(data).model });
    res.writeHead(401).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const helper = join(root, "helper-fixture.mjs"), store = join(root, "state.json");
  const fixture = [
    "#!" + process.execPath,
    'import { readFileSync, writeFileSync } from "node:fs";',
    "const store = " + JSON.stringify(store) + ";",
    String.raw`
const [method] = process.argv.slice(2);
const input = readFileSync(0, "utf8");
let state;
try { state = JSON.parse(readFileSync(store, "utf8")); } catch { state = {}; }
function save() { writeFileSync(store, JSON.stringify(state)); }
switch (method) {
  case "enable": case "login": console.log("ready"); break;
  case "focus":
    if (JSON.parse(input).title !== "Agent") process.exit(2);
    state.focused = true; save(); console.log("ready"); break;
  case "select-models": if (!state.focused) process.exit(2); console.log("ready"); break;
  case "snapshot":
    console.log(JSON.stringify([{ id: "42", title: "Agent", subrole: "AXStandardWindow", hasSheet: false, focused: state.focused === true }]));
    break;
  case "inspect": {
    const { baseUrl, model, probeToken } = JSON.parse(input);
    if (model === "unsafe") { console.log("rejected"); break; }
    if (probeToken) {
      const response = await fetch(baseUrl + "/chat/completions", { method: "POST",
        headers: { authorization: "Bearer " + probeToken, "content-type": "application/json" }, body: JSON.stringify({ model }) });
      console.log(response.status === 401 ? "direct" : "unknown");
    } else console.log("direct");
    break;
  }
  case "set": {
    const { baseUrl, model, key } = JSON.parse(input);
    if (!state.focused || !baseUrl?.startsWith("http://127.0.0.1:") || key !== "fixture-live-secret" || model !== "fixture")
      process.exit(2);
    state.model = model;
    state.credentialSet = true; save(); console.log("ready"); break;
  }
  case "submit":
    if (!state.credentialSet || state.model !== JSON.parse(input).model) process.exit(2);
    state.saved = true; save(); console.log("ready"); break;
  case "readback": console.log(state.saved && state.model === JSON.parse(input).model ? "saved" : "absent"); break;
  default: process.exit(2);
}
`,
  ].join("\n");
  await writeFile(helper, fixture, { mode: 0o700 });
  const base = { modelId: "fixture", baseUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1", timeoutMs: 25_000 };
  const runner = join(root, "run.mjs");
  const token = "shiko-loopback-probe-" + "a".repeat(24);
  await writeFile(runner, [
    'import { configureTraeGateway } from ' + JSON.stringify(new URL("./trae-gateway.js", import.meta.url).href) + ';',
    'const input = ' + JSON.stringify({ ...base, probeToken: token }) + ';',
    'const runtime = { helper: ' + JSON.stringify(helper) + ', findProcess: async () => 42 };',
    'const run = opts => configureTraeGateway(["cn.trae.app"], { ...input, ...opts }, undefined, runtime);',
    'const refused = await run({ modelId: "unsafe", phase: "probe" });',
    'const probe = await run({ phase: "probe" });',
    'const mismatch = await run({ modelId: "different", phase: "commit", apiKey: "fixture-live-secret" });',
    'const commit = await run({ phase: "commit", apiKey: "fixture-live-secret" });',
    'console.log(JSON.stringify({ refused, probe, mismatch, commit }));',
  ].join("\n"));
  const output = await promisify(execFile)(process.execPath, [runner], { env: { ...process.env, HOME: root }, timeout: 40_000 });
  const result = JSON.parse(output.stdout);
  assert.equal(result.refused.errorCode, "LOOPBACK_ABORT");
  assert.deepEqual([result.probe.ok, result.probe.saved, result.probe.stage], [true, false, "destination"]);
  assert.equal(result.mismatch.errorCode, "LOOPBACK_ABORT");
  assert.deepEqual([result.commit.ok, result.commit.saved, result.commit.stage], [true, true, "readback"]);
  assert.deepEqual(requests, [{ authorization: "Bearer " + token, model: "fixture" }]);
  assert.ok(!output.stdout.includes("fixture-live-secret"));
  assert.deepEqual(JSON.parse(await readFile(store, "utf8")), { focused: true, credentialSet: true, saved: true, model: "fixture" });
});

const agent: TraeWizardWindow = { id: "1", title: "Agent", subrole: "AXStandardWindow", hasSheet: false, focused: false };
const editor = { ...agent, id: "2", title: "Project", focused: true };

test("desktop wizard selects the unique Agent window and rejects ambiguous choices", () => {
  assert.equal(selectDesktopWizardWindow([editor, agent]), agent);
  assert.equal(selectDesktopWizardWindow([agent, { ...agent, id: "3" }]), undefined);
  assert.equal(selectDesktopWizardWindow([editor, { ...agent, hasSheet: true }]), editor);
});

test("desktop wizard reads credentials only after confirmed local connection and clears temporary key", async () => {
  const actions: string[] = [];
  const key = Buffer.from("fixture");
  const driver: TraeWizardDriver = {
    async preflight() { return async () => { actions.push("release"); }; },
    async enable() { return true; },
    async windows() { return [agent, editor]; },
    async focus(window) { assert.equal(window.id, agent.id); return true; },
    async focused(window) { return window.id === agent.id; },
    async signedIn() { return true; },
    async openModels(_window, options) { assert.equal(options.shortcut, "Cmd+,"); return true; },
    async inspect() { return "unknown"; },
    async getKey() { actions.push("key"); return key; },
    async fill() { actions.push("fill"); return true; },
    async submitOnce() { actions.push("submit"); },
    async readback() { actions.push("read"); return "saved"; },
    async probe() { actions.push("probe"); return true; },
    async clearDraft() { actions.push("clear"); },
  };
  const input = { model: "fixtures", baseUrl: "http://127.0.0.1:18321/v1", keyId: "fixture" };
  const blocked = await runTraeWizard(["com.trae.app"], input, driver);
  assert.equal(blocked.state, "manual");
  assert.ok("copyFallback" in blocked && blocked.copyFallback);
  assert.deepEqual(actions, ["release"]);
  driver.inspect = async () => "direct";
  const saved = await runTraeWizard(["cn.trae.app"], input, driver);
  assert.equal(saved.state, "saved");
  assert.deepEqual(actions, ["release", "key", "fill", "submit", "read", "release"]);
  assert.ok(key.every(byte => byte === 0));
  const options = { modelId: input.model, baseUrl: input.baseUrl, apiKey: "rpc-fixture" };
  driver.signedIn = async () => false;
  assert.equal((await configureTraeGateway(["com.trae.app"], options, driver)).errorCode, "LOGIN_REQUIRED");
  driver.signedIn = async () => true;
  driver.inspect = async () => "rejected";
  assert.equal((await configureTraeGateway(["com.trae.app"], options, driver)).errorCode, "LOOPBACK_ABORT");
  driver.inspect = async () => "direct";
  driver.fill = async (_window, _input, buffer) => {
    assert.equal(buffer.toString(), options.apiKey);
    return true;
  };
  const rpc = await configureTraeGateway(["cn.trae.app"], options, driver);
  assert.equal(rpc.saved, true);
  assert.ok(!JSON.stringify(rpc).includes(options.apiKey));
});
