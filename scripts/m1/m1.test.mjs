import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { readEvents, readResource, workspacePaths } from "../../../vortex-of-ai/packages/ai-scroll-spec/dist/index.js";
import { build } from "../../../gate-of-ai/node_modules/esbuild/lib/main.js";
import { agoraRoot, createAdopter, localId, marketId, packageAt, plugins } from "./adopt.mjs";
import { desktop } from "./desktop-fixture.mjs";
import { post } from "./http-fixture.mjs";

const model = "deepseek-v4.1-flash";
const official = JSON.parse(await readFile(join(agoraRoot, "manifest.json"), "utf8")).items
  .filter(item => item.upstream?.repo === "shiko-ai/market-of-ai");
const officialOf = type => official.filter(item => item.type === type);
const ui = (plugin, method, fixture) => input => fixture.invoke(plugin, method, input);
const patrol = { enabled: true, memberId: "flash", intervalMinutes: 2 };

async function upstream(t, respond) {
  const seen = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const data of request) chunks.push(data);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const path = request.url;
    const id = path.split("/")[1];
    const info = { id, path, body, headers: request.headers };
    seen.push(info);
    const { status = 200, data } = respond(info);
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise(done => { server.close(() => done()); server.closeAllConnections(); }));
  return { origin: "http://127.0.0.1:" + server.address().port, seen };
}

async function until(check) {
  const end = performance.now() + 3000;
  while (performance.now() < end) {
    if (await check()) return;
    await setImmediate();
  }
  assert.fail("Expected state did not arrive.");
}

const chatResponse = model => ({
  id: "fixture-completion", object: "chat.completion", model,
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "local response: " + model } }],
});

const provider = (upstreamUrl, fields) => ({ specVersion: "1", name: upstreamUrl,
  protocol: "openai-chat", authMode: "none", upstreamUrl, ...fields });

async function createGroup(f, id, group) {
  const rootPath = join(f.root, id);
  await mkdir(rootPath);
  return f.group("groups.create", { workspace: { id, name: group.name, rootPath }, group });
}

async function adoptColleagues(f) {
  const installed = new Map();
  for (const row of officialOf("identity_template")) {
    const slug = localId(row.id);
    const local = slug === "architect-lead" ? "my-local-architect" : slug;
    const identity = await f.adopter.identity(row.id, { local });
    assert.equal(identity.document.harness, "m1-" + row.compat.target_id);
    installed.set(row.id, local);
  }
  return installed;
}

