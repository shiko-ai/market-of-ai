import { strict as assert } from "node:assert";
import { test } from "node:test";
import { frame, mockChannel, until } from "@shiko-ai/channel-shared/testing";
import { createWecomPlugin } from "./index.js";

const botId = "fixture-wecom-bot-id", secret = "fixture-wecom-long-secret", dm = "dm:employee01", group = "group:wrGroup01";

test("WeCom acks subscription, backs off the HTTP upgrade, reconnects and sends replies and pushes over WS", async t => {
  let upgrades = 0, heartbeats = 0, subscriptions = 0, rateAt = 0, authAt = 0, missHeartbeat = false, blockSend = false;
  const sends: Array<{ cmd: string; headers: { req_id: string }; body: Record<string, unknown> }> = [];
  const f = await mockChannel(t, {
    upgrade: () => {
      if (++upgrades === 1) { rateAt = performance.now(); return { status: 429, headers: { "Retry-After": "0.03" } }; }
      if (upgrades === 2) assert.ok(performance.now() - rateAt >= 28);
    },
    connect: socket => {
      socket.on("message", data => {
        const input = JSON.parse(data.toString());
        const { cmd, headers, body } = input;
        if (cmd === "aibot_subscribe") {
          assert.deepEqual(body, { bot_id: botId, secret });
          subscriptions++;
        } else if (cmd === "ping") {
          heartbeats++;
          if (missHeartbeat) {
            frame(socket, { headers: { req_id: "wrong" }, errcode: 0 });
            return;
          }
        } else {
          sends.push(input);
          if (blockSend) return;
          if (!authAt) {
            authAt = performance.now();
            frame(socket, { headers, errcode: 45009, errmsg: secret });
            return;
          }
          if (sends.length === 2) assert.ok(performance.now() - authAt >= 990);
        }
        frame(socket, { headers, errcode: 0, errmsg: "ok" });
      });
    },
  });
  await f.activate(createWecomPlugin({ gatewayUrl: f.gatewayUrl, heartbeatMs: 25, reconnectMs: 10, handshakeMs: 500 }), { botId, secret });
  await f.call("channel.auth.action", { action: "test" });
  await f.bind(dm);
  await f.bind(group);
  const message = (msgid: string, fields: object = {}) => frame(f.current(), {
    cmd: "aibot_msg_callback", headers: { req_id: "callback-" + msgid },
    body: { msgid, aibotid: botId, chattype: "single", from: { userid: "employee01" },
      msgtype: "text", text: { content: "direct" }, ...fields },
  });
  message("m1");
  message("m1");
  message("m2", { chattype: "group", chatid: "wrGroup01", msgtype: "mixed", mixed: {
    msg_item: [{ msgtype: "text", text: { content: "group @bot" } }, { msgtype: "image", image: { aeskey: secret } }],
  } });
  message("other-bot", { aibotid: "other" });
  message("another-chat", { from: { userid: "stranger" } });
  message("channel", { compat_info: { source: "channel" } });
  await until(() => f.inbound.length === 2 && heartbeats > 0);
  assert.deepEqual(f.inbound.map(row => [row.externalChatId, row.externalMessageId, row.text]),
    [[dm, "m1", "direct"], [group, "m2", "group @bot"]]);

  const long = "汉".repeat(6826) + "😀tail";
  assert.equal((await f.call<{ externalMessageIds: string[] }>("channel.deliver",
    { externalChatId: dm, replyToExternalId: "m1", text: long })).externalMessageIds.length, 2);
  assert.deepEqual(sends.map(send => send.cmd), ["aibot_respond_msg", "aibot_respond_msg", "aibot_send_msg"]);
  assert.equal(sends[0].headers.req_id, "callback-m1");
  assert.equal(sends[1].headers.req_id, "callback-m1");
  assert.equal(sends[2].body.chat_type, 1);
  assert.equal(sends[2].body.chatid, "employee01");
  assert.equal(sends.slice(1).map(send => (send.body.markdown as { content: string }).content).join(""), long);
  await f.call("channel.deliver", { externalChatId: group, text: "push" });
  assert.equal(sends.at(-1)?.body.chat_type, 2);
  assert.equal(sends.at(-1)?.body.chatid, "wrGroup01");

  missHeartbeat = true;
  await until(() => subscriptions === 2);
  missHeartbeat = false;
  await f.call("channel.auth.action", { action: "test" });
  assert.equal(upgrades, 3);
  assert.deepEqual(f.requests, []);
  await f.privateState([botId, secret], f.inbound);
  blockSend = true;
  const pending = f.call("channel.deliver", { externalChatId: dm, text: "pending reply" });
  const cancelled = assert.rejects(pending, { code: "UNAVAILABLE" });
  await until(() => sends.length === 5);
  await f.free();
  await cancelled;
});

test("WeCom subscription failure is redacted and leaves no reconnect or pending request", async t => {
  const f = await mockChannel(t, { connect: socket => socket.on("message", data => {
    const { headers } = JSON.parse(data.toString());
    frame(socket, { headers, errcode: 40001, errmsg: secret });
  }) });
  await f.activate(createWecomPlugin({ gatewayUrl: f.gatewayUrl }), { botId, secret });
  await until(async () => (await f.config()).state === "error");
  let failure: unknown;
  await assert.rejects(f.call("channel.auth.action", { action: "test" }), error => {
    failure = error;
    return (error as { code: string }).code === "FAILED_PRECONDITION";
  });
  await f.privateState([botId, secret], failure);
  assert.equal(f.upgrades.length, 1);
  await f.free();
});
