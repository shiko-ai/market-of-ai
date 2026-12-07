import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeCodeAdapter } from "../../../vortex-of-ai/packages/ai-passage-adapters/claude-code/dist/index.js";
import { createCodexAdapter } from "../../../vortex-of-ai/packages/ai-passage-adapters/codex/dist/index.js";
import { ChaseRuntime, createChasePlugin } from "../../../vortex-of-ai/packages/ai-chase-runtime/dist/index.js";
import { MemberKeys } from "../../../vortex-of-ai/packages/ai-throne-runtime/dist/member-keys.js";
import { OpenResources } from "../../../vortex-of-ai/packages/ai-throne-runtime/dist/resources.js";
import { ThroneRuntime } from "../../../vortex-of-ai/packages/ai-throne-runtime/dist/runtime.js";
import { SecretVault } from "../../../vortex-of-ai/packages/ai-throne-runtime/dist/vault.js";
import { writeResource } from "../../../vortex-of-ai/packages/ai-scroll-spec/dist/index.js";
import gate from "../../../gate-of-ai/dist/index.js";
import hands from "../../../hand-of-ai/dist/index.js";
import identities from "../../../path-of-ai/dist/index.js";
import library from "../../../library-of-ai/dist/index.js";
import written from "../../../as-ai-has-written/dist/index.js";
import { createAdopter, plugins } from "./adopt.mjs";
import { memoryHttp, post } from "./http-fixture.mjs";

const host = { callerKind: "host", callerId: "host" };
const pluginCaller = callerId => ({ callerKind: "plugin", callerId });
const ui = callerId => ({ callerKind: "ui", callerId });
const logger = { debug() {}, info() {}, warn() {}, error() {} };

export async function sandbox(t) {
  const root = await mkdtemp(join(tmpdir(), "agora-m1-test-"));
  const home = join(root, "home");
  const previous = process.env.SHIKO_HOME;
  process.env.SHIKO_HOME = home;
  async function cleanup() {
    if (previous === undefined) delete process.env.SHIKO_HOME;
    else process.env.SHIKO_HOME = previous;
    await rm(root, { recursive: true, force: true });
  }
  t?.after(cleanup);
  return { root, home, cleanup };
}

export async function desktop(t) {
  const { root, home, cleanup } = await sandbox();
  const cleanupHttp = process.env.SHIKO_M1_HTTP === "loopback" ? undefined : memoryHttp(t);
  const privateHome = join(root, "private");
  await mkdir(privateHome, { mode: 0o700 });
  const vault = await SecretVault.open(privateHome);
  const keys = new MemberKeys(home, privateHome);
  const runtime = new ThroneRuntime({ rootDir: home, loggerFactory: () => logger });
  const chase = new ChaseRuntime({ dataDir: home, emitEvent: (topic, payload) => runtime.emitEvent(topic, payload) });
  const authorized = c => c.callerKind === "host" || (c.callerKind === "plugin" && c.callerId === plugins.groups);
  const resources = new OpenResources(home, vault, () => undefined, privateHome,
    c => c.callerId === plugins.tools, {
      chase, memberKeys: keys, adapterFor: target => chase.adapters.require(target),
      canOpenLocation: authorized, canOpenMember: authorized, memberOwner: () => plugins.groups,
      gatewayProvider: () => plugins.gateway, isOfficialGatewayPlugin: id => id === plugins.gateway,
      leasePlugin: id => runtime.lease(id),
    });
  for (const module of [resources.plugin(), createChasePlugin(chase, (p, c, mode) => resources.plan(p, c, mode),
    (p, c) => resources.activeInWorkspace(p, c), undefined, authorized), gate, hands, identities, library, written]) {
    runtime.registerModule(module);
  }
  t.after(async () => {
    try {
      await chase.shutdown();
      await runtime.stopAll();
      await resources.dispose();
      await keys.close();
    } finally {
      cleanupHttp?.();
      await cleanup();
    }
  });
  await runtime.init();

  const sent = [];
  const claude = createClaudeCodeAdapter();
  const codex = createCodexAdapter();
  for (const targetId of ["codex-cli", "antigravity-desktop", "claude-code-cli"]) {
    const installation = { targetId, displayName: targetId, kind: "cli", entryPath: process.execPath, version: "1.0.0", available: true };
    chase.adapters.register({
      targetId, kind: "cli", displayName: targetId, cliVersionRange: ">=1.0.0", loginSharing: "link",
      capabilities: targetId === "codex-cli" ? codex.capabilities : claude.capabilities,
      ...(targetId === "codex-cli" ? { subscriptionProfile: codex.subscriptionProfile } : {}),
      async probe() { return installation; },
      async discover() { return [installation]; },
      async resolveLocation({ harnessDir }) { return { nativeDir: harnessDir ?? privateHome }; },
      async shareLogin() {},
      async loginStatus() { return { state: "logged-in" }; },
      async openSession(options) {
        const nativeSessionId = "fixture-" + crypto.randomUUID();
        return {
          id: nativeSessionId, targetId, nativeSessionId,
          async status() { return { state: "idle", nativeSessionId }; },
          async close() {},
          onEvent() { return () => {}; },
          async send(text, { messageId }) {
            const { model, modelEndpoint } = options;
            let response = "fixture";
            if (targetId === "claude-code-cli") {
              const launch = await claude.prepareLaunch(options);
              assert.equal(launch.args[launch.args.indexOf("--model") + 1], "deepseek-v4.1-flash");
              assert.equal(modelEndpoint.protocol, "anthropic-messages");
              const reply = await post(modelEndpoint.baseUrl + "/v1/messages", { "x-api-key": modelEndpoint.apiKey },
                { model, messages: [{ role: "user", content: text }], max_tokens: 16 });
              assert.equal(reply.status, 200);
              response = reply.body.content[0].text;
            }
            const result = { nativeSessionId, messageId, text: response, accepted: true, complete: true };
            sent.push({ nativeSessionId, targetId, text, result });
            return result;
          },
        };
      },
    });
  }
  async function register(id, targetId, entryPath = process.execPath) {
    await writeResource(home, "harness", id, { id, targetId, entryPath });
    const { digest } = await runtime.call("vortex.core", "harness.preview", { harnessId: id }, host);
    await runtime.call("vortex.core", "harness.confirm", { harnessId: id, digest }, host);
  }
  for (const target of ["codex-cli", "antigravity-desktop", "claude-code-cli"]) await register("m1-" + target, target);
  const invoke = (plugin, method, params = {}) => runtime.call(plugin, method, params, ui(plugin));
  invoke.versionOf = id => runtime.getPluginManifest(id)?.version;
  const adopter = createAdopter(invoke);
  const group = (method, params) => invoke(plugins.groups, method, params);
  async function issue(gatewayId) {
    const { diskDigest } = await invoke(plugins.gateway, "gateways.get", { id: gatewayId });
    return runtime.call(plugins.gateway, "gateway.issueEndpoint", { gatewayId, expectedDigest: diskDigest, targetId: "codex-cli" },
      pluginCaller("vortex.core"));
  }
  async function mcp(recordId, method, params) {
    const name = "shiko-group-chat";
    const { token } = JSON.parse(await readFile(join(privateHome, "members", recordId + ".key"), "utf8"));
    const full = { name, ...params };
    const caller = await keys.authorize(recordId, token, "plugins.call", { id: plugins.groups, method, params: full });
    return runtime.call(plugins.groups, method, full, caller);
  }
  return { root, home, runtime, sent, adopter, invoke, group, issue, register, mcp };
}
