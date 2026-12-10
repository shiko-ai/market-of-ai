import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CHANNEL_MANAGER_METHODS, type ChannelConfigGetResponse, CHANNEL_PROVIDER_METHODS, alreadyExists, failedPrecondition, type PluginContext, type RpcCallContext } from "@vortex-of-ai/ai-law-contracts";
import { MAIN_APP_PLUGIN_ID, PLUGIN_ID } from "./contract.js";
import { createLinePlugin } from "./index.js";
import { LineApi } from "./line-api.js";
import type { ChannelStatusResponse, LineWebhookSyncResponse, PairingSessionState } from "./types.js";

const accessToken = "fixture-access-token-123456789";
const channelSecret = "fixture-channel-secret-123456";
const userId = "U" + "a".repeat(32), groupId = "C" + "b".repeat(32), stranger = "U" + "c".repeat(32);
const main: RpcCallContext = { callerKind: "plugin", callerId: MAIN_APP_PLUGIN_ID };
const ui: RpcCallContext = { callerKind: "ui", callerId: PLUGIN_ID };
const fetchWebhook = globalThis.fetch;
const files = { image: Buffer.from("89504e470d0a1a0a", "hex"), audio: Buffer.from("OggS audio"), file: Buffer.from("%PDF- file") };
const message = (id: string, text: string, group = false, sender = userId) => ({
  type: "message", webhookEventId: "event-" + id, replyToken: id,
  source: group ? { type: "group", userId: sender, groupId } : { type: "user", userId: sender },
  message: { type: "text", id, text },
});

async function until(check: () => unknown | Promise<unknown>): Promise<void> {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail("LINE state did not settle");
}

