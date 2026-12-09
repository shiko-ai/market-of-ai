import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CHANNEL_MANAGER_METHODS, type ChannelAttachment, type ChannelBridgeInboundInput, type ChannelConfigGetResponse, CHANNEL_PROVIDER_METHODS, alreadyExists, failedPrecondition, type RpcCallContext } from "@vortex-of-ai/ai-law-contracts";
import { MAIN_APP_PLUGIN_ID, PLUGIN_ID } from "./contract.js";
import { createTelegramPlugin } from "./index.js";
import type { TelegramUpdate } from "./telegram-api.js";
import type { PairingSessionState } from "./types.js";

const TOKEN = "123456:fixture-bot-token";
const MAIN: RpcCallContext = { callerKind: "plugin", callerId: MAIN_APP_PLUGIN_ID };
const mediaBytes = { photo: Buffer.from("89504e470d0a1a0a", "hex"), voice: Buffer.from("OggS audio"), document: Buffer.from("%PDF- bytes") };
const update = (id: number, sender: number, text: string, group?: number): TelegramUpdate => ({
  update_id: id, message: { message_id: id, from: { id: sender, first_name: "Tester" }, chat: { id: group ?? sender, type: group ? "group" : "private" }, text },
});

async function fixture(t: TestContext, failures: Record<string, Error> = {}) {
  const home = await mkdtemp(join(tmpdir(), "shiko-telegram-")), dataDir = await mkdtemp(join(home, "private-"));
  const state: { rejectBot?: boolean; onMedia?: (filename: string) => Promise<void> } = {}, vault = new Map<string, string>();
  const polls: Array<{ offset?: number; send(...updates: TelegramUpdate[]): void }> = [];
  const sent: Array<{ chat_id: string; text: string; reply_parameters?: { message_id: number } }> = [];
  const inbound: string[] = [], warnings: string[] = [], mediaRows: ChannelBridgeInboundInput[] = [], lookups: string[] = [];
  const mediaSends: { method: string; form: FormData }[] = [];
  const ok = (result: unknown) => Response.json({ ok: true, result });
  t.mock.method(globalThis, "fetch", async (value: string | URL, init: RequestInit) => {
    const url = String(value), body = init.body, signal = init.signal!;
    if (url.includes("/file/bot")) {
      const filename = new URL(url).pathname.split("/").at(-1)!;
      assert.ok(url.includes(TOKEN));
      await state.onMedia?.(filename);
      return new Response(mediaBytes[filename as keyof typeof mediaBytes]);
    }
    const method = url.split("/").at(-1)!;
    if (method === "sendPhoto" || method === "sendDocument") {
      mediaSends.push({ method, form: await new Response(body, { headers: init.headers }).formData() });
      return ok({ message_id: 99 + mediaSends.length });
    }
    if (url.endsWith("/getMe")) return state.rejectBot
      ? Response.json({ ok: false, description: `Rejected /bot${TOKEN}/getMe` }, { status: 401 })
      : ok({ id: 123456, first_name: "Fixture" });
    const params = JSON.parse(String(body));
    if (method === "getFile") {
      lookups.push(params.file_id);
      return ok({ file_path: params.file_id === "bad" ? "../private" : "files/" + params.file_id });
    }
    if (url.endsWith("/sendMessage")) return ok({ message_id: sent.push(params) });
    assert.ok(url.endsWith("/getUpdates"), "Expected a Telegram poll");
    return new Promise<Response>((resolve, reject) => {
      signal.throwIfAborted();
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      polls.push({ offset: params.offset, send: (...updates) => resolve(ok(updates)) });
    });
  });
  const instance = await createTelegramPlugin().activate({
    pluginId: PLUGIN_ID, homeDir: home, dataDir, configDir: dataDir, cacheDir: dataDir,
    logger: { ...console, warn: (message) => warnings.push(message) },
    host: {
      async callCapability<T>(capability: string, method: string, params: Record<string, unknown> = {}, options?: { pluginId?: string }): Promise<T> {
        if (capability === "shiko.core") {
          assert.equal(options?.pluginId, "vortex.core");
          const key = String(params.key);
          if (method === "secrets.status") return (params.keys as string[]).map(key => ({ key, configured: vault.has(key) })) as T;
          if (method === "secrets.set") return vault.set(key, String(params.value)) as T;
          if (method === "secrets.delete") return vault.delete(key) as T;
          if (!vault.has(key)) throw failedPrecondition("Credential missing");
          return vault.get(key) as T;
        }
        assert.deepEqual([capability, options?.pluginId, method], ["channel.bridge", MAIN_APP_PLUGIN_ID, "channelBridge.inbound"]);
        const id = String(params.externalMessageId);
        inbound.push(id);
        if (params.attachments || params.text) mediaRows.push(params as unknown as ChannelBridgeInboundInput);
        if (failures[id]) throw failures[id];
        return { accepted: true } as T;
      },
      listCapabilityProviders: (name) =>
        name === "channel.bridge" ? [{ pluginId: MAIN_APP_PLUGIN_ID, capability: { name, version: 1 } }] : [],
      listCapabilities: () => [], onEvent: () => () => undefined, emitEvent: () => {},
    },
  });
  t.after(async () => { await instance.dispose?.(); await rm(home, { recursive: true, force: true }); });
  const call = async <T = unknown>(method: string, params: Record<string, unknown> = {}, caller = MAIN) => await instance.methods![method](params, caller) as T;
  const nextPoll = async () => {
    const deadline = performance.now() + 12_000;
    while (!polls.length && performance.now() < deadline) await delay(10);
    return polls.shift() ?? assert.fail("Expected a getUpdates request");
  };
  await call("channel.accounts.create", { accountId: "default" });
  const accountDir = join(dataDir, "accounts", "default");
  await mkdir(accountDir, { recursive: true });
  await call("channel.config.save", { enabled: false, secrets: { botToken: TOKEN } });
  const enable = async () => { await call("channel.config.save", { enabled: true }); return nextPoll(); };
  return { call, enable, nextPoll, state, sent, inbound, warnings, lookups, mediaRows, mediaSends, offsetFile: join(accountDir, "telegram-offset.json"),
    snapshot: () => call<ChannelConfigGetResponse>("channel.config.get") };
}

