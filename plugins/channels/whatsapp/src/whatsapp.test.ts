import { ChannelVault } from "@shiko-ai/channel-shared";
import { until } from "@shiko-ai/channel-shared/testing";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { strict as assert } from "node:assert";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CHANNEL_MANAGER_METHODS, type ChannelBridgeInboundInput, type ChannelConfigGetResponse, CHANNEL_PROVIDER_METHODS, alreadyExists, failedPrecondition, unavailable, type PluginContext, type RpcCallContext } from "@vortex-of-ai/ai-law-contracts";
import { WhatsAppAuthStore } from "./auth-store.js";
import { BaileysTransport, qrMatrix } from "./baileys-transport.js";
import { WhatsAppConnection } from "./connection.js";
import { AUTH_KEY_SECRET_NAME, MAIN_APP_PLUGIN_ID, PLUGIN_ID } from "./contract.js";
import { createWhatsAppPlugin } from "./index.js";
import type { DisconnectDetail, DisconnectReason, WhatsAppEvents, WhatsAppTransport } from "./transport.js";
import type { PairingSessionState } from "./types.js";

const UI: RpcCallContext = { callerKind: "ui", callerId: PLUGIN_ID };
const MAIN: RpcCallContext = { callerKind: "plugin", callerId: MAIN_APP_PLUGIN_ID };
const SELF = "15550100001@s.whatsapp.net";
const PEER = "15550100002@s.whatsapp.net";
const OTHER = "15550100003@s.whatsapp.net";
const MARKER = "fixture-auth-buffer";
const creds = () => ({ registered: true, me: { id: SELF }, material: new Uint8Array(Buffer.from(MARKER)) });

async function fixture(t: TestContext, opened = (events: WhatsAppEvents) => events.onConnected(SELF), transportOverride?: WhatsAppTransport) {
  const home = await mkdtemp(join(tmpdir(), "shiko-wa-")), dataDir = join(home, "private");
  const accountDir = join(dataDir, "accounts", "default"), authDir = join(accountDir, "auth");
  const sent: Array<{ jid: string; text: string; replyTo?: string }> = [], inbound: string[] = [], warnings: string[] = [], emitted: string[] = [];
  const vault = new Map<string, string>(), inboundRows: ChannelBridgeInboundInput[] = [];
  let inboundError: Error | undefined, hooks!: WhatsAppEvents, onSend: ((id: string, signal: AbortSignal) => Promise<void>) | undefined;
  const transport: WhatsAppTransport = {
    async connect(store, events, signal) {
      hooks = events;
      const state = await store.loadState(creds, signal);
      await state.saveCreds(); await state.setKeys({ session: { "test/session": Buffer.from(MARKER) } });
      opened(hooks);
      return {
        requestPairingCode: async () => "ABCDEFGH", close: async () => {}, logout: async () => {},
        async sendText(jid, text, replyTo, options) {
          const id = "out-" + (sent.length + 1);
          options?.onMessageId(id); sent.push({ jid, text, replyTo }); await onSend?.(id, options!.signal); return id;
        },
        async sendMedia() { throw new Error('unexpected media call'); },
      };
    },
  };
  const context: PluginContext = {
    homeDir: home, dataDir, configDir: dataDir, cacheDir: dataDir, pluginId: PLUGIN_ID,
    logger: { ...console, warn: (msg) => warnings.push(msg) },
    host: {
      async callCapability<T>(capability: string, method: string, params: Record<string, unknown> = {}, options?: { pluginId?: string }): Promise<T> {
        if (capability === "shiko.core") {
          assert.equal(options?.pluginId, "vortex.core");
          const key = String(params.key);
          if (method === "secrets.status") return (params.keys as string[]).map(k => ({ key: k, configured: vault.has(k) })) as T;
          if (method === "secrets.set") { vault.set(key, String(params.value)); return true as T; }
          if (method === "secrets.delete") { vault.delete(key); return true as T; }
          assert.equal(method, "secrets.readOwn");
          if (!vault.has(key)) throw failedPrecondition("Credential missing");
          return vault.get(key) as T;
        }
        assert.deepEqual([options?.pluginId, method], [MAIN_APP_PLUGIN_ID, "channelBridge.inbound"]);
        inbound.push(String(params.externalMessageId));
        inboundRows.push(params as unknown as ChannelBridgeInboundInput);
        if (inboundError) throw inboundError;
        return { accepted: true } as T;
      },
      listCapabilityProviders: (name) => name === "channel.bridge" ? [{ pluginId: MAIN_APP_PLUGIN_ID, capability: { name, version: 1 } }] : [],
      listCapabilities: () => [], onEvent: () => () => undefined, emitEvent: (topic) => emitted.push(topic),
    },
  };
  const instance = await createWhatsAppPlugin({ transport: transportOverride ?? transport }).activate(context);
  t.after(async () => { await instance.dispose?.(); await rm(home, { recursive: true, force: true }); });
  const call = async <T>(method: string, params: Record<string, unknown> = {}, caller = MAIN) => await instance.methods![method](params, caller) as T;
  await call("channel.accounts.create", { accountId: "default" });
  const account = { dataDir: accountDir, vault: new ChannelVault(context, "default") };
  const get = () => call<ChannelConfigGetResponse>("channel.config.get");
  const assertConnected = async () => {
    for (let i = 0; i < 500 && (await get()).state !== "connected"; i += 1) await delay(10);
    const { enabled, state, bindings } = await get();
    assert.deepEqual([enabled, state, bindings], [true, "connected", [{ externalChatId: SELF, target: { kind: "secretary" } }]]);
  };
  return {
    call, get, assertConnected, account, authDir, sent, inbound, inboundRows, warnings, emitted, configFile: join(home, "channels", "whatsapp.json"),
    link: () => call("channel.auth.action", { action: "startQr" }).then(assertConnected),
    get vaultKey() { return vault.get(`plugins/${PLUGIN_ID}/default:${AUTH_KEY_SECRET_NAME}`); },
    receive: (jid: string, messageId: string, text: string, fromMe = false) => hooks.onMessage({ chatJid: jid, senderJid: jid, messageId, text, fromMe }),
    failInbound: (error: Error) => { inboundError = error; }, sendHook: (fn?: typeof onSend) => { onSend = fn; },
  };
}

