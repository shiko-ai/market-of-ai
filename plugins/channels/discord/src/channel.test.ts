import { strict as assert } from "node:assert";
import { test } from "node:test";
import { frame, mockChannel, until } from "@shiko-ai/channel-shared/testing";
import { createDiscordPlugin } from "./index.js";

const token = "fixture-discord-bot-token";
const secrets = { botToken: token, allowedGuilds: "101", allowedChannels: "201", allowedUsers: "301,302" };
const bot = "399", dm = "202", thread = "203";
const blobs = [Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from("OggS audio"), Buffer.from("%PDF- file")];

test("Discord Gateway identifies, heartbeats and resumes, routes bound DM and Thread, and sends quoted multipart approvals", async t => {
  let missHeartbeat = false, messageCount = 0, rateLimitAt = 0;
  const states: number[] = [], resumes: object[] = [];
  const f: Awaited<ReturnType<typeof mockChannel>> = await mockChannel(t, {
    http: request => {
      const path = request.url.pathname;
      if (path === "/api/v10/interactions/600/callback-token/callback" ||
        path === "/api/v10/interactions/601/other-callback-token/callback") return { status: 204 };
      if (path.startsWith("/media/")) {
        assert.equal(request.headers.authorization, undefined);
        return { body: blobs[Number(path.slice(7))] ?? Buffer.from("unexpected") };
      }
      assert.equal(request.headers.authorization, "Bot " + token);
      if (path === "/api/v10/gateway/bot") return { body: { url: f.gatewayUrl } };
      if (path === "/api/v10/channels/" + thread) return { body: { id: thread, type: 11, guild_id: "101", parent_id: "201" } };
      if (path === "/api/v10/channels/" + thread + "/messages") {
        if (++messageCount === 1) {
          rateLimitAt = performance.now();
          return { status: 429, body: { retry_after: 0.02, message: token } };
        }
        if (messageCount === 2) assert.ok(performance.now() - rateLimitAt >= 18);
        return { body: { id: String(700 + messageCount) } };
      }
      return { status: 500, body: { message: token } };
    },
    connect: socket => {
      frame(socket, { op: 10, d: { heartbeat_interval: 30 } });
      socket.on("message", raw => {
        const { op, d } = JSON.parse(raw.toString());
        states.push(op);
        if (op === 1 && !missHeartbeat) frame(socket, { op: 11 });
        if (op === 2) {
          assert.equal(d.token, token);
          assert.equal(d.intents, 1 | (1 << 9) | (1 << 12));
          frame(socket, { op: 0, t: "READY", s: 1, d: { user: { id: bot }, session_id: "session", resume_gateway_url: f.gatewayUrl } });
        }
        if (op === 6) {
          resumes.push(d);
          missHeartbeat = false;
          frame(socket, { op: 0, t: "RESUMED", s: 15 });
        }
      });
    },
  });
  const plugin = createDiscordPlugin({ apiBaseUrl: f.apiBaseUrl, gatewayUrl: f.gatewayUrl, reconnectMs: 10 });
  await f.activate(plugin, secrets);
  await f.call("channel.auth.action", { action: "test" });
  await f.bind(thread);
  const pair = await f.call<{ code: string }>("channel.pairing.manage", { action: "start" });
  const dispatch = (t: string, d: object, s = 8) => frame(f.current(), { op: 0, t, d, s });
  const incoming = (id: string, channelId: string, content: string, options: object = {}) =>
    dispatch("MESSAGE_CREATE", { id, author: { id: "301" }, channel_id: channelId, content, ...options });
  incoming("500", dm, "/pair " + pair.code);
  await until(async () => (await f.config()).bindings.some(binding => binding.externalChatId === dm));
  incoming("501", dm, "direct message");
  incoming("502", dm, "bot ignored", { author: { id: "302", bot: true } });
  dispatch("THREAD_CREATE", { id: thread, parent_id: "201" });
  incoming("503", thread, "ordinary group ignored", { guild_id: "101" });
  incoming("504", thread, "<@399> other guild ignored", { guild_id: "102", mentions: [{ id: bot }] });
  incoming("505", thread, "<@399> outsider ignored", { guild_id: "101", mentions: [{ id: bot }], author: { id: "303" } });
  incoming("506", thread, "<@399> attached", { guild_id: "101", mentions: [{ id: bot }], attachments: [
    ...["snapshot.png", "voice.ogg", "file.pdf"].map((filename, index) => ({
      filename, url: f.apiBaseUrl + "/media/" + index, ...(index === 1 && { duration_secs: 1.5 }),
    })),
    { filename: "offsite", url: "https://cdn.discordapp.com.untrusted.invalid/image.png" },
  ] });
  incoming("507", "204", "", { attachments: [{ filename: "private.png", url: f.apiBaseUrl + "/media/unbound" }] });
  incoming("506", thread, "<@399> duplicate", { guild_id: "101", mentions: [{ id: bot }] });
  await until(() => f.inbound.length === 2 && states.includes(1));
  assert.deepEqual(f.inbound.map(({ externalChatId, text }) => [externalChatId, text]), [
    [dm, "direct message"], [thread, "attached\n[附件 offsite 无法下载或超过大小限额，请在原渠道查看]"],
  ]);

  assert.deepEqual(f.inbound[1].attachments?.map(item => [item.kind, item.dataBase64]),
    blobs.map((bytes, index) => [["image", "audio", "file"][index], bytes.toString("base64")]));
  assert.equal(f.inbound[1].attachments?.[1].durationSec, 1.5);
  assert.ok(!f.requests.some(row => row.url.pathname === "/media/unbound"));

  const text = "x".repeat(1999) + "😀tail";
  assert.deepEqual(await f.call("channel.deliver", { externalChatId: thread, text, replyToExternalId: "506", approvalId: "review-1",
    attachments: [{ filename: "snapshot.png", contentType: "image/png", dataBase64: "AQID" }] }),
  { delivered: true, externalMessageIds: ["702", "703"] });
  const sends = f.requests.filter(row => row.url.pathname.endsWith("/messages"));
  const payload = (body: Buffer) => JSON.parse(/\{[^\r\n]+\}/.exec(body.toString())![0]);
  assert.equal(payload(sends[0].body).nonce, payload(sends[1].body).nonce);
  assert.equal(payload(sends[1].body).message_reference.message_id, "506");
  assert.equal([payload(sends[1].body).content, sends[2].json.content].join(""), text);
  assert.equal(sends[2].json.message_reference, undefined);
  assert.equal(payload(sends[1].body).components[0].components[0].custom_id, "shiko:approve:review-1");
  assert.ok(sends[1].body.includes(Buffer.from([1, 2, 3])));
  assert.equal(sends[2].json.attachments, undefined);
  await f.call("channel.deliver", { externalChatId: thread, text: "", attachments: f.inbound[1].attachments });
  assert.ok(blobs.every(blob => f.requests.at(-1)?.body.includes(blob)));

  const click = (id: string, token: string, user: string) => dispatch("INTERACTION_CREATE", {
    id, type: 3, token, channel_id: thread, guild_id: "101", member: { user: { id: user } },
    message: { author: { id: bot } }, data: { component_type: 2, custom_id: "shiko:approve:review-1" },
  }, 12);
  click("601", "other-callback-token", "303");
  click("600", "callback-token", "302");
  await until(() => f.inbound.length === 3 && f.requests.filter(row => row.url.pathname.endsWith("/callback")).length === 2);
  assert.equal(f.inbound[2].text, "/approve review-1");
  assert.equal(f.requests.find(row => row.url.pathname.includes("/601/"))?.json.type, 4);
  assert.equal(f.requests.find(row => row.url.pathname.includes("/600/"))?.json.type, 6);

  missHeartbeat = true;
  await until(() => resumes.length === 1);
  await f.call("channel.auth.action", { action: "test" });
  assert.deepEqual(resumes, [{ token, session_id: "session", seq: 12 }]);
  assert.equal(f.requests.filter(row => row.url.pathname.endsWith("/gateway/bot")).length, 1);
  await f.privateState([token, secrets.allowedUsers, "callback-token"]);
  await f.free();
});

test("Discord reports rejected credentials without returning the response body", async t => {
  const f = await mockChannel(t, { http: () => ({ status: 401, body: { message: token } }) });
  await f.activate(createDiscordPlugin({ apiBaseUrl: f.apiBaseUrl, gatewayUrl: f.gatewayUrl }), { botToken: token });
  await until(async () => (await f.config()).state === "error");
  let failure: unknown;
  await assert.rejects(f.call("channel.auth.action", { action: "test" }), error => {
    failure = error;
    return (error as { code: string }).code === "FAILED_PRECONDITION";
  });
  await f.privateState([token], failure);
  assert.equal(f.upgrades.length, 0);
  await f.free();
});