test("desktop modules adopt ten identities, six project groups, four colleague secretaries and native tools", { timeout: 15_000 }, async t => {
  const f = await desktop(t);
  const origins = await upstream(t, ({ body }) => ({ data: {
    id: "fixture-message", type: "message", role: "assistant", model: body.model,
    content: [{ type: "text", text: "DeepSeek fixture response" }], stop_reason: "end_turn",
  } }));
  await f.invoke(plugins.gateway, "gateways.save", { id: "deepseek-messages", create: true,
    document: provider(origins.origin, { protocol: "anthropic-messages", defaultModel: model }) });

  const installed = await adoptColleagues(f);
  const catalogue = await f.invoke(plugins.identities, "identities.list");
  assert.deepEqual(catalogue.issues, []);
  assert.equal(catalogue.identities.filter(item => item.ref.identity).length, 10);
  assert.deepEqual(catalogue.identities.filter(row => row.ref.identity).flatMap(item => item.issues), []);
  const response = await f.runtime.call("vortex.chase", "sessions.open", { identity: "deepseek-flash", cwd: f.root },
    { callerKind: "host", callerId: "host" });
  const reply = await f.runtime.call("vortex.chase", "harness.send", {
    sessionId: response.id, text: "DeepSeek test round trip", messageId: "deepseek-fixture",
  }, { callerKind: "host", callerId: "host" });
  assert.equal(reply.accepted, true);
  assert.equal(reply.text, "DeepSeek fixture response");
  assert.deepEqual(origins.seen.map(row => [row.path, row.body.model]), [["/v1/messages", model]]);
  t.diagnostic("Claude Harness stub → /v1/messages → " + origins.seen[0].body.model + " → accepted reply");

  const workspace = join(f.root, "chosen-workspace");
  await mkdir(workspace);
  const resolvedWorkspace = await realpath(workspace);
  await assert.rejects(f.adopter.mcp("mcps/filesystem-readonly"), /Choose an absolute workspace path/);
  await f.adopter.mcp("mcps/filesystem-readonly", { workspace });
  await f.adopter.mcp("mcps/timezone-clock");
  for (const id of ["filesystem-readonly", "timezone-clock"]) {
    const { document } = await packageAt("mcps/" + id, "mcp");
    const saved = await readResource(f.home, "mcp", id);
    assert.equal(saved.description, document.description);
    assert.deepEqual(saved.config, { type: document.type, command: document.command,
      args: document.args.map(value => value.replaceAll("${WORKSPACE_DIR}", resolvedWorkspace)), env: document.env });
  }
  await f.adopter.skill("skills/xhs-copywriting-basics");
  const skill = await readResource(f.home, "skill", "xhs-copywriting-basics");
  assert.deepEqual(skill.warnings, []);
  for (const { id } of officialOf("group_template")) await f.adopter.group(id);
  for (const { id } of officialOf("secretary_template")) await f.adopter.secretary(id);
  await f.group("secretary.configure", { secretaryId: "executive-chief", memory: "现有用户记忆" });
  await assert.rejects(f.adopter.secretary("secretary-templates/executive-chief"), { code: "ALREADY_EXISTS" });

  await f.runtime.stop(plugins.groups);
  const { templates, issues } = await f.group("templates.list");
  assert.deepEqual(issues, []);
  assert.equal(templates.length, 6);
  for (const { id } of officialOf("group_template")) {
    const { document } = await packageAt(id, "group");
    const template = templates.find(row => row.id === localId(id));
    assert.deepEqual(template.patrol, document.patrol);
    assert.equal(template.leadMemberId, document.leadMemberId);
    const expected = document.members.map(({ id, identity }) => [id, installed.get(marketId("identity-templates", identity))]);
    assert.deepEqual(template.members.map(({ id, identity }) => [id, identity]), expected);
    const saved = await f.group("templates.save", { id: template.id, description: template.description, group: template });
    const created = await createGroup(f, saved.id, saved.template);
    const reopened = await f.group("groups.get", { workspaceId: created.workspaceId });
    assert.deepEqual(reopened.group.patrol, document.patrol);
    assert.equal(reopened.group.leadMemberId, document.leadMemberId);
    assert.equal(reopened.group.rules, document.rules);
    assert.deepEqual(reopened.group.members.map(({ id, identity }) => [id, identity]), expected);
    assert.deepEqual(reopened.group.sharedTools ?? [], document.sharedTools ?? []);
    t.diagnostic(`${saved.id}: ${reopened.group.members.length} seats, lead ${reopened.group.leadMemberId}`);
  }
  for (const { id } of officialOf("secretary_template")) {
    const { document } = await packageAt(id, "secretary");
    const reopened = await f.group("secretary.get", { secretaryId: localId(id) });
    assert.equal(reopened.config.identity, installed.get(marketId("identity-templates", document.identity)));
    assert.equal(reopened.config.bio, document.bio);
    assert.equal(reopened.soul.trim(), document.soul.trim());
    assert.equal(reopened.memory.trim(), localId(id) === "executive-chief" ? "现有用户记忆" : document.memory.trim());
  }
  const software = templates.find(row => row.id === "software-delivery-team");
  const selected = { ...software, sharedTools: [{ kind: "skill", id: skill.id }] };
  const edited = await f.group("templates.save", { id: software.id, group: selected });
  assert.deepEqual((await createGroup(f, "with-shared-tool", edited.template)).group.sharedTools, selected.sharedTools);
});