async function fixture(t: TestContext, webhookPort = 0) {
  const home = await mkdtemp(join(tmpdir(), "shiko-line-"));
  const inbound: unknown[] = [], replies: string[] = [], media: import("@vortex-of-ai/ai-law-contracts").ChannelBridgeInboundInput[] = [];
  const downloads: string[] = [], pushes: { type: string; text?: string; originalContentUrl?: string; previewImageUrl?: string }[] = [];
  const vault = new Map<unknown, unknown>();
  const remote: {
    endpoint?: string; active?: boolean;
    probe?: { success: boolean; statusCode?: number; reason?: string };
  } = {};
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith("/content")) {
      assert.equal(url.hostname, "api-data.line.me");
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + accessToken);
      const id = url.pathname.split("/").at(-2)!;
      downloads.push(id);
      if (id === "audio" && downloads.filter(key => key === id).length === 1) return Response.json({ state: "processing" }, { status: 202 });
      return new Response(files[id as keyof typeof files]);
    }
    if (url.pathname.endsWith("/push")) {
      const { messages } = JSON.parse(String(init.body));
      const start = pushes.length;
      pushes.push(...messages);
      return Response.json({ sentMessages: messages.map((_: unknown, index: number) => ({ id: "out-" + (start + index) })) });
    }
    if (url.pathname.endsWith("/reply")) replies.push(JSON.parse(String(init.body)).replyToken);
    if (url.pathname.endsWith("/info")) return Response.json({ message: `${accessToken} ${channelSecret} ${accessToken}` }, { status: 401 });
    if (url.pathname.endsWith("/webhook/endpoint")) {
      if (init?.method === "PUT") {
        remote.endpoint = (JSON.parse(String(init.body)) as { endpoint: string }).endpoint;
        return Response.json({});
      }
      return Response.json({ endpoint: remote.endpoint, active: remote.active });
    }
    if (url.pathname.endsWith("/webhook/test")) return Response.json(remote.probe ?? { success: true, statusCode: 200 });
    return Response.json({ displayName: "LINE Tester" });
  });
  const host: PluginContext["host"] = {
    async callCapability<T>(capability: string, method: string, params = {} as Record<string, unknown>, options?: { pluginId?: string }) {
      if (capability === "shiko.core") {
        assert.equal(options?.pluginId, "vortex.core");
        if (method === "secrets.status") return (params.keys as string[]).map(key => ({ key, configured: vault.has(key) })) as T;
        if (method === "secrets.set") return vault.set(params.key, params.value) as T;
        if (method === "secrets.delete") return vault.delete(params.key) as T;
        assert.equal(method, "secrets.readOwn");
        if (!vault.has(params.key)) throw failedPrecondition("Credential missing");
        return vault.get(params.key) as T;
      }
      assert.equal(options?.pluginId, MAIN_APP_PLUGIN_ID);
      assert.equal(method, "channelBridge.inbound");
      inbound.push(params.externalMessageId);
      media.push(params as unknown as typeof media[number]);
      if (params.externalMessageId === "exists") throw alreadyExists("Already accepted");
      return { accepted: true, duplicate: params.externalMessageId === "duplicate" } as T;
    },
    listCapabilityProviders: (name) => name === "channel.bridge" ? [{ pluginId: MAIN_APP_PLUGIN_ID, capability: { name, version: 1 } }] : [],
    listCapabilities: () => [], emitEvent: () => {}, onEvent: () => () => {},
  };
  const instance = await createLinePlugin({ webhookPort }).activate({
    pluginId: PLUGIN_ID, homeDir: home, dataDir: home, configDir: home, cacheDir: home, host, logger: console,
  });
  t.after(async () => { await instance.dispose?.(); await rm(home, { recursive: true, force: true }); });
  const call = async <T = unknown>(method: string, params = {}, caller = main) => await instance.methods![method](params, caller) as T;
  const snapshot = () => call<ChannelConfigGetResponse>("channel.config.get");
  const field = async (key: string) => (await snapshot()).fields.find(row => row.key === key)!;
  const webhook = async (events: unknown[], valid = true) => {
    const body = JSON.stringify({ events });
    const signature = createHmac("sha256", valid ? channelSecret : accessToken).update(body).digest("base64");
    return fetchWebhook(String((await field("listenUrl")).value), { method: "POST", body, headers: { "x-line-signature": signature } });
  };
  /** The listener only publishes its assigned port once `server.listen` succeeded. */
  const listening = async () => {
    const match = /^http:\/\/127\.0\.0\.1:(\d+)\//.exec(String((await field("listenUrl")).value ?? ""));
    return Boolean(match && Number(match[1]) > 0);
  };
  await call("channel.accounts.create", { accountId: "default" });
  await call("channel.config.save", { enabled: true, secrets: { accessToken, channelSecret } });
  return { call, snapshot, field, webhook, listening, inbound, replies, home, remote, media, downloads, pushes };
}

test("S-8 and S-9 with a real occupied Webhook port", async (t) => {
  const occupied = createServer().listen(0, "127.0.0.1");
  t.after(() => { occupied.close(); });
  await once(occupied, "listening");
  const f = await fixture(t, (occupied.address() as AddressInfo).port);
  await until(async () => (await f.snapshot()).state === "error");
  assert.match((await f.snapshot()).lastError ?? "", /端口.*占用/);
  assert.equal((await f.snapshot()).authFlow?.status, "本地监听异常");
  assert.equal((await f.snapshot()).authFlow?.hint, undefined);
  for (const caller of [ui, { callerKind: "member", callerId: "m" }, { callerKind: "plugin", callerId: "other.plugin" }] as const) {
    for (const method of [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS]) await assert.rejects(f.call(method, {}, caller), { code: "FORBIDDEN" });
  }
  assert.doesNotMatch(JSON.stringify(await f.snapshot()), /fixture-(access|channel)/);
  assert.doesNotMatch(await readFile(join(f.home, "channels/line.json"), "utf8"), /fixture-(access|channel)/);
  await assert.rejects(f.call("channel.auth.action", { action: "test" }), (error: unknown) => {
    const err = error as { code?: string; message?: string };
    assert.equal(err.code, "UNAUTHORIZED");
    assert.match(err.message ?? "", /LINE 拒绝了连接/);
    assert.doesNotMatch(err.message ?? "", /fixture-(access|channel)/);
    return true;
  });
  await f.call("channel.config.save", { secrets: { channelSecret: null } });
  await assert.rejects(f.call("channel.secret.reveal", { key: "channelSecret" }), { code: "NOT_FOUND" });
  assert.deepEqual(await f.call("channel.secret.reveal", { key: "accessToken" }), { key: "accessToken", value: accessToken });
  assert.equal((await f.snapshot()).state, "stopped");
});

