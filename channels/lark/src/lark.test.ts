import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setInterval as ticks } from "node:timers/promises";
import { CHANNEL_MANAGER_METHODS, type ChannelConfigGetResponse, CHANNEL_PROVIDER_METHODS, alreadyExists, failedPrecondition, type PluginContext, type RpcCallContext } from "@vortex-of-ai/ai-law-contracts";
import { APP_SECRET_KEY, MAIN_APP_PLUGIN_ID, PLUGIN_ID } from "./contract.js";
import { createLarkPlugin, type LarkConnectionOptions, type LarkInboundMessage } from "./index.js";
import { LarkApi } from "./lark-api.js";
import type { PairingSessionState } from "./types.js";

const appId = "cli_0123456789abcdef", appSecret = "fixture-lark-secret";
const sender = "ou_fixture_user", outsider = "ou_other_user", botId = "ou_fixture_bot";
const privateChat = "oc_private_chat", group = "oc_fixture_group";
const main: RpcCallContext = { callerKind: "plugin", callerId: MAIN_APP_PLUGIN_ID };
const ui: RpcCallContext = { callerKind: "ui", callerId: PLUGIN_ID };
const message = (id: string, text: string, chatId = privateChat, senderOpenId = sender): LarkInboundMessage => ({
  eventId: "event-" + id, messageId: "om_" + id, chatId, chatType: chatId === privateChat ? "p2p" : "group",
  senderOpenId, senderType: "user", messageType: "text", text,
});

async function until(check: () => unknown | Promise<unknown>) {
  for await (const _ of ticks(10, undefined, { signal: AbortSignal.timeout(3000) })) if (await check()) return;
}

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "shiko-lark-"));
  const sockets: LarkConnectionOptions[] = [], closed: string[] = [];
  const inbound: Array<Record<string, unknown>> = [], sent: string[] = [], grants: string[][] = [];
  let releaseBridge!: () => void;
  const bridgeGate = new Promise<void>((resolve) => { releaseBridge = resolve; });
  const vault = new Map<string, string>(), secret = () => vault.get(`plugins/${PLUGIN_ID}/default:${APP_SECRET_KEY}`);
  let rejectBot = false;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/internal")) {
      grants.push([new URL(url).host, JSON.parse(String(init.body)).app_secret]);
      return Response.json({ code: 0, tenant_access_token: "fixture-lark-token", expire: 7200 });
    }
    if (url.endsWith("/info")) return rejectBot
      ? Response.json({ code: 10003, msg: `${secret()} fixture-lark-token ${secret()}` })
      : Response.json({ code: 0, bot: { app_name: "Fixture", open_id: botId } });
    sent.push(JSON.parse(JSON.parse(String(init.body)).content).text);
    return Response.json({ code: 0, data: { message_id: "om_delivered" } });
  });
  const host: PluginContext["host"] = {
    async callCapability<T>(capability: string, method: string, params = {} as Record<string, unknown>, options?: { pluginId?: string }) {
      if (capability === "shiko.core") {
        assert.equal(options?.pluginId, "vortex.core");
        const key = String(params.key);
        if (method === "secrets.status") return (params.keys as string[]).map(key => ({ key, configured: vault.has(key) })) as T;
        if (method === "secrets.set") return vault.set(key, String(params.value)) as T;
        if (method === "secrets.delete") return vault.delete(key) as T;
        if (!vault.has(key)) throw failedPrecondition("Credential missing");
        return vault.get(key) as T;
      }
      assert.deepEqual([options?.pluginId, method], [MAIN_APP_PLUGIN_ID, "channelBridge.inbound"]);
      inbound.push(params);
      if (params.externalMessageId === "om_exists") { await bridgeGate; throw alreadyExists("Already accepted"); }
      return { accepted: true, duplicate: params.externalMessageId === "om_duplicate" } as T;
    },
    listCapabilityProviders: (name) => name === "channel.bridge" ? [{ pluginId: MAIN_APP_PLUGIN_ID, capability: { name, version: 1 } }] : [],
    listCapabilities: () => [], emitEvent: () => {}, onEvent: () => () => {},
  };
  const instance = await createLarkPlugin({ transport: { connect(options) {
    sockets.push(options);
    options.onState("connected");
    return { close() { closed.push(options.baseUrl); } };
  } } }).activate({ pluginId: PLUGIN_ID, homeDir: home, dataDir: home, configDir: home, cacheDir: home, host, logger: console });
  t.after(async () => { releaseBridge(); await instance.dispose?.(); await rm(home, { recursive: true, force: true }); });
  const call = async <T = unknown>(method: string, params = {}, caller = main) => await instance.methods![method](params, caller) as T;
  await call("channel.accounts.create", { accountId: "default" });
  await call("channel.config.save", { enabled: true, fields: { appId }, secrets: { appSecret } });
  await call("channel.auth.action", { action: "test" });
  return {
    call, home, inbound, sent, grants, closed, releaseBridge, snapshot: () => call<ChannelConfigGetResponse>("channel.config.get"),
    emit: (msg: LarkInboundMessage) => sockets.at(-1)!.onMessage(msg),
    rejectBot: () => { rejectBot = true; }, secret,
  };
}