test("supplier assets populate the existing gateway creation form and save with a selected protocol", { timeout: 12_000 }, async t => {
  const f = await desktop(t);
  const built = await build({
    stdin: { contents: 'export { applyAdapterPresetToDraft, buildGatewayPayload, createDraftFromGateway } from "./ui/src/gateway-draft.ts";',
      resolveDir: new URL("../../../gate-of-ai/", import.meta.url).pathname },
    bundle: true, platform: "node", format: "esm", write: false,
  });
  const { applyAdapterPresetToDraft, buildGatewayPayload, createDraftFromGateway } = await import(
    "data:text/javascript;base64," + Buffer.from(built.outputFiles[0].contents).toString("base64")
  );
  const { adapters } = await f.invoke(plugins.gateway, "gateways.adapters");
  for (const { id } of officialOf("provider_preset")) {
    const { document } = await packageAt(id, "preset");
    const adapter = adapters.find(row => row.id === localId(id));
    assert.deepEqual(adapter.supportedProtocols, document.supportedProtocols);
    assert.deepEqual(adapter.capabilities, document.capabilities);
    const { draft } = applyAdapterPresetToDraft(createDraftFromGateway(undefined), document, {
      lastAutoPresetUrl: "", lastAutoPresetHeaders: "", authTouchedByUser: false,
    });
    assert.equal(draft.upstreamUrl, document.defaultUpstreamUrl ?? "");
    assert.equal(draft.authMode, document.defaultAuthMode);
    const payload = buildGatewayPayload({ ...draft, id: "supplier-" + adapter.id, name: document.name, adapter: adapter.id,
      protocol: document.supportedProtocols.at(-1), upstreamUrl: draft.upstreamUrl || "http://127.0.0.1:8000/v1",
    }, undefined, false);
    const saved = await f.invoke(plugins.gateway, "gateways.save", { ...payload, create: true });
    const native = await readResource(f.home, "gateway", payload.id);
    assert.equal(saved.protocol, document.supportedProtocols.at(-1));
    assert.equal(saved.protocol, native.protocol);
    assert.equal(native.adapter, adapter.id);
    assert.equal(native.authMode, document.defaultAuthMode);
    t.diagnostic(`${adapter.id}: ${native.protocol}, auth ${native.authMode}`);
  }
});

test("the 17- and 28-seat templates dispatch silent periodic patrols to flash", { timeout: 15_000 }, async t => {
  const f = await desktop(t);
  const { origin, seen } = await upstream(t, ({ body }) => ({ data: {
    id: "fixture-patrol", type: "message", role: "assistant", model: body.model,
    content: [{ type: "text", text: "Patrol accepted" }], stop_reason: "end_turn",
  } }));
  await f.invoke(plugins.gateway, "gateways.save", { id: "deepseek-messages", create: true,
    document: provider(origin, { protocol: "anthropic-messages", defaultModel: model }) });
  await adoptColleagues(f);
  const templates = { "multi-line-fe-be-delivery-team": 17, "six-line-large-scale-dev-team": 28 };
  for (const id of Object.keys(templates)) await f.adopter.group("group-templates/" + id);
  await f.runtime.stop(plugins.groups);

  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 10, 30) });
  const list = await f.group("templates.list");
  const flashSessions = new Map();
  for (const [id, seats] of Object.entries(templates)) {
    const template = list.templates.find(row => row.id === id);
    const saved = await f.group("templates.save", { id, description: template.description, group: template });
    const { group, workspaceId } = await createGroup(f, id, saved.template);
    assert.equal(group.members.length, seats);
    assert.deepEqual(group.patrol, patrol);
    const other = group.members.find(row => row.identity === "sol");
    const flash = await f.group("members.start", { workspaceId, memberId: "flash" });
    await f.group("members.start", { workspaceId, memberId: other.id });
    flashSessions.set(flash.nativeSessionId, { workspaceId, seats });
  }
  t.mock.timers.tick(119_999);
  assert.deepEqual(f.sent, []);
  t.mock.timers.tick(1);
  await until(() => f.sent.length === 2);
  assert.equal(seen.length, 2);
  assert.ok(seen.every(request => request.body.model === model));
  for (const turn of f.sent) {
    assert.equal(turn.targetId, "claude-code-cli");
    assert.match(turn.text, /定时巡检/);
    assert.equal(turn.result.accepted, true);
    const { workspaceId, seats } = flashSessions.get(turn.nativeSessionId);
    const events = await readEvents(workspacePaths(join(f.root, workspaceId)).events);
    assert.ok(events.every(row => row.type !== "message" && row.type !== "delivery"));
    t.diagnostic(`${seats} seats: flash accepted the silent patrol at 120000 ms`);
  }
});

