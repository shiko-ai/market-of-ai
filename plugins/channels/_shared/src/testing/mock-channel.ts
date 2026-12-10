import { strict as assert } from "node:assert";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, STATUS_CODES, type IncomingHttpHeaders } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getActiveResourcesInfo } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import type { TestContext } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import {
  CHANNEL_MANAGER_METHODS, CHANNEL_PROVIDER_METHODS, failedPrecondition,
  type ChannelBridgeInboundInput, type ChannelConfigGetResponse, type PluginContext,
  type PluginInstance, type PluginModule, type RpcCallContext,
} from "@vortex-of-ai/ai-law-contracts";
import { jsonObject, type WireObject } from "../socket-http.js";

const owner: RpcCallContext = { callerKind: "plugin", callerId: "shiko.as-ai-has-written" };

export async function until(check: () => unknown | Promise<unknown>, timeout = 3000) {
  const end = performance.now() + timeout;
  do {
    if (await check()) return;
    await delay(5);
  } while (performance.now() < end);
  assert.fail("Timed out waiting for the mock channel");
}

type MockRequest = { method?: string; url: URL; headers: IncomingHttpHeaders; body: Buffer; json: WireObject };
type MockReply = { status?: number; body?: WireObject | Buffer; headers?: Record<string, string> };
type MockHandlers = {
  http?(request: MockRequest): MockReply | Promise<MockReply>;
  upgrade?(url: URL): MockReply | undefined;
  connect?(socket: WebSocket): void;
};

const resources = () => getActiveResourcesInfo().filter(type => type === "Timeout" || /TCP|TLS/.test(type)).sort();
export const frame = (socket: WebSocket, data: WireObject) => socket.send(JSON.stringify(data));

export async function mockChannel(t: TestContext, handlers: MockHandlers) {
  const baseline = resources(), sockets = new Set<Socket>(), connections: WebSocket[] = [], upgrades: URL[] = [];
  const requests: MockRequest[] = [], errors: unknown[] = [];
  const home = await mkdtemp(join(tmpdir(), "shiko-test-channel-"));
  const ws = new WebSocketServer({ noServer: true });
  const http = createServer(async (incoming, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const request = { method: incoming.method, url: new URL(incoming.url!, apiBaseUrl), headers: incoming.headers,
        body, json: jsonObject(body.toString()) };
      requests.push(request);
      const reply = await handlers.http?.(request) ?? { status: 404 };
      response.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
      response.end(Buffer.isBuffer(reply.body) ? reply.body : reply.body && JSON.stringify(reply.body));
    } catch (error) {
      errors.push(error);
      response.writeHead(500, { connection: "close" }).end();
    }
  });
  http.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  http.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url!, gatewayUrl);
    upgrades.push(url);
    const reply = handlers.upgrade?.(url);
    if (reply) {
      const status = reply.status ?? 400;
      const headers = Object.entries(reply.headers ?? {}).map(([key, value]) => key + ": " + value);
      socket.end([`HTTP/1.1 ${status} ${STATUS_CODES[status]}`, "Content-Length: 0", "Connection: close", ...headers, "", ""].join("\r\n"));
      return;
    }
    ws.handleUpgrade(request, socket, head, connection => {
      connections.push(connection);
      connection.on("error", () => {});
      handlers.connect?.(connection);
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const { port } = http.address() as { port: number };
  const apiBaseUrl = `http://127.0.0.1:${port}`, gatewayUrl = `ws://127.0.0.1:${port}/gateway`;
  const vault = new Map<string, string>(), inbound: ChannelBridgeInboundInput[] = [], logs: string[] = [], events: unknown[] = [];
  let instance: PluginInstance | undefined, slug = "";
  let closed = false;
  async function dispose() {
    const current = instance;
    instance = undefined;
    await current?.dispose?.();
  }
  async function closeServer() {
    if (closed) return;
    closed = true;
    await Promise.all([
      new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve())),
      new Promise<void>((resolve, reject) => ws.close(error => error ? reject(error) : resolve())),
    ]);
  }
  t.after(async () => {
    await dispose();
    for (const socket of sockets) socket.destroy();
    await closeServer();
    await rm(home, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });

  const host: PluginContext["host"] = {
    async callCapability<T>(capability: string, method: string, params: Record<string, unknown> = {}, options?: { pluginId?: string }) {
      if (capability === "channel.bridge") {
        assert.equal(options?.pluginId, owner.callerId);
        assert.equal(method, "channelBridge.inbound");
        inbound.push(params as unknown as ChannelBridgeInboundInput);
        return { accepted: true } as T;
      }
      assert.equal(capability, "shiko.core");
      assert.equal(options?.pluginId, "vortex.core");
      const key = String(params.key);
      if (method === "secrets.status") return (params.keys as string[]).map(key => ({ key, configured: vault.has(key) })) as T;
      assert.ok(key.startsWith("plugins/shiko.channel-" + slug + "/"));
      if (method === "secrets.set") return vault.set(key, String(params.value)) as T;
      if (method === "secrets.delete") return vault.delete(key) as T;
      assert.equal(method, "secrets.readOwn");
      if (!vault.has(key)) throw failedPrecondition("Missing credential");
      return vault.get(key) as T;
    },
    listCapabilityProviders: name => name === "channel.bridge" ? [{ pluginId: owner.callerId, capability: { name, version: 1 } }] : [],
    listCapabilities: () => [],
    emitEvent: (topic, data) => { events.push({ topic, data }); },
    onEvent: () => () => {},
  };
  const log = (message: string, data?: Record<string, unknown>) => logs.push(JSON.stringify({ message, data }));
  const call = async <T = unknown>(method: string, params: Record<string, unknown> = {}, caller = owner) =>
    await instance!.methods![method](params, caller) as T;
  const config = (accountId = "default") => call<ChannelConfigGetResponse>("channel.config.get", { accountId });
  const bind = (chatId: string) => call("channel.bindings.upsert", { binding: { externalChatId: chatId, target: { kind: "secretary" } } });

  return {
    apiBaseUrl, gatewayUrl, requests, upgrades, connections, vault, inbound, call, config, bind,
    current: () => connections.at(-1)!,
    async activate(plugin: PluginModule, credentials: Record<string, string>, enabled = true) {
      const pluginId = plugin.manifest.id;
      slug = pluginId.slice("shiko.channel-".length);
      instance = await plugin.activate({ pluginId, homeDir: home, dataDir: home, configDir: home, cacheDir: home, host,
        logger: { debug: log, info: log, warn: log, error: log } });
      for (const method of [...CHANNEL_PROVIDER_METHODS, ...CHANNEL_MANAGER_METHODS]) {
        await assert.rejects(call(method, {}, { callerKind: "plugin", callerId: "shiko.unrelated" }), { code: "FORBIDDEN" });
      }
      await call("channel.accounts.create", { accountId: "default", secretaryId: "fixture-secretary" });
      await call("channel.config.save", { enabled, secrets: credentials });
      for (const [key, value] of Object.entries(credentials)) assert.equal(vault.get("plugins/" + pluginId + "/default:" + key), value);
    },
    async privateState(secrets: string[], ...additional: unknown[]) {
      const persisted = await readFile(join(home, "channels", slug + ".json"), "utf8");
      const output = persisted + JSON.stringify([await config(), logs, events, ...additional]);
      for (const secret of secrets) assert.ok(!output.includes(secret), "credential leaked through a public surface");
    },
    async free() {
      await dispose();
      await until(() => sockets.size === 0);
      assert.equal(ws.clients.size, 0);
      await closeServer();
      await until(() => JSON.stringify(resources()) === JSON.stringify(baseline));
    },
  };
}