test("RPC permissions, Vault-only token and redacted feedback", async (t) => {
  const f = await fixture(t);
  for (const [callerKind, callerId] of [["ui", PLUGIN_ID], ["member", "m"], ["plugin", "other.plugin"]] as const)
    for (const method of [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS]) await assert.rejects(f.call(method, {}, { callerKind, callerId }), { code: "FORBIDDEN" });
  assert.deepEqual(await f.call("channel.secret.reveal", { key: "botToken" }), { key: "botToken", value: TOKEN });
  f.state.rejectBot = true;
  await assert.rejects(f.call("channel.auth.action", { action: "test" }), (error: unknown) => {
    const err = error as { code?: string; message?: string };
    assert.equal(err.code, "UNAUTHORIZED");
    assert.match(err.message ?? "", /Telegram 拒绝了当前 Bot Token/);
    assert.ok(!(err.message ?? "").includes(TOKEN));
    return true;
  });
  assert.deepEqual((await f.snapshot()).fields[0], { key: "botToken", label: "Bot Token", kind: "secret", required: true, configured: true });
  await f.call("channel.config.save", { secrets: { botToken: null } });
  await assert.rejects(f.call("channel.secret.reveal", { key: "botToken" }), { code: "NOT_FOUND" });
});

test("private pairing invalidates after three wrong attempts and can be started again", async (t) => {
  const f = await fixture(t);
  const pairing = () => f.call<PairingSessionState>("channel.pairing.manage", { action: "start" });
  const { send } = await f.enable(), { code } = await pairing();
  const wrong = "/pair " + (code === "000000" ? "000001" : "000000");
  send(update(1, 81, wrong), update(2, 82, wrong), update(3, 83, "/pair " + code, -10),
    update(4, 84, wrong), update(5, 84, "/pair " + code));
  const next = await f.nextPoll();
  assert.equal((await f.snapshot()).pairing?.code, undefined);
  const { code: fresh } = await pairing();
  next.send(update(6, 85, "/pair " + fresh), update(7, 86, "/pair " + fresh));
  await f.nextPoll();
  assert.deepEqual((await f.snapshot()).pairing?.allowlist.map(({ senderId }) => senderId), ["85"]);
  assert.deepEqual(f.sent.map(row => row.chat_id), ["85"]);
});