test("priority model group rejects cross-protocol routes and fails over in declared order", { timeout: 15_000 }, async t => {
  const f = await desktop(t);
  const failures = {};
  const { origin, seen } = await upstream(t, ({ id, body }) =>
    failures[id] ? { status: failures[id], data: { error: { message: "temporary test failure" } } }
      : { data: chatResponse(body.model) });
  const save = ui(plugins.gateway, "gateways.save", f);
  await save({ id: "native-anthropic", create: true, document: provider(origin + "/native", { protocol: "anthropic-messages" }) });
  await assert.rejects(save({ id: "bad-group", document: {
    specVersion: "1", entryKind: "group", protocol: "openai-chat", strategy: "priority",
    routes: [{ gatewayId: "native-anthropic", model: "claude-sonnet" }],
  } }), { details: { code: "GATEWAY_GROUP_INVALID", reasons: ["ROUTE_PROTOCOL_MISMATCH:native-anthropic"] } });

  const routeDefs = [
    { gatewayId: "route-1", model: "model-primary" },
    { gatewayId: "route-2", model: "model-secondary" },
    { gatewayId: "route-3", model: "model-fallback" },
  ];
  for (const { gatewayId } of routeDefs) {
    await save({ id: gatewayId, create: true, document: provider(origin + "/" + gatewayId + "/v1") });
  }
  await save({ id: "priority-group", create: true, document: {
    specVersion: "1", name: "Priority Group", entryKind: "group", protocol: "openai-chat", strategy: "priority", routes: routeDefs,
  } });
  const { endpoint } = await f.issue("priority-group");
  const request = () => post(endpoint.baseUrl + "/chat/completions", { authorization: "Bearer " + endpoint.apiKey },
    { model: routeDefs[0].model, messages: [{ role: "user", content: "Failover probe" }] });
  seen.length = 0;
  assert.equal((await request()).status, 200);
  assert.deepEqual(seen.map(row => row.body.model), ["model-primary"]);
  failures["route-1"] = 429;
  failures["route-2"] = 503;
  seen.length = 0;
  const response = await request();
  assert.equal(response.status, 200);
  assert.equal(response.body.model, "model-fallback");
  assert.deepEqual(seen.map(row => row.body.model), ["model-primary", "model-secondary", "model-fallback"]);
  t.diagnostic(`Priority group: ${seen.map(row => row.body.model).join(" → ")} (429 → 503 → 200)`);
});

