import { collectInboundMedia, ChannelAccount, ChannelVault } from "@shiko-ai/channel-shared";
import { createCipheriv, createDecipheriv } from "node:crypto";
import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setInterval as ticks, setTimeout as delay } from "node:timers/promises";
import { CHANNEL_MANAGER_METHODS, type ChannelConfigGetResponse, alreadyExists, CHANNEL_PROVIDER_METHODS, failedPrecondition, notFound, unavailable, type ChannelDeliverResponse, type ChannelStatusResponse, type PluginContext, type RpcCallContext } from "@vortex-of-ai/ai-law-contracts";
import { AUTH_KEY_SECRET_KEY, BOT_TOKEN_SECRET_KEY, MAIN_APP_PLUGIN_ID, PLUGIN_ID } from "./contract.js";
import { createWeChatPlugin } from "./index.js";
import { WeChatSessionStore } from "./session-store.js";
import { HttpWeChatTransport, type WeChatMessage, type WeChatOutbound, type WeChatQrResult, type WeChatTransport, type WeChatUpdates } from "./transport.js";
import type { PairingSessionState, WeChatConfig } from "./types.js";

const OWNER = "owner@im.wechat";
const PEER = "peer@im.wechat";
const BOT = "fixture-bot-token";
const TOKEN = "fixture-context-token";
const UI: RpcCallContext = { callerKind: "ui", callerId: PLUGIN_ID };
const MAIN: RpcCallContext = { callerKind: "plugin", callerId: MAIN_APP_PLUGIN_ID };
const message = (externalMessageId: string, text?: string, fromUserId = OWNER): WeChatMessage =>
  ({ externalMessageId, fromUserId, text, contextToken: TOKEN });

async function until(check: () => unknown | Promise<unknown>, timeoutMs = 3000) {
  for await (const _ of ticks(10, undefined, { signal: AbortSignal.timeout(timeoutMs) })) if (await check()) return;
}

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "shiko-wx-"));
  const dataDir = join(home, "private");
  const vault = new Map<string, string>();
  const updates: WeChatUpdates[] = [], sent: WeChatOutbound[] = [], calls: string[] = [], cursors: string[] = [];
  const qrRequests: string[] = [], qrChecks: string[] = [];
  const faults = { qrRequest: false, qrCheck: false };
  const transient = new Set(["offline"]);
  const qr: WeChatQrResult = { status: "confirmed", botToken: BOT, ownerUserId: OWNER };
  const transport: WeChatTransport = {
    async getBotQrCode(url) {
      qrRequests.push(url);
      if (faults.qrRequest) throw unavailable("fixture transport output");
      return { qrcode: "id", qrContent: "qr", qrMatrix: { size: 1, modules: "1" } };
    },
    async getQrCodeStatus(_url, qrcode) {
      qrChecks.push(qrcode);
      if (faults.qrCheck) throw unavailable("fixture transport output");
      return qr;
    },
    async getUpdates(_url, _token, cursor, signal) {
      cursors.push(cursor);
      while (!updates.length) await delay(5, undefined, { signal });
      return updates.shift()!;
    },
    async sendMessage(_url, _token, item) { sent.push(item); return `out-${sent.length}`; },
  };
  const context: PluginContext = {
    pluginId: PLUGIN_ID, homeDir: home, dataDir, configDir: dataDir, cacheDir: dataDir, logger: console,
    host: {
      listCapabilities: () => [], onEvent: () => () => undefined, emitEvent: () => undefined,
      listCapabilityProviders: (name) => name === "channel.bridge" ? [{ pluginId: MAIN_APP_PLUGIN_ID, capability: { name, version: 1 } }] : [],
      async callCapability<T>(name: string, method: string, params = {} as Record<string, unknown>, options?: { pluginId?: string }) {
        if (name === "shiko.core") {
          assert.equal(options?.pluginId, "vortex.core");
          const key = String(params.key);
          if (method === "secrets.status") return (params.keys as string[]).map(key => ({ key, configured: vault.has(key) })) as T;
          if (method === "secrets.set") return vault.set(key, String(params.value)) as T;
          if (method === "secrets.delete") return vault.delete(key) as T;
          if (!vault.has(key)) throw failedPrecondition("missing credential");
          return vault.get(key) as T;
        }
        assert.equal(name, "channel.bridge");
        assert.equal(options?.pluginId, MAIN_APP_PLUGIN_ID);
        assert.equal(method, "channelBridge.inbound");
        const id = String(params.externalMessageId);
        calls.push(id);
        if (id === "seen") throw alreadyExists("duplicate");
        if (id === "missing") throw notFound("missing target");
        if (transient.delete(id)) throw unavailable("retry");
        return { accepted: true, duplicate: id === "duplicate" } as T;
      },
    },
  };
  let instance = await createWeChatPlugin({ transport }).activate(context);
  t.after(async () => { await instance.dispose?.(); await rm(home, { recursive: true, force: true }); });
  const reload = async () => {
    await instance.dispose?.();
    instance = await createWeChatPlugin({ transport }).activate(context);
  };
  const rpc = async <T>(method: string, params = {}, caller = MAIN) => await instance.methods![method](params, caller) as T;
  await rpc("channel.accounts.create", { accountId: "default" });
  const account = { dataDir: join(dataDir, "accounts", "default"), vault: new ChannelVault(context, "default") };
  const get = () => rpc<ChannelConfigGetResponse & {
    authFlow?: NonNullable<ChannelConfigGetResponse["authFlow"]> & { reason?: string };
  }>("channel.config.get");
  const login = async () => {
    await rpc("channel.auth.action", { action: "startQr" });
    await until(async () => cursors.length && (await get()).actions?.includes("logout"));
  };
  const feed = async (update: WeChatUpdates) => {
    const nextPoll = cursors.length + 1;
    updates.push(update);
    await until(() => cursors.length >= nextPoll);
  };
  return { rpc, get, login, reload, feed, qr, faults, qrRequests, qrChecks, account, vault, sent, calls, cursors, updates,
    configFile: join(home, "channels", "wechat.json"), sessionFile: join(account.dataDir, "state.enc.json") };
}

