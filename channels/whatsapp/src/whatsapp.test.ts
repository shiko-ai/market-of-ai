import { ChannelVault } from "@shiko-ai/channel-shared";
import { strict as assert } from "node:assert";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CHANNEL_MANAGER_METHODS, type ChannelConfigGetResponse, CHANNEL_PROVIDER_METHODS, alreadyExists, failedPrecondition, unavailable, type PluginContext, type RpcCallContext } from "@vortex-of-ai/ai-law-contracts";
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

async function fixture(t: TestContext, opened = (events: WhatsAppEvents) => events.onConnected(SELF)) {
  const home = await mkdtemp(join(tmpdir(), "shiko-wa-"));
  const dataDir = join(home, "private"), accountDir = join(dataDir, "accounts", "default"), authDir = join(accountDir, "auth");
  const sent: Array<{ jid: string; text: string; replyTo?: string }> = [];
  const inbound: string[] = [], warnings: string[] = [], emitted: string[] = [];
  const vault = new Map<string, string>();
  let inboundError: Error | undefined;
  let hooks!: WhatsAppEvents;
  let onSend: ((id: string, signal: AbortSignal) => Promise<void>) | undefined;
  const transport: WhatsAppTransport = {
    async connect(store, events, signal) {
      hooks = events;
      const state = await store.loadState(creds, signal);
      await state.saveCreds();
      await state.setKeys({ session: { "test/session": Buffer.from(MARKER) } });
      opened(hooks);
      return {
        async requestPairingCode() { return "ABCDEFGH"; },
        async sendText(jid, text, replyTo, options) {
          const id = "out-" + (sent.length + 1);
          options?.onMessageId(id);
          sent.push({ jid, text, replyTo });
          await onSend?.(id, options!.signal);
          return id;
        },
        async close() {},
        async logout() {},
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
          if (method === "secrets.status") return (params.keys as string[]).map(key => ({ key, configured: vault.has(key) })) as T;
          if (method === "secrets.set") { vault.set(key, String(params.value)); return true as T; }
          if (method === "secrets.delete") { vault.delete(key); return true as T; }
          assert.equal(method, "secrets.readOwn");
          if (!vault.has(key)) throw failedPrecondition("Credential missing");
          return vault.get(key) as T;
        }
        assert.equal(options?.pluginId, MAIN_APP_PLUGIN_ID);
        assert.equal(method, "channelBridge.inbound");
        inbound.push(String(params.externalMessageId));
        if (inboundError) throw inboundError;
        return { accepted: true } as T;
      },
      listCapabilityProviders: (name) =>
        name === "channel.bridge" ? [{ pluginId: MAIN_APP_PLUGIN_ID, capability: { name, version: 1 } }] : [],
      listCapabilities: () => [],
      onEvent: () => () => undefined,
      emitEvent: (topic) => emitted.push(topic),
    },
  };
  const instance = await createWhatsAppPlugin({ transport }).activate(context);
  t.after(async () => { await instance.dispose?.(); await rm(home, { recursive: true, force: true }); });
  const call = async <T>(method: string, params: Record<string, unknown> = {}, caller = MAIN) =>
    await instance.methods![method](params, caller) as T;
  await call("channel.accounts.create", { accountId: "default" });
  const account = { dataDir: accountDir, vault: new ChannelVault(context, "default") };
  const get = () => call<ChannelConfigGetResponse>("channel.config.get");
  const assertConnected = async () => {
    for (let i = 0; i < 500 && (await get()).state !== "connected"; i += 1) await delay(10);
    const { enabled, state, bindings } = await get();
    assert.deepEqual([enabled, state], [true, "connected"]);
    assert.deepEqual(bindings, [{ externalChatId: SELF, target: { kind: "secretary" } }]);
  };
  const link = () => call("channel.auth.action", { action: "startQr" }).then(assertConnected);
  return {
    call, get, link, assertConnected, account, authDir, sent, inbound, warnings, emitted,
    configFile: join(home, "channels", "whatsapp.json"),
    get vaultKey() { return vault.get(`plugins/${PLUGIN_ID}/default:${AUTH_KEY_SECRET_NAME}`); },
    receive: (jid: string, messageId: string, text: string, fromMe = false) => hooks.onMessage({ chatJid: jid, senderJid: jid, messageId, text, fromMe }),
    failInbound: (error: Error) => { inboundError = error; },
    sendHook: (fn?: typeof onSend) => { onSend = fn; },
  };
}

test("provider RPCs allow the host and main app", async (t) => {
  const f = await fixture(t);
  for (const caller of [UI, { callerKind: "member", callerId: "member:fixture" }, { callerKind: "plugin", callerId: "other.plugin" }] as const) {
    for (const method of [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS]) {
      await assert.rejects(f.call(method, {}, caller), { code: "FORBIDDEN" });
    }
  }
  assert.deepEqual((await f.call<ChannelConfigGetResponse>("channel.config.get", {}, { callerKind: "host", callerId: "host" })).actions,
    ["startQr", "startCode"]);
});