test("official secretary and group templates adopt cleanly and deliver directed Host MCP messages", { timeout: 15_000 }, async t => {
  const f = await desktop(t);
  await assert.rejects(f.adopter.secretary("secretary-templates/executive-chief"), /Install dependency first/);
  for (const id of ["identity-templates/chief-secretary", "identity-templates/product-designer", "identity-templates/fullstack-engineer"]) {
    const adopted = await f.adopter.identity(id);
    assert.equal(adopted.document.harness, "m1-codex-cli");
    assert.deepEqual(adopted.issues, []);
  }
  const chief = await f.adopter.secretary("secretary-templates/executive-chief");
  assert.equal(chief.config.identity, "chief-secretary");
  await f.runtime.stop(plugins.groups);
  const { document: chiefTemplate } = await packageAt("secretary-templates/executive-chief", "secretary");
  const reopened = await f.group("secretary.get", { secretaryId: "executive-chief" });
  assert.equal(reopened.config.identity, "chief-secretary");
  assert.equal(reopened.config.bio, chiefTemplate.bio);
  assert.equal(reopened.soul.trim(), chiefTemplate.soul.trim());
  assert.equal(reopened.memory.trim(), chiefTemplate.memory.trim());
  const { template } = await f.adopter.group("group-templates/product-design-trio");
  const { workspaceId } = await createGroup(f, "design-trio", template);
  const start = memberId => f.group("members.start", { workspaceId, memberId });
  const designer = await start("designer"), engineer = await start("engineer");
  const { tools } = await f.mcp(designer.recordId, "hostMcp.tools", {});
  assert.ok(tools.some(tool => tool.name === "send_message"));
  const mcp = async ({ recordId }, tool, args = {}) => JSON.parse(
    (await f.mcp(recordId, "hostMcp.call", { tool, arguments: args })).content[0].text
  );
  const seed = await f.group("chat.send", { workspaceId, text: "Group directed message test", mentions: ["designer"] });
  const { messageId } = await mcp(designer, "send_message", {
    text: "Only the engineer should receive this", mentions: ["engineer"], handledMessageId: seed.messageId,
  });
  const unread = await mcp(engineer, "read_unread");
  const message = unread.messages.find(row => row.id === messageId);
  assert.deepEqual(message.mentions, ["engineer"]);
  assert.deepEqual(await mcp(engineer, "ack_message", { messageId }), { ok: true });
  const { messageId: reply } = await mcp(engineer, "send_message", {
    text: "Received", replyTo: messageId, handledMessageId: messageId,
  });
  const events = () => readEvents(workspacePaths(join(f.root, workspaceId)).events);
  await until(async () => (await events()).some(event =>
    event.type === "delivery" && event.messageId === messageId && event.to === "engineer" && event.status === "delivered"));
  const history = await events();
  assert.ok(history.some(event => event.type === "ack" && event.messageId === messageId && event.from === "engineer"));
  assert.ok(history.some(event => event.type === "message" && event.id === reply && event.replyTo === messageId));
  assert.deepEqual([...new Set(history.filter(event => event.type === "delivery" && event.messageId === messageId)
    .map(event => event.to))], ["engineer"]);
  t.diagnostic(`Directed message ${messageId} → engineer → acknowledgement and reply ${reply}`);
});

test("native group and secretary payloads validate directly on host without ID rewriting, and adopter resolves pre-installed dependencies across runs", { timeout: 15_000 }, async t => {
  const f = await desktop(t);
  for (const row of officialOf("identity_template")) {
    await f.adopter.identity(row.id);
  }
  for (const { id } of officialOf("group_template")) {
    const { document } = await packageAt(id, "group");
    const saved = await f.group("templates.save", { id: "raw-" + localId(id), description: document.description, group: document });
    assert.equal(saved.template.members.length, document.members.length);
  }
  for (const { id } of officialOf("secretary_template")) {
    const { document } = await packageAt(id, "secretary");
    const created = await f.group("secretary.create", {
      id: "raw-" + localId(id), name: document.name, identity: document.identity,
      bio: document.bio, soul: document.soul, memory: document.memory, tags: document.tags,
    });
    assert.equal(created.config.identity, document.identity);
  }
  // Separate adopter instance (simulating a second CLI process) sees identities already installed on the host.
  const secondRun = createAdopter(f.invoke);
  const solo = await secondRun.group("group-templates/solo-assistant-studio");
  assert.equal(solo.template.members[0].identity, "chief-secretary");
  const execChief = await secondRun.secretary("secretary-templates/executive-chief");
  assert.equal(execChief.config.identity, "chief-secretary");
});