test("S-9 scopes every provider method to host and main app", async (t) => {
  const { rpc } = await fixture(t);
  for (const caller of [UI, { callerKind: "member", callerId: "member:test" }, { callerKind: "plugin", callerId: "other.plugin" }] as const) {
    for (const method of [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS]) await assert.rejects(rpc(method, {}, caller), { code: "FORBIDDEN" });
  }
  for (const caller of [MAIN, { callerKind: "host", callerId: "host" }] as const) {
    assert.equal((await rpc<{ nodeId: string }>("channel.status", {}, caller)).nodeId, "local");
  }
});

test("QR login starts polling and reload respects a manual stop", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.get()).enabled, false);
  await f.login();
  assert.equal((await f.get()).enabled, true);
  assert.deepEqual((await f.get()).bindings, [{ externalChatId: OWNER, target: { kind: "secretary" } }]);
  assert.equal(JSON.parse(await readFile(f.configFile, "utf8")).accounts[0].config.enabled, true);
  await f.rpc("channel.config.save", { enabled: false });
  const polls = f.cursors.length;
  await f.reload();
  const { actions, enabled, state } = await f.get();
  assert.deepEqual({ actions, enabled, state }, { actions: ["logout"], enabled: false, state: "stopped" });
  assert.equal(f.cursors.length, polls);
});

