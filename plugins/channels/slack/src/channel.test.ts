import { strict as assert } from "node:assert";
import { test } from "node:test";
import { frame, mockChannel, until } from "@shiko-ai/channel-shared/testing";
import { createSlackPlugin } from "./index.js";

const appToken = "xapp-fixture-slack-app-secret", botToken = "xoxb-fixture-slack-bot-secret";
const bot = "UBOT", dm = "DDIRECT", channel = "CCHANNEL", root = "1700000000.000100";

test("Slack Socket Mode acks envelopes, renews tickets and posts split replies to the original Thread", async t => {
  const acks: string[] = [];
  let pings = 0, tickets = 0, sends = 0, limitedAt = 0;
  const f: Awaited<ReturnType<typeof mockChannel>> = await mockChannel(t, {
    http: request => {
      if (request.url.pathname === "/api/apps.connections.open") {
        assert.equal(request.headers.authorization, "Bearer " + appToken);
        return { body: { ok: true, url: f.gatewayUrl + "?ticket=slack-ws-ticket-" + ++tickets } };
      }
      assert.equal(request.headers.authorization, "Bearer " + botToken);
      if (request.url.pathname === "/api/auth.test") return { body: { ok: true, user_id: bot, team_id: "TOWNER" } };
      if (request.url.pathname === "/api/files.info") {
        assert.equal(request.method, "GET");
        assert.equal(request.url.searchParams.get("file"), "FFILE");
        return { body: { ok: true, file: { title: "spec.txt", permalink: "https://example.slack.com/files/UHUMAN/FFILE" } } };
      }
      if (request.url.pathname === "/api/conversations.open") {
        assert.equal(request.json.users, "UHUMAN");
        return { body: { ok: true, channel: { id: dm } } };
      }
      if (request.url.pathname === "/api/chat.postMessage") {
        if (request.json.text === "revoke during backoff") return { status: 429, headers: { "Retry-After": "0.1" } };
        if (++sends === 1) { limitedAt = performance.now(); return { status: 429, headers: { "Retry-After": "0.02" } }; }
        if (sends === 2) assert.ok(performance.now() - limitedAt >= 18);
        return { body: { ok: true, channel: request.json.channel, ts: "1700000001.00000" + sends } };
      }
      return { status: 500 };
    },
    connect: socket => {
      frame(socket, { type: "hello", num_connections: 1 });
      socket.on("ping", () => { pings++; });
      socket.on("message", data => { acks.push(JSON.parse(data.toString()).envelope_id); });
    },
  });
  await f.activate(createSlackPlugin({ apiBaseUrl: f.apiBaseUrl, gatewayUrl: f.gatewayUrl, heartbeatMs: 20, reconnectMs: 100 }), { appToken, botToken });
  await f.call("channel.auth.action", { action: "test" });
  await f.bind(dm);
  await f.bind(channel);
  const event = (envelope_id: string, content: object, team_id = "TOWNER") => frame(f.current(), {
    type: "events_api", envelope_id, payload: { type: "event_callback", team_id, event: { user: "UHUMAN", ...content } },
  });
  event("direct", { type: "message", channel: dm, ts: root, text: "hello" });
  event("thread", { type: "app_mention", channel, thread_ts: root, ts: "1700000000.000200", text: "<@UBOT> thread", files: [{ id: "FFILE" }] });
  event("bot", { type: "message", channel: dm, user: bot, ts: "1700000000.000300", text: "ignore" });
  event("ordinary", { type: "message", channel, ts: "1700000000.000400", text: "ignore" });
  event("foreign", { type: "app_mention", channel, ts: "1700000000.000500", text: "ignore" }, "TOTHER");
  await until(() => f.inbound.length === 2 && acks.length === 5 && pings > 0);
  assert.deepEqual(acks, ["direct", "thread", "bot", "ordinary", "foreign"]);
  assert.equal(f.inbound[0].text, "hello");
  assert.equal(f.inbound[1].text, "thread\nspec.txt https://example.slack.com/files/UHUMAN/FFILE");
  const replyToExternalId = f.inbound[1].externalMessageId;

  frame(f.current(), { type: "disconnect", reason: "refresh_requested" });
  await until(() => f.upgrades.length === 2);
  await f.call("channel.auth.action", { action: "test" });
  assert.deepEqual(f.upgrades.map(url => url.searchParams.get("ticket")), ["slack-ws-ticket-1", "slack-ws-ticket-2"]);
  const text = "x".repeat(3999) + "😀 thread reply";
  const delivered = await f.call("channel.deliver", { externalChatId: channel, replyToExternalId, text });
  assert.deepEqual(delivered, {
    delivered: true, externalMessageIds: [channel + ":" + root + ":1700000001.000002", channel + ":" + root + ":1700000001.000003"],
  });
  const posts = f.requests.filter(row => row.url.pathname.endsWith("chat.postMessage")).map(row => row.json);
  assert.equal(posts.slice(1).map(row => row.text).join(""), text);
  assert.ok(posts.every(row => row.thread_ts === root && row.unfurl_links === false));
  await assert.rejects(f.call("channel.deliver", { externalChatId: dm, replyToExternalId, text: "wrong chat" }), { code: "INVALID_ARGUMENT" });
  await f.call("channel.sendTest", { externalChatId: "UHUMAN", text: "open a DM" });
  assert.equal(f.requests.at(-1)?.json.channel, dm);
  const revoked = () => f.requests.filter(row => row.json.text === "revoke during backoff").length;
  const rejected = assert.rejects(f.call("channel.deliver", { externalChatId: channel, text: "revoke during backoff" }),
    { code: "FAILED_PRECONDITION" });
  await until(revoked);
  await f.call("channel.bindings.remove", { externalChatId: channel });
  await rejected;
  assert.equal(revoked(), 1);
  await f.call("channel.accounts.create", { accountId: "isolated" });
  assert.ok((await f.config("isolated")).fields.every(field => field.configured === false));
  await f.privateState([botToken, appToken, "slack-ws-ticket-1", "slack-ws-ticket-2"]);
  frame(f.current(), { type: "disconnect", reason: "refresh_requested" });
  await until(async () => (await f.config()).state === "reconnecting");
  await f.call("channel.config.save", { enabled: false });
  assert.equal((await f.config()).state, "stopped");
  await f.free();
  assert.equal(tickets, 2);
});

test("Slack rejects a Socket Mode endpoint outside the allowlist and holds app credentials in Vault", async t => {
  const f = await mockChannel(t, {
    http: request => request.url.pathname === "/api/auth.test"
      ? { body: { ok: true, user_id: bot, team_id: "TOWNER" } }
      : { body: { ok: true, url: "wss://wss-primary.slack.com.invalid/?ticket=" + appToken } },
  });
  await f.activate(createSlackPlugin({ apiBaseUrl: f.apiBaseUrl, gatewayUrl: f.gatewayUrl }), { appToken, botToken });
  await until(async () => (await f.config()).state === "error");
  let failure: unknown;
  await assert.rejects(f.call("channel.auth.action", { action: "test" }), error => {
    failure = error;
    return (error as { code: string }).code === "FAILED_PRECONDITION";
  });
  assert.equal(f.upgrades.length, 0);
  await f.privateState([appToken, botToken], failure);
  await f.free();
});