test("adopter supports full-manifest retry after interruption, rejects conflicting concurrent group saves, and preserves subscriptionTarget", { timeout: 15_000 }, async t => {
  const f = await desktop(t);
  // 1. Interrupted manifest retry: architect-lead + MCPs succeed, generic-openai fails missing upstreamUrl; re-running full manifest succeeds.
  const workspace = join(f.root, "retry-workspace");
  await mkdir(workspace);
  await f.adopter.identity("identity-templates/architect-lead");
  await f.adopter.mcp("mcps/filesystem-readonly", { workspace });
  await f.adopter.mcp("mcps/timezone-clock");
  await assert.rejects(f.adopter.modelPreset("provider-presets/generic-openai"), /upstreamUrl/);
  const retry = createAdopter(f.invoke);
  const reusedLead = await retry.identity("identity-templates/architect-lead");
  assert.equal(reusedLead.document.harness, "m1-codex-cli");
  assert.equal((await retry.mcp("mcps/filesystem-readonly", { workspace })).id, "filesystem-readonly");
  assert.equal((await retry.mcp("mcps/timezone-clock")).id, "timezone-clock");
  await retry.modelPreset("provider-presets/generic-openai", { local: "cli-generic-openai", upstreamUrl: "http://127.0.0.1:8000/v1" });
  assert.equal((await readResource(f.home, "gateway", "cli-generic-openai")).adapter, "generic-openai");
  // Retry with an explicit apiKey when previous run left apiKey unset should configure the key, not silently ignore it.
  const withKey = await retry.modelPreset("provider-presets/generic-openai", {
    local: "cli-generic-openai", upstreamUrl: "http://127.0.0.1:8000/v1", apiKey: "sk-test-retry-key",
  });
  assert.equal(withKey.gateway.apiKeyConfigured, true);
  const sameKey = await createAdopter(f.invoke).modelPreset("provider-presets/generic-openai", {
    local: "cli-generic-openai", upstreamUrl: "http://127.0.0.1:8000/v1", apiKey: "sk-test-retry-key",
  });
  assert.equal(sameKey.gateway.apiKeyConfigured, true);
  await assert.rejects(retry.modelPreset("provider-presets/generic-openai", {
    local: "cli-generic-openai", upstreamUrl: "http://127.0.0.1:8000/v1", apiKey: "different-test-key",
  }), { code: "CONFLICT" });
  // Divergent existing identity must still fail instead of silently overwriting.
  await f.invoke(plugins.identities, "identities.save", {
    id: "architect-lead", document: { ...reusedLead.document, name: "User Customized Lead" },
  });
  await assert.rejects(retry.identity("identity-templates/architect-lead"), { code: "ALREADY_EXISTS" });

  // 2. Old host (< 0.3.3) without atomic create-only templates.save is rejected before touching templates.
  await f.adopter.identity("identity-templates/chief-secretary", { local: "chief-a" });
  await f.adopter.identity("identity-templates/chief-secretary", { local: "chief-b" });
  const oldHostAdopter = createAdopter(f.invoke, agoraRoot, { pluginVersion: () => "0.3.2" });
  await assert.rejects(
    oldHostAdopter.group("group-templates/solo-assistant-studio", {
      local: "old-host-group", aliases: { "identity-templates/chief-secretary": "chief-a" },
    }),
    /requires >= 0\.3\.3/,
  );
  const unknownHost = createAdopter((...args) => f.invoke(...args));
  await assert.rejects(unknownHost.group("group-templates/solo-assistant-studio", { local: "old-host-group" }), /@unknown/);
  assert.ok(!(await f.group("templates.list")).templates.some(row => row.id === "old-host-group"));

  // 3. Concurrent group template saves with different identities must never both succeed or silently overwrite.
  const [first, second] = await Promise.allSettled([
    createAdopter(f.invoke).group("group-templates/solo-assistant-studio", {
      local: "shared-solo", aliases: { "identity-templates/chief-secretary": "chief-a" },
    }),
    createAdopter(f.invoke).group("group-templates/solo-assistant-studio", {
      local: "shared-solo", aliases: { "identity-templates/chief-secretary": "chief-b" },
    }),
  ]);
  const fulfilled = [first, second].filter(r => r.status === "fulfilled");
  const rejected = [first, second].filter(r => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, "ALREADY_EXISTS");
  const { templates } = await f.group("templates.list");
  assert.equal(templates.find(row => row.id === "shared-solo").members[0].identity, fulfilled[0].value.template.members[0].identity);

  // 4. All five supplier presets adopt via CLI, including subscription authMode without adapter (matching Gate UI form).
  for (const { id } of officialOf("provider_preset")) {
    const slug = localId(id);
    if (slug === "generic-openai") continue;
    const adopted = await f.adopter.modelPreset(id, { local: "cli-" + slug });
    const saved = await readResource(f.home, "gateway", "cli-" + slug);
    assert.equal(saved.adapter, slug);
    assert.equal(saved.protocol, adopted.protocol);
  }
  const sub = await f.adopter.providerPreset("provider-presets/openai", {
    local: "cli-openai-sub", authMode: "subscription", subscriptionTarget: "codex-cli",
  });
  const savedSub = await readResource(f.home, "gateway", "cli-openai-sub");
  assert.equal(savedSub.authMode, "subscription");
  assert.equal(savedSub.subscriptionTarget, "codex-cli");
  assert.equal(savedSub.adapter, undefined);
  assert.equal(sub.id, "cli-openai-sub");
  const subRetry = await createAdopter(f.invoke).providerPreset("provider-presets/openai", {
    local: "cli-openai-sub", authMode: "subscription", subscriptionTarget: "codex-cli",
  });
  assert.equal(subRetry.id, "cli-openai-sub");
  const legacy = { ...savedSub.document, adapter: "openai" };
  await f.invoke(plugins.gateway, "gateways.save", { id: sub.id, document: legacy });
  const before = await readFile(join(f.home, "gateways", sub.id + ".json"));
  await createAdopter(f.invoke).providerPreset("provider-presets/openai", {
    local: sub.id, authMode: "subscription", subscriptionTarget: "codex-cli",
  });
  assert.deepEqual(await readFile(join(f.home, "gateways", sub.id + ".json")), before);
});

