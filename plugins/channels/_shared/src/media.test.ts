import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Readable } from "node:stream";
import { channelAttachmentsSchema, channelEndpoint, collectInboundMedia, detectMimeAndKind, downloadChannelMedia, encodeMultipartFormData } from "./media.js";
import type { ChannelFetch } from "./egress.js";

test("media hosts support nested CDN names while Gateway prefixes match one label", () => {
  assert.equal(channelEndpoint("https://bucket.oss-cn-hangzhou.aliyuncs.com/file", "https:", ["*.aliyuncs.com"]).hostname,
    "bucket.oss-cn-hangzhou.aliyuncs.com");
  assert.equal(channelEndpoint("wss://gateway-us.discord.gg/", "wss:", ["gateway-*.discord.gg"]).hostname, "gateway-us.discord.gg");
  assert.throws(() => channelEndpoint("wss://gateway-us.extra.discord.gg", "wss:", ["gateway-*.discord.gg"]));
  assert.throws(() => channelEndpoint("https://aliyuncs.com.example.org/content", "https:", ["*.aliyuncs.com"]));
  assert.throws(() => channelEndpoint("https://test.aliyuncs.com@localhost/content", "https:", ["*.aliyuncs.com"]));
});

test("download revalidates redirects, strips cross-origin credentials and cancels an oversized stream", async () => {
  const requests: { host: string; auth: string | null; cookie: string | null }[] = [];
  let cancelled = false;
  const fetch: ChannelFetch = async (value, init) => {
    const url = new URL(value);
    const headers = new Headers(init?.headers);
    assert.equal(init?.redirect, "manual");
    requests.push({ host: url.hostname, auth: headers.get("authorization"), cookie: headers.get("cookie") });
    if (url.pathname === "/blocked") return new Response(null, { status: 302, headers: { location: "http://localhost/private" } });
    if (url.hostname === "files.slack.com") return new Response(null, {
      status: 302, headers: { location: "https://a.b.slack-edge.com/blob" },
    });
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(index++ ? 8 : 5)); },
      cancel() { cancelled = true; },
    });
    return new Response(stream);
  };
  const options = { hosts: ["files.slack.com", "*.slack-edge.com"], headers: { authorization: "Bearer stub", cookie: "private" }, maxBytes: 8 };
  await assert.rejects(downloadChannelMedia(fetch, "https://files.slack.com/file", options), { code: "INVALID_ARGUMENT" });
  assert.ok(cancelled);
  assert.deepEqual(requests, [{ host: "files.slack.com", auth: "Bearer stub", cookie: "private" }, { host: "a.b.slack-edge.com", auth: null, cookie: null }]);
  await assert.rejects(downloadChannelMedia(fetch, "https://files.slack.com/blocked", options), { code: "FAILED_PRECONDITION" });
  assert.equal(requests.length, 3);
});

test("media types, validated lengths and multipart headers follow the binary payload", async () => {
  assert.deepEqual(detectMimeAndKind(Buffer.from("\x02#!SILK_V3")), { kind: "audio", mimeType: "audio/silk" });
  assert.deepEqual(detectMimeAndKind(Buffer.from("<svg/>"), "image/svg+xml"), { kind: "file", mimeType: "image/svg+xml" });
  assert.ok(channelAttachmentsSchema.safeParse([{ kind: "file", mimeType: "text/plain", dataBase64: "YQ==", bytes: 1 }]).success);
  for (const dataBase64 of ["YQ==\n", "YR==", "YQ", "YQ@@"]) {
    assert.ok(!channelAttachmentsSchema.safeParse([{ kind: "file", mimeType: "text/plain", dataBase64 }]).success);
  }
  const { attachments } = await collectInboundMedia([{ kind: "audio", transcript: "voice", load: async () => { throw new Error("failed"); } }]);
  assert.equal(attachments[0].transcript, "voice");
  assert.equal(attachments[0].dataBase64, undefined);
  const { contentType, body } = encodeMultipartFormData([{ name: "file", filename: 'quote"\r\nx-inject: yes.png', data: Buffer.from([1, 2, 3]) }]);
  const form = await new Response(Readable.toWeb(Readable.from(body)), { headers: { "content-type": contentType } }).formData();
  const file = form.get("file");
  assert.ok(file && typeof file !== "string");
  assert.equal(file.name, "quote___x-inject: yes.png");
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from([1, 2, 3]));
});

test("an unexpected partial HTTP response is rejected before returning attachment bytes", async () => {
  const fetch: ChannelFetch = async () => new Response("partial", {
    status: 206, headers: { "content-range": "bytes 0-6/42" },
  });
  await assert.rejects(downloadChannelMedia(fetch, "https://files.slack.com/blob", { hosts: ["files.slack.com"] }),
    { code: "UNAVAILABLE", details: { status: 206 } });
});
