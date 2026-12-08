import assert from "node:assert/strict";
import { test } from "node:test";
import { createAdopter, plugins } from "./m1/adopt.mjs";

test("adopts a published preset with separate OpenAI and Anthropic paths under one key", async () => {
  const invoke = async (plugin, method, params) => {
    assert.equal(plugin, plugins.gateway);
    assert.equal(method, "gateways.save");
    assert.equal(params.apiKey, "fixture-key");
    return params.document;
  };
  const adopter = createAdopter(invoke);
  const { gateway } = await adopter.providerPreset("provider-presets/novita", { apiKey: "fixture-key" });
  assert.equal(gateway.adapter, "novita");
  assert.equal(gateway.upstreamUrl, "https://api.novita.ai/openai");
  assert.equal(gateway.endpoints["anthropic-messages"].upstreamUrl, "https://api.novita.ai/anthropic");
  assert.deepEqual([gateway.authHeader, gateway.authPrefix], ["Authorization", "Bearer "]);

  const explicit = await adopter.providerPreset("provider-presets/novita", {
    apiKey: "fixture-key", protocol: "anthropic-messages",
  });
  assert.equal(explicit.gateway.upstreamUrl, "https://api.novita.ai/anthropic");
  assert.equal(explicit.gateway.endpoints, undefined);
});
