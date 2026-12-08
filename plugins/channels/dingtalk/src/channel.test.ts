import { strict as assert } from "node:assert";
import { test } from "node:test";
import { frame, mockChannel, until } from "@shiko-ai/channel-shared/testing";
import { createDingtalkPlugin } from "./index.js";

const clientId = "fixture-ding-app-key", clientSecret = "fixture-ding-app-secret";
const group = "group:cidABC+/=", dm = "dm:staff01", session = "fixture-ephemeral-session";
const topic = "/v1.0/im/bot/messages/get";

test("DingTalk Stream renews tickets, ACKs robot messages and uses session replies and refreshed OpenAPI tokens", async t => {
  const acks: Record<string, unknown>[] = [];
  let grants = 0, tickets = 0, apiSends = 0, hooks = 0, pings = 0, limitedAt = 0;
  const f: Awaited<ReturnType<typeof mockChannel>> = await mockChannel(t, {
    http: request => {
      if (request.url.pathname === "/v1.0/gateway/connections/open") {
        assert.deepEqual(request.json, { clientId, clientSecret, subscriptions: [{ type: "CALLBACK", topic }] });
        return { body: { endpoint: f.gatewayUrl, ticket: "fixture-ding-ticket-" + ++tickets } };
      }
      if (request.url.pathname === "/v1.0/oauth2/accessToken") {
        assert.deepEqual(request.json, { appKey: clientId, appSecret: clientSecret });
        return { body: { accessToken: "fixture-ding-token-" + ++grants, expireIn: 7200 } };
      }
      if (request.url.pathname === "/robot/sendBySession") {
        assert.equal(request.headers["x-acs-dingtalk-access-token"], undefined);
        assert.equal(request.url.searchParams.get("session"), session);
        if (++hooks === 1) { limitedAt = performance.now(); return { status: 429, headers: { "Retry-After": "0.02" } }; }
        if (hooks === 2) assert.ok(performance.now() - limitedAt >= 18);
        return { body: { errcode: 0 } };
      }
      if (request.url.pathname.startsWith("/v1.0/robot/")) {
        assert.equal(request.headers["x-acs-dingtalk-access-token"], "fixture-ding-token-" + grants);
        if (++apiSends === 1) return { status: 400, body: { code: "InvalidAuthentication", message: clientSecret } };
        assert.equal(request.json.msgKey, "sampleText");
        assert.equal(request.json.robotCode, clientId);
        return { body: { processQueryKey: "receipt-" + apiSends } };
      }
      return { status: 500 };
    },
    connect: socket => {
      socket.on("ping", () => { pings++; });
      socket.on("message", raw => { acks.push(JSON.parse(raw.toString())); });
    },
  });
  await f.activate(createDingtalkPlugin({
    apiBaseUrl: f.apiBaseUrl, webhookBaseUrl: f.apiBaseUrl, gatewayUrl: f.gatewayUrl, heartbeatMs: 20, reconnectMs: 10,
  }), { clientId, clientSecret });
  await f.call("channel.auth.action", { action: "test" });
  await f.bind(group);
  await f.bind(dm);
  const down = (type: string, topic: string, messageId: string, body: object) => frame(f.current(),
    { specVersion: "1.0", type, headers: { messageId, topic, contentType: "application/json" }, data: JSON.stringify(body) });
  const robot = (id: string, fields: object = {}) => down("CALLBACK", topic, "envelope-" + id, {
    conversationType: "2", isInAtList: true, conversationId: group.slice(6), robotCode: clientId,
    msgId: id, msgtype: "text", text: { content: "  hello " }, senderStaffId: "staff01", senderId: "$:sender",
    chatbotUserId: "$:bot", sessionWebhook: f.apiBaseUrl + "/robot/sendBySession?session=" + session,
    sessionWebhookExpiredTime: Date.now() + 60_000, ...fields,
  });
  down("SYSTEM", "ping", "heartbeat", { opaque: "echo-verbatim" });
  robot("message-1");
  robot("message-1");
  robot("message-2", { conversationType: "1", sessionWebhook: "https://not-dingtalk.invalid/?session=" + session });
  robot("ignored", { isInAtList: false });
  await until(() => acks.length === 5 && f.inbound.length === 2 && pings > 0);
  assert.deepEqual(acks[0], { code: 200, headers: { contentType: "application/json", messageId: "heartbeat" },
    message: "OK", data: '{"opaque":"echo-verbatim"}' });
  assert.deepEqual(acks.slice(1).map(value => value.data), Array(4).fill('{"response":null}'));
  assert.deepEqual(f.inbound.map(value => value.externalChatId), [group, dm]);
  const long = "甲".repeat(1333) + "😀末";
  await f.call("channel.deliver", { externalChatId: group, replyToExternalId: "message-1", text: long });
  const hookBodies = f.requests.filter(row => row.url.pathname === "/robot/sendBySession").map(row => (row.json.text as { content: string }).content);
  assert.equal(hookBodies[0], hookBodies[1]);
  assert.equal(hookBodies.slice(1).join(""), long);
  assert.ok(hookBodies.every(text => Buffer.byteLength(text) <= 4000));
  assert.deepEqual(await f.call("channel.deliver", { externalChatId: dm, replyToExternalId: "message-2", text: "openapi" }),
    { delivered: true, externalMessageIds: ["receipt-2"] });
  await f.call("channel.deliver", { externalChatId: group, text: "proactive" });
  const proactive = f.requests.filter(row => row.url.pathname.startsWith("/v1.0/robot/"));
  assert.deepEqual(proactive.map(row => row.headers["x-acs-dingtalk-access-token"]),
    ["fixture-ding-token-1", "fixture-ding-token-2", "fixture-ding-token-2"]);
  assert.deepEqual(proactive[1].json.userIds, ["staff01"]);
  assert.equal(proactive[2].json.openConversationId, "cidABC+/=");
  assert.deepEqual(JSON.parse(String(proactive[2].json.msgParam)), { content: "proactive" });

  down("SYSTEM", "disconnect", "disconnect-frame", {});
  await until(() => f.upgrades.length === 2);
  await f.call("channel.auth.action", { action: "test" });
  assert.deepEqual(f.upgrades.map(url => url.searchParams.get("ticket")), ["fixture-ding-ticket-1", "fixture-ding-ticket-2"]);
  await f.privateState([clientId, clientSecret, session, "fixture-ding-token-1", "fixture-ding-token-2", "fixture-ding-ticket-2"], f.inbound);
  await f.free();
});

test("DingTalk surfaces registration denial with no credentials or ticket in status or errors", async t => {
  const f = await mockChannel(t, { http: () => ({ status: 403, body: { message: clientSecret, ticket: session } }) });
  await f.activate(createDingtalkPlugin({ apiBaseUrl: f.apiBaseUrl, gatewayUrl: f.gatewayUrl }), { clientId, clientSecret });
  await until(async () => (await f.config()).state === "error");
  let failure: unknown;
  await assert.rejects(f.call("channel.auth.action", { action: "test" }), error => {
    failure = error;
    return (error as { code: string }).code === "FAILED_PRECONDITION";
  });
  assert.equal(f.upgrades.length, 0);
  await f.privateState([clientId, clientSecret, session], failure);
  await f.free();
});