test("authenticated sends preserve replies and offsets survive duplicate and rejected updates", async (t) => {
  const f = await fixture(t, { "20": alreadyExists("Already routed"), "21": failedPrecondition(`Rejected /bot${TOKEN}/getUpdates`) });
  await writeFile(f.offsetFile, JSON.stringify({ botId: "123456", lastUpdateId: 20, lastHandledAt: "2024-01-01T00:00:00Z" }));
  await f.call("channel.pairing.manage", { action: "addSender", senderId: "85" });
  const { offset, send } = await f.enable();
  const parts = ["a".repeat(3999), "😀suffix"];
  const input = { externalChatId: "85", text: parts.join(""), replyToExternalId: "12" };
  await assert.rejects(f.call("channel.sendTest", { externalChatId: "-1000" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(f.call("channel.deliver", { ...input, externalChatId: "-1000" }, MAIN), { code: "INVALID_ARGUMENT" });
  await assert.rejects(f.call("channel.bindings.upsert", { binding: { externalChatId: "-1000", target: { kind: "secretary" } } }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(f.call("channel.deliver", { ...input, externalChatId: "86" }, MAIN), { code: "FAILED_PRECONDITION" });
  assert.deepEqual(await f.call("channel.deliver", input), { delivered: true, externalMessageIds: ["1", "2"] });
  assert.deepEqual(f.sent, parts.map((text) => ({ chat_id: "85", text, reply_parameters: { message_id: 12 } })));
  f.sent.length = 0;
  assert.equal(offset, 20);
  send(update(20, 85, "duplicate"), update(21, 85, "rejected"), update(22, 85, "next"), update(23, 85, "group", -1000));
  assert.deepEqual([(await f.nextPoll()).offset, f.inbound], [24, ["20", "21", "22"]]);
  assert.deepEqual(JSON.parse(await readFile(f.offsetFile, "utf8")), { botId: "123456", lastUpdateId: 24 });
  assert.deepEqual(f.sent.map(({ text }) => text), ["当前绑定的目标不可用，请在 Shiko 中检查路由绑定。"]);
  assert.ok(f.warnings.length === 1 && !f.warnings[0].includes(TOKEN));
});

test("Telegram routes the best eligible photo, voice and document and sends media with text or caption", async t => {
  const f = await fixture(t);
  await f.call("channel.pairing.manage", { action: "addSender", senderId: "85" });
  f.state.onMedia = async filename => {
    if (filename !== "photo") return;
    const [binding] = (await f.snapshot()).bindings;
    await f.call("channel.bindings.upsert", { binding: { ...binding, label: "Renamed during download" } });
  };
  const wrapping = (id: number, sender: number, fields: Partial<NonNullable<TelegramUpdate["message"]>>): TelegramUpdate => {
    const event = update(id, sender, "");
    return { ...event, message: { ...event.message!, text: undefined, ...fields } };
  };
  (await f.enable()).send(
    wrapping(40, 86, { document: { file_id: "unbound" } }),
    wrapping(41, 85, { caption: "here", photo: [{ file_id: "small", width: 1, height: 1 },
      { file_id: "photo", width: 30, height: 30 }, { file_id: "huge", width: 300, height: 300, file_size: 11 * 1024 ** 2 }] }),
    wrapping(42, 85, { voice: { file_id: "voice", duration: 3 } }),
    wrapping(43, 85, { document: { file_id: "document", file_name: "file.pdf", mime_type: "application/pdf" } }),
    wrapping(44, 85, { document: { file_id: "bad", file_name: "bad.bin" } }),
  );
  const next = await f.nextPoll();
  assert.deepEqual(f.lookups, ["photo", "voice", "document", "bad"]);
  assert.equal((await f.snapshot()).bindings[0].label, "Renamed during download");
  const [photo, voice, document, bad] = f.mediaRows;
  assert.equal(photo.text, "here");
  assert.equal(voice.attachments?.[0].durationSec, 3);
  assert.deepEqual([photo, voice, document].map(row => row.attachments?.[0].dataBase64), Object.values(mediaBytes).map(data => data.toString("base64")));
  assert.match(bad.text, /bad\.bin.*无法下载/);
  const send = (text: string, attachments: ChannelAttachment[]) =>
    f.call("channel.deliver", { externalChatId: "85", text, attachments, replyToExternalId: "41" });
  await send("caption", [photo.attachments![0], voice.attachments![0]]);
  await send("w".repeat(1025), document.attachments!);
  assert.deepEqual(f.mediaSends.map(({ method }) => method), ["sendPhoto", "sendDocument", "sendDocument"]);
  assert.equal(f.mediaSends[0].form.get("caption"), "caption");
  assert.equal(f.mediaSends[1].form.get("caption"), null);
  assert.equal(f.mediaSends[0].form.get("reply_parameters"), '{"message_id":41}');
  const file = f.mediaSends[2].form.get("document");
  assert.ok(file && typeof file !== "string");
  assert.equal(file.name, "file.pdf");
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), mediaBytes.document);
  assert.equal(f.sent.at(-1)?.text.length, 1025);

  f.state.onMedia = async () => { await f.call("channel.account.bindSecretary", { secretaryId: "new-secretary" }); };
  next.send(wrapping(45, 85, { document: { file_id: "document" } }));
  await f.nextPoll();
  assert.equal((await f.snapshot()).secretaryId, "new-secretary");
  assert.ok(!f.inbound.includes("45"));
});
