import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Children, isValidElement } from "react";

const bundle = await build({
  entryPoints: [fileURLToPath(new URL("../src/components/MarketPackageFields.tsx", import.meta.url))],
  bundle: true, platform: "browser", format: "esm", jsx: "automatic", write: false,
  define: { "process.env.NODE_ENV": '"production"' },
});
const { MarketPackageFields } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

function controls(element, byLabel = new Map()) {
  if (!isValidElement(element)) return byLabel;
  if (element.props.label) byLabel.set(element.props.label, Children.only(element.props.children).props);
  Children.forEach(element.props.children, child => controls(child, byLabel));
  return byLabel;
}

test("reopening a provider displays its effective choices and keeps credentials in the current form", () => {
  const id = "provider-presets/example";
  const pkg = { id, type: "provider_preset", targets: [], provider: {
    supportedProtocols: ["openai-chat", "anthropic-messages"], defaultProtocol: "openai-chat",
    defaultAuthMode: "none", authModes: ["none", "api-key"], subscriptionTargets: [],
  } };
  const effectiveOptions = { providers: { [id]: {
    protocol: "anthropic-messages", upstreamUrl: "https://example.invalid/v1", authMode: "api-key", defaultModel: "saved-model",
  } } };
  let edited;
  const show = options => controls(MarketPackageFields({ pkg, gateways: [], options, effectiveOptions, onChange: next => { edited = next; } }));
  const fields = show({});
  assert.equal(fields.get("接入协议").value, "anthropic-messages");
  assert.equal(fields.get("接口地址").value, "https://example.invalid/v1");
  assert.equal(fields.get("认证方式").value, "api-key");
  assert.equal(fields.get("API Key").value, "");
  assert.equal(fields.get("默认模型").value, "saved-model");
  fields.get("API Key").onChange({ target: { value: "form-only-fixture" } });
  assert.deepEqual(edited.providers[id], { apiKey: "form-only-fixture" });
  assert.equal(show(edited).get("API Key").value, "form-only-fixture");
});

test("editing one tier preserves saved routes, other packages and the optional local ID prefix", () => {
  const id = "provider-presets/model-tiers";
  const pkg = { id, type: "provider_preset", targets: [], tiers: [
    { id: "fast", name: "快速", protocol: "openai-chat", routes: [{ provider: "one", model: "fast-model" }] },
    { id: "deep", name: "深度", protocol: "openai-chat", routes: [{ provider: "two", model: "deep-model" }] },
  ] };
  const effectiveOptions = { routes: { [id]: { fast: { one: "saved-a", fallback: "saved-b" }, deep: { two: "saved-c" } } } };
  let options = { routes: { another: { tier: { provider: "other" } } }, localIds: { another: "other-name" } };
  const show = () => controls(MarketPackageFields({ pkg, options, effectiveOptions, gateways: [], onChange: next => { options = next; } }));
  const route = show().get("快速 · one · fast-model");
  assert.equal(route.value, "saved-a");
  route.onChange("replacement");
  assert.deepEqual(options.routes[id], { fast: { one: "replacement", fallback: "saved-b" }, deep: { two: "saved-c" } });
  assert.deepEqual(options.routes.another, { tier: { provider: "other" } });
  const prefix = "档位本地 ID 前缀（可选）";
  assert.equal(show().get(prefix).value, "");
  show().get(prefix).onChange({ target: { value: "studio" } });
  assert.equal(show().get(prefix).value, "studio");
  show().get(prefix).onChange({ target: { value: "" } });
  assert.deepEqual(options.localIds, { another: "other-name" });
});
