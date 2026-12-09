import { createCipheriv } from "node:crypto";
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
    [[dm, "m1", "direct"], [group, "m2", "group @bot\n[附件 attachment 缺少可下载内容，请在原渠道查看]"]]);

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

test("WeCom decrypts both padding widths, preserves voice text, and uploads acknowledged chunks with explicit fallback", async t => {
  const key = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
  const image = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(24)]);
  const file = Buffer.from("%PDF-16-char----");
  assert.equal(file.length, 16);
  const encrypt = (data: Buffer, pad: number, corrupt = false) => {
    const padding = Buffer.alloc(pad, pad);
    if (corrupt) padding[0] = 0;
    const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16)).setAutoPadding(false);
    return Buffer.concat([cipher.update(Buffer.concat([data, padding])), cipher.final()]);
  };
  const inBytes: Record<string, Buffer> = { "/image": encrypt(image, 32), "/file": encrypt(file, 16), "/bad": encrypt(file, 16, true) };
  const frames: { cmd: string; body: Record<string, unknown> }[] = [];
  let rejectUploads = false;
  const f = await mockChannel(t, {
    http: request => ({ body: inBytes[request.url.pathname] }),
    connect: socket => socket.on("message", raw => {
      const { cmd, headers, body } = JSON.parse(raw.toString());
      if (cmd !== "aibot_subscribe" && cmd !== "ping") frames.push({ cmd, body });
      if (cmd === "aibot_upload_media_init" && rejectUploads) frame(socket, { headers, errcode: 40001 });
      else frame(socket, { headers, errcode: 0,
        body: cmd === "aibot_upload_media_init" ? { upload_id: "upload" }
          : cmd === "aibot_upload_media_finish" ? { media_id: "saved" } : undefined });
    }),
  });
  await f.activate(createWecomPlugin({ gatewayUrl: f.gatewayUrl }), { botId, secret });
  await f.call("channel.auth.action", { action: "test" });
  await f.bind(dm);
  const inbound = (id: string, message: object) => frame(f.current(), {
    cmd: "aibot_msg_callback", headers: { req_id: "req-" + id },
    body: { msgid: id, aibotid: botId, chattype: "single", from: { userid: "employee01" }, ...message },
  });
  inbound("mixed", { msgtype: "mixed", mixed: { msg_item: [
    { msgtype: "text", text: { content: "with image" } }, { msgtype: "image", image: { url: f.apiBaseUrl + "/image", aeskey: key.toString("base64") } },
  ] } });
  inbound("file", { msgtype: "file", file: { url: f.apiBaseUrl + "/file", aeskey: " " + key.toString("base64").replace(/=+$/, "") + " ", filename: "x.pdf" } });
  inbound("voice", { msgtype: "voice", voice: { content: "transcription", url: f.apiBaseUrl + "/bad", aeskey: key.toString("base64") } });
  await until(() => f.inbound.length === 3);
  const byId = new Map(f.inbound.map(row => [row.externalMessageId, row]));
  assert.equal(byId.get("mixed")?.attachments?.[0].dataBase64, image.toString("base64"));
  assert.equal(byId.get("file")?.attachments?.[0].dataBase64, file.toString("base64"));
  assert.equal(byId.get("voice")?.attachments?.[0].transcript, "transcription");
  assert.equal(byId.get("voice")?.attachments?.[0].dataBase64, undefined);
  assert.match(byId.get("voice")!.text, /无法下载/);
  const big = Buffer.concat([file, Buffer.alloc(512 * 1024)]);
  const attachments = [byId.get("mixed")!.attachments![0], { kind: "file", mimeType: "application/pdf", filename: "large.pdf", dataBase64: big.toString("base64") }];
  const result = await f.call<{ externalMessageIds: string[] }>("channel.deliver", { externalChatId: dm, text: "", replyToExternalId: "mixed", attachments });
  assert.equal(result.externalMessageIds.length, 2);
  assert.deepEqual(frames.filter(row => row.cmd.endsWith("_init")).map(row => [row.body.type, row.body.total_chunks]), [["image", 1], ["file", 2]]);
  const chunks = frames.filter(row => row.cmd.endsWith("_chunk")).slice(1);
  assert.deepEqual(chunks.map(row => row.body.chunk_index), [0, 1]);
  assert.ok(Buffer.concat(chunks.map(row => Buffer.from(String(row.body.base64_data), "base64"))).equals(big));
  assert.deepEqual(frames.filter(row => /(?:respond_msg|send_msg)$/.test(row.cmd)).map(row => row.body.msgtype), ["image", "file"]);
  rejectUploads = true;
  const rejected = await f.call<{ warnings: string[] }>("channel.deliver", { externalChatId: dm, text: "", attachments: attachments.slice(1) });
  assert.match(rejected.warnings[0], /large\.pdf/);
  assert.equal(frames.at(-1)?.body.msgtype, "markdown");
});