test("pairing code survives restart and a temporary connection respects manual stop", async (t) => {
  let first!: WhatsAppEvents;
  const f = await fixture(t, (events) => {
    if (first) events.onConnected(SELF);
    else first = events;
  });
  await f.call("channel.auth.action", { action: "startCode", params: { phoneNumber: "15550100001" } });
  assert.equal((await f.get()).authFlow?.pairingCode, "ABCDEFGH");
  first.onDisconnected("restart");
  first.onConnected(SELF);
  assert.equal((await f.get()).enabled, false);
  await f.assertConnected();
  assert.equal((await f.get()).authFlow?.pairingCode, undefined);
  await f.call("channel.config.save", { enabled: false });
  await f.call("channel.sendTest", { externalChatId: SELF });
  const { enabled, state } = await f.get();
  assert.deepEqual([enabled, state], [false, "stopped"]);
});

test("Vault wraps credentials and Signal keys in private ciphertext cleared by logout", async (t) => {
  const f = await fixture(t);
  await f.link();
  const key = f.vaultKey!;
  assert.equal((await stat(f.authDir)).mode & 0o777, 0o700);
  for (const name of await readdir(f.authDir)) {
    const file = join(f.authDir, name);
    const raw = await readFile(file, "utf8");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.ok(!raw.includes(MARKER) && !raw.includes(key));
  }
  const config = await readFile(f.configFile, "utf8");
  assert.equal(JSON.parse(config).accounts[0].config.enabled, true);
  assert.ok(!config.includes(MARKER) && !config.includes(key));
  const restored = await new WhatsAppAuthStore(f.account).loadState(creds, new AbortController().signal);
  assert.equal(Buffer.from(restored.creds.material).toString(), MARKER);
  assert.equal((await restored.getKeys<Buffer>("session", ["test/session"]))["test/session"].toString(), MARKER);
  await f.call("channel.auth.action", { action: "logout" });
  assert.deepEqual((await f.get()).actions, ["startQr", "startCode"]);
  assert.equal(f.vaultKey, undefined);
  await assert.rejects(stat(f.authDir), { code: "ENOENT" });
});

test("only one fresh private pairing succeeds and Self-Chat discards outbound echoes", async (t) => {
  const f = await fixture(t);
  await f.link();
  const pair = () => f.call<PairingSessionState>("channel.pairing.manage", { action: "start" });
  const { code } = await pair();
  const wrong = "/pair " + (code === "000000" ? "000001" : "000000");
  await f.receive(PEER, "wrong-one", wrong);
  await f.receive(PEER, "wrong-two", wrong);
  await f.receive(PEER, "wrong-two", wrong);
  assert.equal((await f.get()).pairing?.code, code);
  const events = f.emitted.length;
  await f.receive(PEER, "wrong-three", wrong);
  await f.receive(PEER, "expired", "/pair " + code);
  assert.equal((await f.get()).pairing?.code, undefined);
  assert.ok(f.emitted.slice(events).includes(PLUGIN_ID + ".state.changed"));
  const fresh = "/pair " + (await pair()).code;
  await f.receive("15550123456@g.us", "group", fresh);
  await f.receive(PEER, "valid", fresh);
  await f.receive(OTHER, "reuse", fresh);
  assert.deepEqual((await f.get()).pairing?.allowlist.map(({ senderId }) => senderId), [PEER]);
  await f.receive(SELF, "self-chat", "from phone", true);
  f.sendHook((id) => f.receive(SELF, id, "plugin echo", true));
  await f.call("channel.deliver", { externalChatId: SELF, text: "reply" }, MAIN);
  assert.deepEqual(f.inbound, ["self-chat"]);
});

test("segmented delivery preserves accepted IDs, rejects on stop and treats duplicate inbound as success", async (t) => {
  const f = await fixture(t);
  await f.link();
  const first = "a".repeat(3999), second = "😀suffix";
  const input = { externalChatId: SELF, text: first + second, replyToExternalId: "source" };
  f.sendHook(async (id) => { if (id === "out-2") throw unavailable("WhatsApp 服务端拒绝发送消息。"); });
  await assert.rejects(f.call("channel.deliver", input, MAIN), {
    code: "UNAVAILABLE", details: { deliveredExternalMessageIds: ["out-1"] },
  });
  assert.deepEqual(f.sent, [first, second].map((text) => ({ jid: SELF, text, replyTo: "source" })));
  f.failInbound(alreadyExists("Already routed"));
  await f.receive(SELF, "duplicate", "already delivered", true);
  assert.deepEqual(f.inbound, ["duplicate"]);
  assert.equal(f.sent.length, 2);
  assert.equal(f.warnings.length, 0);

  const started = new Promise<AbortSignal>((resolve) => {
    f.sendHook((_id, signal) => { resolve(signal); return new Promise<void>(() => {}); });
  });
  const pending = assert.rejects(f.call("channel.deliver", { ...input, text: "in flight" }, MAIN), { code: "FAILED_PRECONDITION" });
  const signal = await started;
  await f.call("channel.config.save", { enabled: false });
  await pending;
  assert.equal(signal.aborted, true);
  assert.equal((await f.get()).state, "stopped");
});