test("signed Webhook enforces private pairing, rejects groups and deduplicates", async (t) => {
  const f = await fixture(t);
  await until(f.listening);
  const waiting = await f.snapshot();
  assert.equal(waiting.state, "connecting");
  assert.equal(waiting.authFlow?.mode, "webhook");
  assert.match(waiting.authFlow?.hint ?? "", /cloudflared/);
  assert.deepEqual(await (await f.webhook([])).json(), {});
  await until(async () => (await f.snapshot()).state === "connected");
  assert.equal((await f.snapshot()).authFlow?.hint, undefined);
  assert.equal((await f.webhook([message("forged", "hello")], false)).status, 401);
  t.mock.timers.enable({ apis: ["Date"] });
  const pair = () => f.call<PairingSessionState>("channel.pairing.manage", { action: "start" });
  assert.equal(Date.parse((await pair()).expiresAt) - Date.now(), 600_000);
  t.mock.timers.tick(600_000);
  assert.equal((await f.snapshot()).pairing?.code, undefined);
  const { code } = await pair();
  const wrong = "/pair " + (code === "000000" ? "000001" : "000000");
  await f.webhook([message("1", wrong), message("2", wrong), message("3", "/pair " + code, true), message("4", wrong)]);
  await until(async () => (await f.snapshot()).pairing?.code === undefined);
  assert.deepEqual((await f.snapshot()).pairing?.allowlist, []);
  await f.webhook([message("pair", "/pair " + (await pair()).code)]);
  await until(() => f.replies.includes("pair"));
  assert.equal((await f.snapshot()).bindings[0]?.target.kind, "secretary");
  await assert.rejects(f.call("channel.bindings.upsert", { binding: { externalChatId: groupId, target: { kind: "secretary" } } }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(f.call("channel.sendTest", { externalChatId: groupId }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(f.call("channel.deliver", { externalChatId: groupId, text: "group" }, main), { code: "INVALID_ARGUMENT" });
  await f.webhook([message("blocked", "group", true), message("stranger", "private", false, stranger), message("exists", "private"),
    message("exists", "repeat"), message("duplicate", "private"), message("last", "private")]);
  await until(() => f.inbound.includes("last"));
  assert.deepEqual(f.inbound, ["exists", "duplicate", "last"]);
  await assert.rejects(f.call("channel.auth.action", { action: "webhookSync" }), { code: "FAILED_PRECONDITION" });
  assert.deepEqual(f.replies, ["pair"]);
  const listenUrl = await f.field("listenUrl");
  await f.call("channel.config.save", { enabled: false });
  await assert.rejects(fetchWebhook(String(listenUrl.value)));
  assert.equal(listenUrl.readOnly, true);
  assert.equal((await f.call<ChannelStatusResponse>("channel.status", {}, main)).nodeId, "local");
});

test("Webhook sync writes LINE's endpoint, probes it, and only then reports connected", async (t) => {
  const f = await fixture(t);
  await until(f.listening);
  const endpoint = "https://tunnel.example.test/webhook/line";
  const bound = await f.call<LineWebhookSyncResponse>("channel.auth.action", { action: "webhookSync", params: { endpoint } });
  assert.equal(bound.verified, true);
  assert.equal(bound.statusCode, 200);
  assert.equal(f.remote.endpoint, endpoint);
  const snapshot = await f.snapshot();
  assert.equal(snapshot.state, "connected");
  assert.equal(snapshot.fields.find(row => row.key === "webhookPublicUrl")?.value, endpoint);
});

test("a failed LINE probe keeps the channel off connected and explains why", async (t) => {
  const f = await fixture(t);
  await until(f.listening);
  f.remote.probe = { success: false, statusCode: 403, reason: "Forbidden" };
  await assert.rejects(f.call("channel.auth.action",
    { action: "webhookSync", params: { endpoint: "https://tunnel.example.test/webhook/line" } }), (error: unknown) => {
    assert.match((error as Error).message, /Webhook 地址已写入 LINE 后台.*探测未通过/);
    return true;
  });
  const snapshot = await f.snapshot();
  assert.equal(snapshot.state, "connecting");
  assert.equal(snapshot.authFlow?.status, "等待 LINE 的请求");
  assert.match(snapshot.lastError ?? "", /探测未通过/);
  assert.match(snapshot.authFlow?.hint ?? "", /同步 Webhook/);
});

test("push degrades an expired quote, preserves UTF-16 pairs and returns partial IDs", async (t) => {
  const requests: Array<{ text: string; quoteToken?: string }> = [];
  t.mock.method(globalThis, "fetch", async (_url: URL, init: RequestInit) => {
    assert.match(new Headers(init.headers).get("X-Line-Retry-Key") ?? "", /^[\da-f-]{36}$/);
    requests.push(JSON.parse(String(init.body)).messages[0]);
    if (requests.length === 2) return Response.json({ sentMessages: [{ id: "delivered" }] });
    return Response.json({}, { status: requests.length === 1 ? 400 : 503 });
  });
  const first = "x".repeat(4999), rest = "😀tail";
  await assert.rejects(new LineApi().pushText({ accessToken, signal: new AbortController().signal }, userId, first + rest, "expired"),
    { details: { status: 503, deliveredExternalMessageIds: ["delivered"] } });
  assert.deepEqual(requests.map(({ text, quoteToken }) => [text, quoteToken]), [[first, "expired"], [first, undefined], [rest, undefined]]);
});

test("LINE routes signed private image, voice and file content and names the local-upload boundary", async t => {
  const f = await fixture(t);
  await until(f.listening);
  await f.call("channel.pairing.manage", { action: "addSender", senderId: userId });
  await f.webhook([
    { ...message("foreign-media", "", false, stranger), message: { id: "foreign-media", type: "image" } },
    ...Object.keys(files).map(type => ({
      ...message(type, ""), message: { type, id: type, fileName: type === "file" ? "receipt.pdf" : undefined,
        duration: type === "audio" ? 2050 : undefined, contentProvider: { type: "line" } },
    })),
  ]);
  await until(() => f.media.length === 3);
  assert.deepEqual(f.downloads, ["image", "audio", "audio", "file"]);
  const items = f.media.map(row => row.attachments![0]);
  assert.deepEqual(items.map(item => item.dataBase64), Object.values(files).map(data => data.toString("base64")));
  assert.equal(items[1].durationSec, 2.05);
  assert.equal(items[2].filename, "receipt.pdf");
  const result = await f.call<{ warnings: string[]; externalMessageIds: string[] }>("channel.deliver", {
    externalChatId: userId, text: "", attachments: [
      items[2], { kind: "image", mimeType: "image/png", url: "https://assets.example.com/photo.png" },
      { kind: "image", mimeType: "image/png", filename: "local.png", url: "https://localhost/picture.png" },
      { kind: "audio", mimeType: "audio/mpeg", url: "https://assets.example.com/audio.mp3", durationSec: 2.05 },
    ],
  });
  assert.equal(result.externalMessageIds.length, 3);
  assert.equal(result.warnings.length, 2);
  assert.match(f.pushes[0].text ?? "", /receipt\.pdf[\s\S]*local\.png/);
  assert.deepEqual(f.pushes[1], { type: "image", originalContentUrl: "https://assets.example.com/photo.png",
    previewImageUrl: "https://assets.example.com/photo.png" });
  assert.deepEqual(f.pushes[2], { type: "audio", originalContentUrl: "https://assets.example.com/audio.mp3", duration: 2050 });
});