test("QR cancellation discards a pending login and reports an already saved login", { timeout: 6000 }, async (t) => {
  const f = await fixture(t);
  let saving!: () => void, releaseSave!: () => void;
  const saveReached = new Promise<void>(resolve => { saving = resolve; });
  const waitForCancel = new Promise<void>(resolve => { releaseSave = resolve; });
  const saveConfig = ChannelAccount.prototype.saveConfig;
  const save = t.mock.method(ChannelAccount.prototype, "saveConfig", async function(this: ChannelAccount<WeChatConfig>, ...args: Parameters<typeof saveConfig>) {
    saving();
    await waitForCancel;
    return saveConfig.apply(this, args);
  });
  const cancelQr = () => f.rpc("channel.auth.action", { action: "cancelQr" });
  try {
    await f.rpc("channel.auth.action", { action: "startQr" });
    await saveReached;
    const cancel = cancelQr();
    void cancel.catch(() => undefined);
    try {
      await until(async () => (await f.rpc<ChannelStatusResponse>("channel.status")).accounts[0].state === "stopped");
    } finally { releaseSave(); }
    await cancel;
    await f.reload();
    const canceled = await f.get();
    assert.equal(canceled.enabled, false);
    assert.deepEqual(canceled.bindings, []);
    assert.deepEqual(canceled.actions, ["startQr"]);
    assert.equal(f.cursors.length, 0);
    assert.equal(f.vault.size, 0);
    await assert.rejects(readFile(f.sessionFile), { code: "ENOENT" });
  } finally {
    releaseSave();
    save.mock.restore();
  }

  await f.login();
  await assert.rejects(cancelQr(), { code: "FAILED_PRECONDITION", message: /已完成登录.*退出登录/ });
  assert.deepEqual((await f.get()).actions, ["logout"]);
});

test("a QR polling outage retains the code for recheck until WeChat reports expiration", async (t) => {
  const f = await fixture(t);
  f.faults.qrCheck = true;
  await f.rpc("channel.auth.action", { action: "startQr" });
  const original = (await f.get()).authFlow?.qr;
  assert.ok(original);
  await until(async () => (await f.get()).authFlow?.reason === "network_error", 6000);
  const offline = await f.get();
  assert.equal(offline.state, "reconnecting");
  assert.deepEqual(offline.authFlow?.qr, original);
  assert.match(offline.lastError ?? "", /检查网络或代理.*重新检查/);
  assert.ok(offline.actions?.includes("startQr"));
  assert.doesNotMatch(offline.authFlow?.status ?? "", /过期|失效|fixture/);

  f.faults.qrCheck = false;
  f.qr.status = "expired";
  await f.rpc("channel.auth.action", { action: "startQr", params: { recheck: true } });
  await until(async () => (await f.get()).authFlow?.reason === "expired");
  const expired = await f.get();
  assert.equal(expired.authFlow?.qr, undefined);
  assert.match(expired.authFlow?.status ?? "", /二维码已失效.*获取新二维码/);
  assert.equal(f.qrRequests.length, 1);
  assert.deepEqual(new Set(f.qrChecks), new Set(["id"]));
});

test("failure to fetch a QR and failure to save a confirmed login leave distinct retry guidance", async (t) => {
  const f = await fixture(t);
  const start = () => f.rpc("channel.auth.action", { action: "startQr" });
  f.faults.qrRequest = true;
  await assert.rejects(start(), { code: "UNAVAILABLE", message: /无法获取微信二维码.*API 地址/ });
  const unavailableQr = await f.get();
  assert.equal(unavailableQr.authFlow?.reason, "fetch_failed");
  assert.equal(unavailableQr.authFlow?.qr, undefined);
  assert.deepEqual(unavailableQr.actions, ["startQr"]);

  f.faults.qrRequest = false;
  const save = t.mock.method(ChannelAccount.prototype, "saveConfig", async () => { throw new Error("fixture write error"); });
  await start();
  await until(async () => (await f.get()).authFlow?.reason === "confirmation_failed");
  const failedSave = await f.get();
  assert.match(failedSave.lastError ?? "", /微信已确认扫码.*保存登录信息失败/);
  assert.doesNotMatch(failedSave.authFlow?.status ?? "", /过期|失效|fixture/);
  assert.equal(failedSave.authFlow?.qr, undefined);
  assert.deepEqual(failedSave.actions, ["startQr"]);
  assert.equal(f.vault.size, 0);
  assert.equal(f.cursors.length, 0);
  await assert.rejects(readFile(f.sessionFile), { code: "ENOENT" });
  save.mock.restore();
  await f.login();
});