test("MCP retries compare the native config digest and the target ID", async t => {
  const f = await desktop(t);
  const pkg = "mcps/timezone-clock";
  const { document } = await packageAt(pkg, "mcp");
  for (const [local, patch] of [["other-target", { targetId: "custom-clock" }], ["other-env", { env: { TZ: "Pacific/Auckland" } }]]) {
    await f.invoke(plugins.tools, "ui.mcp.save", { id: local, document: { ...document, id: local, ...patch } });
    await assert.rejects(f.adopter.mcp(pkg, { local }), { code: "CONFLICT" });
  }

  const dir = join(f.root, "mcps", "calendar");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "manifest.json"), JSON.stringify({ entrypoints: { mcp: "mcp.json" } }));
  const ref = { $secret: "mcp/calendar/Authorization" };
  const http = { specVersion: "1", name: "Calendar", type: "http", url: "https://example.test", headers: { Authorization: ref, Region: "east" } };
  const file = join(dir, "mcp.json");
  await writeFile(file, JSON.stringify(http));
  const adopter = createAdopter(f.invoke, f.root);
  const options = { local: "work-calendar" };
  await adopter.mcp("mcps/calendar", options);
  await adopter.mcp("mcps/calendar", options);
  await writeFile(file, JSON.stringify({ ...http, headers: { ...http.headers, Region: "west" } }));
  await assert.rejects(adopter.mcp("mcps/calendar", options), { code: "CONFLICT" });
});

