import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CHANNEL_MANAGER_METHODS, type ChannelConfigGetResponse, CHANNEL_PROVIDER_METHODS, alreadyExists, failedPrecondition, type RpcCallContext } from "@vortex-of-ai/ai-law-contracts";
import { BOT_TOKEN_SECRET_KEY, MAIN_APP_PLUGIN_ID, PLUGIN_ID } from "./contract.js";
import { createTelegramPlugin } from "./index.js";
import type { TelegramUpdate } from "./telegram-api.js";
import type { PairingSessionState } from "./types.js";

const TOKEN = "123456:fixture-bot-token";
const MAIN: RpcCallContext = { callerKind: "plugin", callerId: MAIN_APP_PLUGIN_ID };
const update = (id: number, sender: number, text: string, group?: number): TelegramUpdate => ({
  update_id: id, message: { message_id: id, from: { id: sender, first_name: "Tester" }, chat: { id: group ?? sender, type: group ? "group" : "private" }, text },
});

async function fixture(t: TestContext, failures: Record<string, Error> = {}) {
  const home = await mkdtemp(join(tmpdir(), "shiko-telegram-")), dataDir = await mkdtemp(join(home, "private-"));
  const state: { token?: string; rejectBot?: boolean } = {};
  const polls: Array<{ offset?: number; send(...updates: TelegramUpdate[]): void }> = [];
  const sent: Array<{ chat_id: string; text: string; reply_parameters?: { message_id: number } }> = [];
  const inbound: string[] = [], warnings: string[] = [];
  const ok = (result: unknown) => Response.json({ ok: true, result });
  t.mock.method(globalThis, "fetch", async (url: string, { body, signal }: { body: string; signal: AbortSignal }) => {
    if (url.endsWith("/getMe")) return state.rejectBot
      ? Response.json({ ok: false, description: `Rejected /bot${TOKEN}/getMe` }, { status: 401 })
      : ok({ id: 123456, first_name: "Fixture" });
    const params = JSON.parse(body);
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
        const vault = method.startsWith("secrets.");
        assert.deepEqual([capability, options?.pluginId], vault ? ["shiko.core", "vortex.core"] : ["channel.bridge", MAIN_APP_PLUGIN_ID]);
        if (vault && method !== "secrets.status") assert.equal(params.key, BOT_TOKEN_SECRET_KEY);
        const id = String(params.externalMessageId);
        switch (method) {
          case "secrets.status": return [{ configured: Boolean(state.token) }] as T;
          case "secrets.set": state.token = params.value as string; return true as T;
          case "secrets.delete": state.token = undefined; return true as T;
          case "secrets.readOwn":
            if (!state.token) throw failedPrecondition("Credential missing");
            return state.token as T;
          case "channelBridge.inbound":
            inbound.push(id);
            if (failures[id]) throw failures[id];
            return { accepted: true } as T;
          default: return assert.fail("Unexpected capability method " + method);
        }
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
  await call("channel.config.save", { enabled: false, secrets: { botToken: TOKEN } });
  const enable = async () => { await call("channel.config.save", { enabled: true }); return nextPoll(); };
  return { call, enable, nextPoll, state, sent, inbound, warnings, offsetFile: join(dataDir, "telegram-offset.json"),
    snapshot: () => call<ChannelConfigGetResponse>("channel.config.get") };
}

test("RPC permissions, Vault-only token and redacted feedback", async (t) => {
  const f = await fixture(t);
  for (const [callerKind, callerId] of [["ui", PLUGIN_ID], ["member", "m"], ["plugin", "other.plugin"]] as const) {
    for (const method of [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS]) await assert.rejects(f.call(method, {}, { callerKind, callerId }), { code: "FORBIDDEN" });
  }
  const key = { key: "botToken" };
  assert.deepEqual([(await f.snapshot()).fields[0].configured, await f.call("channel.secret.reveal", key)], [true, { ...key, value: TOKEN }]);
  f.state.rejectBot = true;
  await assert.rejects(f.call("channel.auth.action", { action: "test" }), { code: "UNAUTHORIZED", message: /\/bot<redacted>\/getMe/ });
  assert.ok(!JSON.stringify(await f.snapshot()).includes(TOKEN));
  await f.call("channel.config.save", { secrets: { botToken: null } });
  await assert.rejects(f.call("channel.secret.reveal", key), { code: "NOT_FOUND" });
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
  await assert.rejects(f.call("channel.deliver", { ...input, externalChatId: "86" }, MAIN), { code: "FAILED_PRECONDITION" });
  assert.deepEqual(await f.call("channel.deliver", input), { delivered: true, externalMessageIds: ["1", "2"] });
  assert.deepEqual(f.sent, parts.map((text) => ({ chat_id: "85", text, reply_parameters: { message_id: 12 } })));
  f.sent.length = 0;
  assert.equal(offset, 20);
  send(update(20, 85, "duplicate"), update(21, 85, "rejected"), update(22, 85, "next"));
  assert.deepEqual([(await f.nextPoll()).offset, f.inbound], [23, ["20", "21", "22"]]);
  assert.deepEqual(JSON.parse(await readFile(f.offsetFile, "utf8")), { botId: "123456", lastUpdateId: 23 });
  assert.deepEqual(f.sent.map(({ text }) => text), ["当前绑定的目标不可用，请在 Shiko 中检查路由绑定。"]);
  assert.ok(f.warnings.length === 1 && !f.warnings[0].includes(TOKEN));
});