test("credentials stay in Vault and ciphertext, empty updates do not write, and -14 stops polling", async (t) => {
  const f = await fixture(t);
  f.qr.baseUrl = "http://external.invalid";
  await f.rpc("channel.auth.action", { action: "startQr" });
  await until(async () => (await f.get()).authFlow?.reason === "confirmation_failed");
  assert.match((await f.get()).lastError ?? "", /连接地址无效.*API 地址/);
  assert.equal((await f.get()).authFlow?.qr, undefined);
  assert.equal(f.vault.size, 0);
  delete f.qr.baseUrl;
  await f.login();
  await f.feed({ getUpdatesBuf: "cursor", messages: [message("first", "hello")] });
  const encrypted = await readFile(f.sessionFile, "utf8");
  const key = f.vault.get(`plugins/${PLUGIN_ID}/default:${AUTH_KEY_SECRET_KEY}`)!;
  assert.equal(f.vault.get(`plugins/${PLUGIN_ID}/default:${BOT_TOKEN_SECRET_KEY}`), BOT);
  for (const content of [encrypted, await readFile(f.configFile, "utf8"), JSON.stringify(await f.get())]) {
    assert.ok([BOT, TOKEN, key].every((secret) => !content.includes(secret)));
  }
  await f.feed({ getUpdatesBuf: "cursor" });
  assert.equal(await readFile(f.sessionFile, "utf8"), encrypted);
  const restored = new WeChatSessionStore(f.account);
  await restored.load(false);
  assert.deepEqual([restored.getUpdatesBuf, restored.contextToken(OWNER)], ["cursor", TOKEN]);
  f.vault.delete(`plugins/${PLUGIN_ID}/default:${AUTH_KEY_SECRET_KEY}`);
  const damaged = new WeChatSessionStore(f.account);
  await damaged.load(false);
  assert.ok(damaged.damaged && !damaged.current);
  const polls = f.cursors.length;
  f.updates.push({ sessionExpired: true });
  await until(async () => (await f.get()).actions?.includes("startQr"));
  assert.equal((await f.get()).authFlow?.reason, "session_expired");
  assert.match((await f.get()).authFlow?.status ?? "", /已过期.*获取新二维码/);
  assert.doesNotMatch((await f.get()).lastError ?? "", /-14/);
  assert.equal((await f.get()).state, "error");
  await delay(300);
  assert.equal(f.cursors.length, polls);
  await f.rpc("channel.auth.action", { action: "logout" });
  assert.equal(f.vault.size, 0);
  await assert.rejects(readFile(f.sessionFile), { code: "ENOENT" });
  assert.deepEqual((await f.get()).bindings.map((row) => row.externalChatId), [OWNER]);
});

test("private pairing expires or is consumed once, with no feedback or context from rejected input", async (t) => {
  const f = await fixture(t);
  await f.login();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const pair = () => f.rpc<PairingSessionState>("channel.pairing.manage", { action: "start" });
  const stale = await pair();
  now += 10 * 60_000;
  await f.feed({ messages: [message("expired", `/pair ${stale.code}`, PEER)] });
  const { code } = await pair();
  const wrong = `/pair ${code === "000000" ? "000001" : "000000"}`;
  await f.feed({ messages: [1, 2, 2].map((id) => message(String(id), wrong, PEER)) });
  assert.equal((await f.get()).pairing?.code, code);
  await f.feed({ messages: [message("3", wrong, PEER), message("4", `/pair ${code}`, PEER)] });
  const fresh = await pair();
  const valid = message("fresh", `/pair ${fresh.code}`, PEER);
  await f.feed({ messages: [{ ...valid, isGroup: true }, message("denied", "hello", PEER)] });
  assert.deepEqual([f.sent, f.calls], [[], []]);
  await assert.rejects(f.rpc("channel.sendTest", { externalChatId: PEER }), { code: "FAILED_PRECONDITION" });
  await f.feed({ messages: [valid, { ...valid, fromUserId: "other@im.wechat" }] });
  assert.deepEqual((await f.get()).pairing?.allowlist.map(row => row.senderId), [PEER]);
  assert.equal(f.sent.length, 1);
});