test("verify-catalog checks the requested Git tree, revision and source SHA in an isolated clone", { timeout: 60_000 }, async t => {
  const verifyScript = join(agoraRoot, "scripts", "m1", "verify-catalog.mjs");
  const missingRef = spawnSync(process.execPath, [verifyScript, "nonexistent-ref-xyz"], { encoding: "utf8" });
  assert.notEqual(missingRef.status, 0);
  const emptyBase = spawnSync(process.execPath, [verifyScript, "4568df1"], { encoding: "utf8" });
  assert.notEqual(emptyBase.status, 0);
  assert.match(emptyBase.stderr, /MISSING_MANIFEST/);

  const clone = await mkdtemp(join(tmpdir(), "agora-verify-check-"));
  t.after(() => rm(clone, { recursive: true, force: true }));
  execFileSync("git", ["clone", "--no-local", "--quiet", "-c", "core.autocrlf=true", agoraRoot, clone], { stdio: ["ignore", "pipe", "pipe"] });
  // Clean clone with core.autocrlf=true must pass validate.mjs --all thanks to .gitattributes.
  const crlfValidate = spawnSync(process.execPath, [join(clone, "scripts", "validate.mjs"), "--all", "--root", clone], { encoding: "utf8" });
  assert.equal(crlfValidate.status, 0, crlfValidate.stderr);

  const git = args => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd: clone, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  const manifestPath = join(clone, "manifest.json");
  const baseManifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const baseRev = baseManifest.catalog_revision;

  // Case A: Tamper catalog_revision down by 1 without changing packages.
  await writeFile(manifestPath, JSON.stringify({ ...baseManifest, catalog_revision: baseRev - 1 }, null, 2) + "\n");
  git(["add", "manifest.json"]);
  git(["commit", "-m", "Downgrade catalog_revision"]);
  const downgraded = spawnSync(process.execPath, [verifyScript, "--repo", clone, "HEAD"], { encoding: "utf8" });
  assert.notEqual(downgraded.status, 0);
  assert.match(downgraded.stderr, new RegExp(`CATALOG_REVISION_MISMATCH: expected catalog_revision ${baseRev} from Git history, got ${baseRev - 1}`));

  // Case B: Tamper head_sha to point to the index commit instead of the content commit.
  git(["reset", "--hard", "HEAD~1"]);
  const indexCommit = git(["rev-parse", "HEAD"]).trim();
  await writeFile(manifestPath, JSON.stringify({ ...baseManifest, head_sha: indexCommit }, null, 2) + "\n");
  git(["add", "manifest.json"]);
  git(["commit", "-m", "Tamper head_sha"]);
  const badHead = spawnSync(process.execPath, [verifyScript, "--repo", clone, "HEAD"], { encoding: "utf8" });
  assert.notEqual(badHead.status, 0);
  assert.match(badHead.stderr, /CATALOG_HEAD_SHA_MISMATCH/);

  // Case C: Bump architect-lead to 1.0.1 without rebuilding manifest.json.
  git(["reset", "--hard", "HEAD~1"]);
  const leadManifest = join(clone, "identity-templates", "architect-lead", "manifest.json");
  const leadDoc = JSON.parse(await readFile(leadManifest, "utf8"));
  leadDoc.version = "1.0.1";
  await writeFile(leadManifest, JSON.stringify(leadDoc, null, 2) + "\n");
  git(["add", "identity-templates/architect-lead/manifest.json"]);
  git(["commit", "-m", "Bump architect-lead without rebuilding manifest"]);
  const outdated = spawnSync(process.execPath, [verifyScript, "--repo", clone, "HEAD"], { encoding: "utf8" });
  assert.notEqual(outdated.status, 0);
  assert.match(outdated.stderr, new RegExp(`CATALOG_REVISION_MISMATCH: expected catalog_revision ${baseRev + 1} from Git history, got ${baseRev}`));

  git(["reset", "--hard", indexCommit]);
  const readme = "identity-templates/architect-lead/readme.md";
  await writeFile(join(clone, readme), "\nUnversioned change\n", { flag: "a" });
  git(["add", readme]);
  git(["commit", "-m", "Edit published package without a version bump"]);
  const invalid = git(["rev-parse", "HEAD"]).trim();
  const checkHead = () => spawnSync(process.execPath, [verifyScript, "--repo", clone, "HEAD"], { encoding: "utf8" });
  for (const step of ["invalid tip", "unrelated commit"]) {
    if (step === "unrelated commit") git(["commit", "--allow-empty", "-m", step]);
    const result = checkHead();
    assert.notEqual(result.status, 0, step);
    assert.match(result.stderr, /identity-templates\/astra@.*不可覆盖/);
  }
  git(["revert", "--no-edit", invalid]);
  const restored = checkHead();
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(JSON.parse(restored.stdout).head_sha, baseManifest.head_sha);
});