test("provider RPCs allow the host and main app", async (t) => {
  const f = await fixture(t);
  for (const caller of [UI, { callerKind: "member", callerId: "member:fixture" }, { callerKind: "plugin", callerId: "other.plugin" }] as const)
    for (const method of [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS])
      await assert.rejects(f.call(method, {}, caller), { code: "FORBIDDEN" });
  assert.deepEqual((await f.call<ChannelConfigGetResponse>("channel.config.get", {}, { callerKind: "host", callerId: "host" })).actions, ["startQr", "startCode"]);
});
test("pairing code survives restart and a temporary connection respects manual stop", async (t) => {
  let first!: WhatsAppEvents;
  const f = await fixture(t, (events) => { if (first) events.onConnected(SELF); else first = events; });
  await f.call("channel.auth.action", { action: "startCode", params: { phoneNumber: "15550100001" } });
  assert.equal((await f.get()).authFlow?.pairingCode, "ABCDEFGH");
  first.onDisconnected("restart"); first.onConnected(SELF);
  assert.equal((await f.get()).enabled, false);
  await f.assertConnected();
  assert.equal((await f.get()).authFlow?.pairingCode, undefined);
  await f.call("channel.config.save", { enabled: false });
  await f.call("channel.bindings.set", { bindings: [] });
  await f.call("channel.sendTest", { externalChatId: SELF });
  const { enabled, state } = await f.get();
  assert.deepEqual([enabled, state], [false, "stopped"]);
  await f.call("channel.config.save", { enabled: true });
  await f.assertConnected();
  await f.receive(SELF, "after-reconnect", "hello", true);
  assert.deepEqual(f.inbound, ["after-reconnect"]);
});
test("Vault wraps credentials and Signal keys in private ciphertext cleared by logout", async (t) => {
  const f = await fixture(t); await f.link(); const key = f.vaultKey!;
  assert.equal((await stat(f.authDir)).mode & 0o777, 0o700);
  for (const name of await readdir(f.authDir)) {
    const file = join(f.authDir, name), raw = await readFile(file, "utf8");
    assert.equal((await stat(file)).mode & 0o777, 0o600); assert.ok(!raw.includes(MARKER) && !raw.includes(key));
  }
  const config = await readFile(f.configFile, "utf8");
  assert.equal(JSON.parse(config).accounts[0].config.enabled, true); assert.ok(!config.includes(MARKER) && !config.includes(key));
  const restored = await new WhatsAppAuthStore(f.account).loadState(creds, new AbortController().signal);
  assert.deepEqual([Buffer.from(restored.creds.material).toString(), (await restored.getKeys<Buffer>("session", ["test/session"]))["test/session"].toString()], [MARKER, MARKER]);
  await f.call("channel.auth.action", { action: "logout" });
  assert.deepEqual([(await f.get()).actions, f.vaultKey], [["startQr", "startCode"], undefined]);
  await assert.rejects(stat(f.authDir), { code: "ENOENT" });
});
test("only one fresh private pairing succeeds and Self-Chat discards outbound echoes", async (t) => {
  const f = await fixture(t); await f.link();
  const pair = () => f.call<PairingSessionState>("channel.pairing.manage", { action: "start" });
  const { code } = await pair(), wrong = "/pair " + (code === "000000" ? "000001" : "000000");
  await f.receive(PEER, "wrong-one", wrong); await f.receive(PEER, "wrong-two", wrong); await f.receive(PEER, "wrong-two", wrong);
  assert.equal((await f.get()).pairing?.code, code);
  const events = f.emitted.length;
  await f.receive(PEER, "wrong-three", wrong); await f.receive(PEER, "expired", "/pair " + code);
  assert.equal((await f.get()).pairing?.code, undefined);
  assert.ok(f.emitted.slice(events).includes(PLUGIN_ID + ".state.changed"));
  const fresh = "/pair " + (await pair()).code;
  await f.receive("15550123456@g.us", "group", fresh); await f.receive(PEER, "valid", fresh); await f.receive(OTHER, "reuse", fresh);
  assert.deepEqual((await f.get()).pairing?.allowlist.map(({ senderId }) => senderId), [PEER]);
  await f.receive(SELF, "self-chat", "from phone", true);
  f.sendHook((id) => f.receive(SELF, id, "plugin echo", true));
  await f.call("channel.deliver", { externalChatId: SELF, text: "reply" }, MAIN);
  assert.deepEqual(f.inbound, ["self-chat"]);
});
test("segmented delivery preserves accepted IDs, rejects on stop and treats duplicate inbound as success", async (t) => {
  const f = await fixture(t); await f.link();
  const first = "a".repeat(3999), second = "😀suffix", input = { externalChatId: SELF, text: first + second, replyToExternalId: "source" };
  f.sendHook(async (id) => { if (id === "out-2") throw unavailable("WhatsApp 服务端拒绝发送消息。"); });
  await assert.rejects(f.call("channel.deliver", input, MAIN), { code: "UNAVAILABLE", details: { deliveredExternalMessageIds: ["out-1"] } });
  assert.deepEqual(f.sent, [first, second].map((text) => ({ jid: SELF, text, replyTo: "source" })));
  f.failInbound(alreadyExists("Already routed"));
  await f.receive(SELF, "duplicate", "already delivered", true);
  assert.deepEqual([f.inbound, f.sent.length, f.warnings.length], [["duplicate"], 2, 0]);
  const started = new Promise<AbortSignal>((resolve) => { f.sendHook((_id, signal) => { resolve(signal); return new Promise<void>(() => {}); }); });
  const pending = assert.rejects(f.call("channel.deliver", { ...input, text: "in flight" }, MAIN), { code: "FAILED_PRECONDITION" });
  const signal = await started; await f.call("channel.config.save", { enabled: false }); await pending;
  assert.deepEqual([signal.aborted, (await f.get()).state], [true, "stopped"]);
});
test("BaileysTransport caches WA Web version with fallback, and link(qr) awaits QR or surfaces 405/timeout", { timeout: 2_000 }, async (t) => {
  const f = await fixture(t), store = new WhatsAppAuthStore(f.account);
  const seen: unknown[] = [], disconnects: Array<[DisconnectReason, DisconnectDetail | undefined]> = [];
  let onUpdate: ((u: Record<string, unknown>) => void) | undefined, calls = 0;
  const createSocket = ((cfg: { version?: unknown }) => { seen.push(cfg.version); return {
    ws: { on() {} }, ev: { on(ev: string, fn: (u: Record<string, unknown>) => void) { if (ev === "connection.update") onUpdate = fn; } }, end: async () => undefined,
  }; }) as never;
  const evs: WhatsAppEvents = { onQr() {}, onConnected() {}, onMessage: async () => undefined, onDisconnected: (r, d) => disconnects.push([r, d]) };
  const tr = new BaileysTransport(() => undefined, {
    fetch: async () => { calls += 1; return new Response('self.__sw={"client_revision":1049888777}'); }, versionCacheTtlMs: 60_000, createSocket,
  });
  const s1 = await tr.connect(store, evs, new AbortController().signal), s2 = await tr.connect(store, evs, new AbortController().signal);
  assert.deepEqual([calls, seen], [1, [[2, 3000, 1049888777], [2, 3000, 1049888777]]]);
  onUpdate?.({ connection: "close", lastDisconnect: { error: { output: { statusCode: 405 }, message: "Connection Failure" } } });
  await delay(5);
  assert.deepEqual(disconnects, [["lost", { statusCode: 405, message: "Connection Failure" }]]);
  const s3 = await tr.connect(store, evs, new AbortController().signal);
  assert.equal(calls, 2); await Promise.all([s1.close(), s2.close(), s3.close()]);
  for (const opts of [
    { fetch: async () => new Response("err", { status: 503 }) }, { fetch: async () => { throw new Error("net"); } },
    { fetch: async () => new Response("bad") },
    { fetch: () => new Promise(() => {}), versionTimeoutMs: 25 },
  ] as Array<ConstructorParameters<typeof BaileysTransport>[1]>) {
    seen.length = 0;
    const connecting = new BaileysTransport(() => undefined, { ...opts, createSocket }).connect(store, evs, new AbortController().signal);
    const [s] = await Promise.all([connecting, opts?.versionTimeoutMs && delay(opts.versionTimeoutMs + 10)]);
    assert.deepEqual(seen, [undefined]); await s.close();
  }
  let ready!: (events: WhatsAppEvents) => void;
  const opened = new Promise<WhatsAppEvents>((resolve) => { ready = resolve; });
  const fQr = await fixture(t, ready);
  let settled = false, closed = 0;
  const pending = fQr.call("channel.auth.action", { action: "startQr" }).then(() => { settled = true; });
  const hooks = await opened;
  await delay(0);
  assert.deepEqual([settled, (await fQr.get()).state], [false, "connecting"]);
  hooks.onQr("qr-1", qrMatrix("qr-1")); await pending;
  const qrStatus = await fQr.get();
  assert.equal(qrStatus.state, "connecting");
  assert.deepEqual(qrStatus.authFlow?.qr, qrMatrix("qr-1"));
  for (const [reason, code, state, expected] of [
    ["lost", 405, "error", /暂时连不上 WhatsApp/],
    ["loggedOut", 401, "stopped", /WhatsApp 设备关联已失效/],
    ["invalidAuth", 401, "stopped", /WhatsApp 设备关联已失效/],
  ] as const) {
    const failed = await fixture(t, ev => setImmediate(() => ev.onDisconnected(reason, { statusCode: code, message: "Connection Failure" })));
    await assert.rejects(failed.call("channel.auth.action", { action: "startQr" }), expected);
    const status = await failed.get();
    assert.deepEqual([status.state, expected.test(status.lastError ?? ""), !status.lastError?.includes(String(code))], [state, true, true]);
  }
  for (const stallConnect of [true, false]) {
    const conn = new WhatsAppConnection({ async connect(_store, _events, signal) {
      if (stallConnect) await delay(120, undefined, { signal });
      const close = async () => { closed += 1; await new Promise<void>(() => {}); };
      return { requestPairingCode: async () => "", sendText: async () => "", sendMedia: async () => "", logout: async () => undefined, close };
    } }, store, { enabled: () => false, changed() {}, connected: async () => undefined, message: async () => undefined }, 40);
    t.after(() => conn.dispose());
    await Promise.all([assert.rejects(conn.link({ kind: "qr" }), /超时/), delay(60)]);
    assert.deepEqual([conn.state, closed, /超时/.test(conn.lastError ?? "")], ["error", stallConnect ? 0 : 1, true]);
  }
});