test("BaileysTransport fetches and caches WA Web client_revision with fallback and 405 detail", async (t) => {
  const f = await fixture(t);
  const store = new WhatsAppAuthStore(f.account);
  const seenVersions: Array<unknown> = [];
  const disconnects: Array<[DisconnectReason, DisconnectDetail | undefined]> = [];
  let onUpdate: ((u: Record<string, unknown>) => void) | undefined;
  const createSocket = ((cfg: { version?: unknown }) => {
    seenVersions.push(cfg.version);
    return { ws: { on() {} }, ev: { on(ev: string, fn: (u: Record<string, unknown>) => void) { if (ev === "connection.update") onUpdate = fn; } },
      end: async () => undefined };
  }) as never;
  const noopEvents: WhatsAppEvents = {
    onQr() {}, onConnected() {}, onMessage: async () => undefined,
    onDisconnected: (r, d) => disconnects.push([r, d]),
  };
  let calls = 0;
  const transport = new BaileysTransport(() => undefined, {
    fetch: async () => { calls += 1; return new Response('self.__sw={"client_revision":1049888777}'); },
    versionCacheTtlMs: 60_000, createSocket,
  });
  const s1 = await transport.connect(store, noopEvents, new AbortController().signal);
  const s2 = await transport.connect(store, noopEvents, new AbortController().signal);
  assert.deepEqual([calls, seenVersions], [1, [[2, 3000, 1049888777], [2, 3000, 1049888777]]]);
  onUpdate?.({ connection: "close", lastDisconnect: { error: { output: { statusCode: 405 }, message: "Connection Failure" } } });
  await delay(5);
  assert.deepEqual(disconnects, [["lost", { statusCode: 405, message: "Connection Failure" }]]);
  const s3 = await transport.connect(store, noopEvents, new AbortController().signal);
  assert.equal(calls, 2);
  await Promise.all([s1.close(), s2.close(), s3.close()]);

  const fallbacks: Array<ConstructorParameters<typeof BaileysTransport>[1]> = [
    { fetch: async () => new Response("error", { status: 503 }) },
    { fetch: async () => { throw new Error("network down"); } },
    { fetch: async () => new Response("no revision field") },
    { fetch: async (_u, init) => new Promise((_r, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal!.reason))), versionTimeoutMs: 25 },
  ];
  for (const opts of fallbacks) {
    seenVersions.length = 0;
    const fb = new BaileysTransport(() => undefined, { ...opts, createSocket });
    const s = await fb.connect(store, noopEvents, new AbortController().signal);
    assert.deepEqual(seenVersions, [undefined]);
    await s.close();
  }
});

test("link(qr) waits for first QR, exposes 405 failure, and cleans up on timeout", async (t) => {
  let hooks!: WhatsAppEvents;
  const f = await fixture(t, (events) => { hooks = events; });
  let settled = false;
  const pending = f.call("channel.auth.action", { action: "startQr" }).then(() => { settled = true; });
  await delay(20);
  assert.equal(settled, false);
  hooks.onQr("qr-token-1", qrMatrix("qr-token-1"));
  await pending;
  const cfg = await f.get();
  assert.equal(cfg.authFlow?.mode, "qr");
  assert.ok((cfg.authFlow?.qr?.size ?? 0) > 0);

  const f405 = await fixture(t, (events) => {
    setImmediate(() => events.onDisconnected("lost", { statusCode: 405, message: "Connection Failure" }));
  });
  await assert.rejects(f405.call("channel.auth.action", { action: "startQr" }), (err: Error) => err.message.includes("405"));
  const after405 = await f405.get();
  assert.equal(after405.state, "error");
  assert.match(after405.lastError ?? "", /405/);

  let closed = 0;
  const silentTransport: WhatsAppTransport = {
    async connect() {
      return { requestPairingCode: async () => "", sendText: async () => "", logout: async () => undefined, close: async () => { closed += 1; } };
    },
  };
  const conn = new WhatsAppConnection(silentTransport, new WhatsAppAuthStore(f.account),
    { enabled: () => false, changed() {}, linked: async () => undefined, message: async () => undefined }, 40);
  t.after(() => conn.dispose());
  await assert.rejects(conn.link({ kind: "qr" }), (err: Error) => err.message.includes("超时"));
  assert.deepEqual([conn.state, closed], ["error", 1]);
  assert.match(conn.lastError ?? "", /超时/);
});