test("temporary bridge failure retains the cursor and delivery preserves Unicode text", async (t) => {
  const f = await fixture(t);
  await f.login();
  const input = { externalChatId: OWNER, text: `${"a".repeat(1999)}😀结束`, replyToExternalId: "x".repeat(140) + "\u0001" };
  const deliver = () => f.rpc<ChannelDeliverResponse>("channel.deliver", input, MAIN);
  await assert.rejects(deliver(), {
    code: "FAILED_PRECONDITION",
    details: { code: "WECHAT_CONTEXT_MISSING", deliveryUncertain: false },
    message: /请先在微信私聊发一条消息/,
  });
  assert.equal(f.sent.length, 0);
  await assert.rejects(f.rpc("channel.sendTest", { externalChatId: OWNER }), { code: "FAILED_PRECONDITION" });
  await f.feed({ getUpdatesBuf: "after", messages: ["seen", "duplicate", "missing", "offline"].map((id) => message(id, "hello")) });
  assert.deepEqual(f.calls, ["seen", "duplicate", "missing", "offline"]);
  assert.equal(f.cursors.at(-1), "");
  await f.feed({ getUpdatesBuf: "after", messages: [message("offline", "hello")] });
  assert.deepEqual(f.calls.slice(-2), ["offline", "offline"]);
  assert.equal(f.cursors.at(-1), "after");
  assert.equal(f.sent.length, 1);
  assert.deepEqual((await deliver()).externalMessageIds, ["out-2", "out-3"]);
  assert.deepEqual(f.sent.slice(1).map(({ clientId: _, ...part }) => part), ["a".repeat(1999), "😀结束"].map((text) =>
    ({ toUserId: OWNER, text, contextToken: TOKEN })));
});

test("iLink preserves wire error codes and parses only one text quote", async () => {
  const signal = new AbortController().signal;
  const url = "https://fixture.invalid";
  const quote = { type: 1, text_item: { text: "quote" }, ref_msg: { message_item: { type: 1, text_item: { text: "nested" } } } };
  const transport = new HttpWeChatTransport(async input => Response.json(String(input).endsWith("sendmessage")
    ? { ret: -1, errcode: 71, errmsg: "context_token invalid " + TOKEN }
    : { ret: 0, msgs: [{ from_user_id: OWNER, message_type: 1, item_list: [
      { type: 1, msg_id: "inner-id", text_item: { text: "body" }, ref_msg: { message_item: quote } }, { type: 2 },
    ] }] }));
  const { messages } = await transport.getUpdates(url, BOT, "", signal);
  assert.deepEqual(messages?.map(row => [row.externalMessageId, row.text, row.quotedText, row.hasNonText]), [["inner-id", "body", "quote", true]]);
  await assert.rejects(transport.sendMessage(url, BOT, { toUserId: OWNER, text: "body", contextToken: TOKEN, clientId: "c" }, signal),
    { details: { code: "WECHAT_CONTEXT_TOKEN_REJECTED", ret: -1, errcode: 71, deliveryUncertain: false } });
  const expired = new HttpWeChatTransport(async () => Response.json({ ret: -14 }));
  await assert.rejects(expired.sendMessage(url, BOT, { toUserId: OWNER, text: "body", contextToken: TOKEN, clientId: "c" }, signal), {
    details: { code: "WECHAT_SESSION_EXPIRED", ret: -14, errcode: undefined, deliveryUncertain: false },
    message: /^(?!.*-14).*微信登录已过期.*获取新二维码/,
  });
});