test("Baileys loads authorized media lazily, sends image/audio/document and waits for each server ACK", async t => {
  const ev = new EventEmitter(), ws = new EventEmitter();
  const sent: { id: string; content: Record<string, unknown>; mediaUploadTimeoutMs: number }[] = [], loaded: string[] = [];
  const stalled = new Readable({ read() {} }), late = new Readable({ read() {} });
  let resolveLate!: (stream: Readable) => void;
  const lateDownload = new Promise<Readable>(resolve => { resolveLate = resolve; });
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => timeout(ms === 20_000 ? 40 : ms));
  const files = { photo: Buffer.from("89504e470d0a1a0a", "hex"), voice: Buffer.from("OggS audio"), doc: Buffer.from("%PDF- file") };
  const transport = new BaileysTransport(() => undefined, {
    fetch: async () => new Response(null, { status: 503 }),
    createSocket: (() => {
      setImmediate(() => ev.emit("connection.update", { connection: "open" }));
      return { ev, ws, user: { id: SELF }, async end() {},
        async sendMessage(_jid: string, content: Record<string, unknown>,
          { messageId, mediaUploadTimeoutMs }: { messageId: string; mediaUploadTimeoutMs: number }) {
          sent.push({ id: messageId, content, mediaUploadTimeoutMs });
          return { key: { id: messageId } };
        },
      };
    }) as never,
    async downloadMedia(wire, opts) {
      assert.equal(opts.options?.redirect, "error");
      const id = wire.key.id!;
      loaded.push(id);
      if (id === "never") return lateDownload;
      if (id === "stalled") return stalled;
      return Readable.from([files[id as keyof typeof files]]);
    },
  });
  const f = await fixture(t, undefined, transport);
  await f.link();
  const msg = (id: string, media: object, jid = SELF) => ({ key: { id, remoteJid: jid, fromMe: jid === SELF }, message: media });
  const cdn = "https://mmg.whatsapp.net/media";
  ev.emit("messages.upsert", { type: "notify", messages: [
    msg("unbound", { imageMessage: { url: cdn } }, OTHER),
    msg("photo", { imageMessage: { url: cdn, caption: "photo caption", width: 10, height: 20, fileLength: files.photo.length } }),
    msg("voice", { audioMessage: { url: cdn, ptt: true, seconds: 3 } }),
    msg("doc", { documentWithCaptionMessage: { message: { documentMessage: { url: cdn, caption: "doc caption", fileName: "report.pdf" } } } }),
    msg("large", { documentMessage: { url: cdn, fileName: "large.pdf", fileLength: 11 * 1024 ** 2 } }),
    msg("never", { documentMessage: { url: cdn, fileName: "never.pdf" } }),
    msg("stalled", { documentMessage: { url: cdn, fileName: "stalled.pdf" } }),
    msg("after", { conversation: "still receiving" }),
  ] });
  await until(() => f.inboundRows.length === 7);
  assert.deepEqual(loaded, ["photo", "voice", "doc", "never", "stalled"]);
  assert.match(f.inboundRows[4].text, /never.pdf.*无法下载/);
  assert.match(f.inboundRows[5].text, /stalled.pdf.*无法下载/);
  assert.equal(f.inboundRows[6].text, "still receiving");
  assert.ok(stalled.destroyed);

  resolveLate(late);
  await until(() => late.destroyed);
  assert.equal(f.inboundRows[0].text, "photo caption");
  assert.equal(f.inboundRows[1].attachments?.[0].durationSec, 3);
  assert.equal(f.inboundRows[2].text, "doc caption");
  assert.match(f.inboundRows[3].text, /large\.pdf.*超过/);
  const attachments = f.inboundRows.slice(0, 3).map(row => row.attachments![0]);
  const sending = f.call<{ externalMessageIds: string[] }>("channel.deliver", { externalChatId: SELF, text: "reply",
    replyToExternalId: "photo", attachments });
  for (let index = 0; index < attachments.length; index++) {
    await until(() => sent.length > index);
    assert.equal(sent.length, index + 1);
    ev.emit("messages.upsert", { type: "notify", messages: [msg(sent[index].id, { conversation: "echo" })] });
    ws.emit("CB:ack,class:message", { attrs: { id: sent[index].id } });
  }
  assert.deepEqual((await sending).externalMessageIds, sent.map(item => item.id));
  assert.deepEqual(sent.map(item => item.content.image ?? item.content.audio ?? item.content.document), Object.values(files));
  assert.ok(sent.every(item => item.mediaUploadTimeoutMs > 0));
  assert.equal(sent[0].content.caption, "reply");
  assert.equal(sent[1].content.ptt, false);
  assert.equal(sent[2].content.fileName, "report.pdf");
  assert.equal(f.inboundRows.length, 7);
});