test("S-8, S-9 and long-connection rotation on domain and Secret changes", async (t) => {
  const f = await fixture(t);
  for (const caller of [ui, { callerKind: "member", callerId: "m" }, { callerKind: "plugin", callerId: "other.plugin" }] as const)
    for (const method of [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS]) await assert.rejects(f.call(method, {}, caller), { code: "FORBIDDEN" });
  for (const output of [await readFile(join(f.home, "channels/lark.json"), "utf8"), JSON.stringify(await f.snapshot())]) assert.doesNotMatch(output, /fixture-lark-(secret|token)/);
  await f.call("channel.config.save", { fields: { domain: "feishu" } });
  await f.call("channel.config.save", { secrets: { appSecret: "fixture-lark-other-secret" } });
  assert.deepEqual(await f.call("channel.secret.reveal", { key: "appSecret" }), { key: "appSecret", value: f.secret() });
  await f.call("channel.auth.action", { action: "test" });
  assert.deepEqual(f.closed, ["https://open.larksuite.com", "https://open.feishu.cn"]);
  assert.deepEqual(f.grants.at(-1), ["open.feishu.cn", "fixture-lark-other-secret"]);
  f.rejectBot();
  await assert.rejects(f.call("channel.auth.action", { action: "test" }), (error: unknown) => {
    const err = error as { message?: string };
    assert.match(err.message ?? "", /飞书\/Lark/);
    assert.doesNotMatch(err.message ?? "", /fixture-lark-/);
    return true;
  });
  await f.call("channel.config.save", { secrets: { appSecret: null } });
  await assert.rejects(f.call("channel.secret.reveal", { key: "appSecret" }), { code: "NOT_FOUND" });
  assert.deepEqual([f.secret(), (await f.snapshot()).state], [undefined, "stopped"]);
});

test("non-blocking private ingress, group rejection, deduplication and revocation", async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["Date"] });
  const pair = () => f.call<PairingSessionState>("channel.pairing.manage", { action: "start" });
  assert.equal(Date.parse((await pair()).expiresAt) - Date.now(), 600_000);
  t.mock.timers.tick(600_000);
  assert.equal((await f.snapshot()).pairing?.code, undefined);
  const { code } = await pair(), wrong = "/pair " + (code === "000000" ? "000001" : "000000");
  for (const event of [message("wrong1", wrong), message("wrong2", wrong), message("group_pair", "/pair " + code, group), message("wrong3", wrong)]) f.emit(event);
  await until(async () => (await f.snapshot()).pairing?.code === undefined);
  assert.deepEqual((await f.snapshot()).pairing?.allowlist, []);
  f.emit(message("paired", "/pair " + (await pair()).code));
  await until(() => f.sent.length === 1);
  assert.equal((await f.snapshot()).pairing?.allowlist[0]?.privateChatId, privateChat);
  await assert.rejects(f.call("channel.bindings.upsert", { binding: { externalChatId: group, target: { kind: "secretary" } } }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(f.call("channel.sendTest", { externalChatId: group }), { code: "FAILED_PRECONDITION" });
  await assert.rejects(f.call("channel.deliver", { externalChatId: group, text: "group" }, main), { code: "FAILED_PRECONDITION" });
  f.emit(message("blocked", "stranger", group, outsider));
  f.emit(message("group_post", "group", group));
  assert.equal(f.emit(message("exists", "hello")), undefined);
  await until(() => f.inbound.length === 1);
  f.emit({ ...message("another", "retry"), eventId: "event-exists" });
  f.emit(message("duplicate", "duplicate"));
  f.releaseBridge();
  await until(() => f.inbound.length >= 2);
  assert.deepEqual(f.inbound.map(({ externalMessageId, text }) => [externalMessageId, text]), [["om_exists", "hello"], ["om_duplicate", "duplicate"]]);
  await f.call("channel.pairing.manage", { action: "revoke", senderId: sender });
  assert.deepEqual((await f.snapshot()).bindings, []);
  await assert.rejects(f.call("channel.deliver", { externalChatId: privateChat, text: "revoked" }, main), { code: "FAILED_PRECONDITION" });
});

test("token refresh preserves send IDs and UTF-16 partial delivery uses reply then push", async (t) => {
  const sent: Array<{ url: string; text: string; uuid: string }> = [];
  let grants = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/internal")) return Response.json({ code: 0, tenant_access_token: "token-" + ++grants, expire: 7200 });
    const { content, uuid } = JSON.parse(String(init.body));
    sent.push({ url, text: JSON.parse(content).text, uuid });
    if (sent.length === 1) return Response.json({ code: 99991663 });
    if (sent.length === 2) return Response.json({ code: 0, data: { message_id: "first-id" } });
    return Response.json({ code: 1 }, { status: 503 });
  });
  const first = "a".repeat(3999), rest = "😀tail", baseUrl = "http://127.0.0.1";
  await assert.rejects(new LarkApi().sendText({ baseUrl, appId, appSecret, signal: new AbortController().signal },
    { externalChatId: privateChat, text: first + rest, replyToExternalId: "om_existing" }),
  { details: { status: 503, apiCode: 1, deliveredExternalMessageIds: ["first-id"] } });
  assert.deepEqual([grants, sent[0].uuid], [2, sent[1].uuid]);
  assert.deepEqual(sent.map(({ url, text }) => [url.split("/messages")[1], text]),
    [["/om_existing/reply", first], ["/om_existing/reply", first], ["?receive_id_type=chat_id", rest]]);
});