test("iLink preserves both inbound AES key formats and uploads encrypted media before sendmessage", async () => {
  const image = Buffer.from("89504e470d0a1a0a", "hex"), audio = Buffer.from("#!SILK_V3audio"), file = Buffer.from("%PDF- file");
  const key = Buffer.alloc(16, 17), base = "https://ilinkai.weixin.qq.com";
  const encrypt = (data: Buffer) => {
    const cipher = createCipheriv("aes-128-ecb", key, null);
    return Buffer.concat([cipher.update(data), cipher.final()]);
  };
  const payloads = { image, audio, file };
  const downloads: string[] = [];
  const uploads = new Map<string, { key: Buffer; type: number; uploaded?: Buffer }>();
  const outgoing: { type: number; body: Record<string, unknown> }[] = [];
  const transport = new HttpWeChatTransport(async (value, init) => {
    const url = new URL(value);
    if (url.hostname.endsWith(".cdn.weixin.qq.com")) {
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      if (url.pathname.endsWith("/download")) {
        const param = url.searchParams.get("encrypted_query_param")!;
        downloads.push(param);
        if (param === "plain") return new Response(image);
        const data = payloads[param as keyof typeof payloads];
        return data ? new Response(encrypt(data)) : new Response(null, { status: 404 });
      }
      const filekey = url.searchParams.get("filekey")!, upload = uploads.get(filekey)!;
      const decipher = createDecipheriv("aes-128-ecb", upload.key, null);
      upload.uploaded = Buffer.concat([decipher.update(init!.body as Buffer), decipher.final()]);
      return new Response(null, { headers: { "x-encrypted-param": "saved-" + filekey } });
    }
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + BOT);
    if (url.pathname.endsWith("/getupdates")) {
      const medium = (param: string, aes_key?: string) => ({ encrypt_query_param: param, aes_key });
      return Response.json({ ret: 0, msgs: [{ message_type: 1, message_id: "wire-media", from_user_id: "owner@im.wechat",
        item_list: [
          { type: 2, image_item: { aeskey: key.toString("hex"), media: medium("image") } },
          { type: 3, voice_item: { text: "spoken", playtime: 2500, media: medium("audio", key.toString("base64")) } },
          { type: 4, file_item: { file_name: "name.pdf", len: String(file.length), media: medium("file", Buffer.from(key.toString("hex")).toString("base64")) } },
          { type: 3, voice_item: { text: "fallback transcript", media: medium("missing", key.toString("base64")) } },
          { type: 2, image_item: { aeskey: "", file_name: "plain.png", media: medium("plain", "") } },
          { type: 2, image_item: { aeskey: "invalid", file_name: "invalid-hex.png", media: medium("invalid-hex", key.toString("base64")) } },
          { type: 2, image_item: { file_name: "invalid-base64.png", media: medium("invalid-base64", key.toString("base64") + "!") } },
          { type: 5, video_item: {} },
        ],
      }] });
    }
    const body = JSON.parse(String(init?.body));
    if (url.pathname.endsWith("/getuploadurl")) {
      uploads.set(body.filekey, { key: Buffer.from(body.aeskey, "hex"), type: body.media_type });
      return Response.json({ upload_param: "signed-upload" });
    }
    const item = body.msg.item_list[0];
    assert.equal(body.msg.context_token, TOKEN);
    outgoing.push({ type: item.type, body: item.image_item ?? item.file_item });
    return Response.json({ msg_id: "sent-" + outgoing.length });
  });
  const signal = new AbortController().signal;
  const update = await transport.getUpdates(base, BOT, "", signal);
  assert.equal(update.messages?.[0].hasUnsupportedMedia, true);
  const media = await collectInboundMedia(update.messages?.[0].media ?? [], signal);
  assert.deepEqual(media.attachments.slice(0, 3).map(attachment => attachment.dataBase64), Object.values(payloads).map(data => data.toString("base64")));
  assert.equal(media.attachments[1].durationSec, 2.5);
  assert.equal(media.attachments[3].transcript, "fallback transcript");
  assert.equal(media.attachments[3].dataBase64, undefined);
  assert.equal(media.attachments[4].kind, "image");
  assert.equal(media.attachments[4].dataBase64, image.toString("base64"));
  assert.deepEqual(downloads, ["image", "audio", "file", "missing", "plain"]);
  assert.match(media.notices.join("\n"), /invalid-hex\.png[\s\S]*invalid-base64\.png/);
  for (const attachment of media.attachments.slice(0, 3)) {
    await transport.sendMessage(base, BOT, { toUserId: "owner@im.wechat", contextToken: TOKEN, clientId: "id", text: "", attachment }, signal);
  }
  assert.deepEqual([...uploads.values()].map(({ type, uploaded }) => [type, uploaded]), [[1, image], [3, audio], [3, file]]);
  assert.deepEqual(outgoing.map(item => item.type), [2, 4, 4]);
  assert.equal(outgoing[2].body.file_name, "name.pdf");
  assert.equal(outgoing[2].body.len, String(file.length));
});
