import { strict as assert } from "node:assert";
import { test } from "node:test";
import { runTraeWizard, selectDesktopWizardWindow, type TraeWizardDriver, type TraeWizardWindow } from "./trae-wizard.js";
import { configureTraeGateway } from "./trae-gateway.js";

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
