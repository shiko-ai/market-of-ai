import { request as httpRequest } from "node:http";
import { Agent, request as httpsRequest, type RequestOptions } from "node:https";
import { Readable, type Duplex } from "node:stream";
import { failedPrecondition, type NetworkEgressEndpoint, type PluginHostBridge } from "@vortex-of-ai/ai-law-contracts";
import { openProxyConnection, stripIpv6Brackets } from "@vortex-of-ai/ai-tide-core/net";
import { abortable } from "./socket-http.js";

const egressMethod = "network.egress.endpoint";
const corePluginId = "vortex.core";
const handshakeMs = 15_000;
type EgressHost = Pick<PluginHostBridge, "callCapability" | "listCapabilityProviders">;
type NodeId = string | null | undefined;
type GetNodeId = () => NodeId | Promise<NodeId>;
type ChannelRequest = Pick<RequestInit, "method" | "headers" | "signal" | "redirect"> & { body?: string | Buffer<ArrayBuffer> };
export type ChannelFetch = (url: string | URL, init?: ChannelRequest) => Promise<Response>;

function hasEgress(host: EgressHost) {
  return typeof host.callCapability === "function" && host.listCapabilityProviders("shiko.core")
    .some(({ pluginId, capability }) => pluginId === corePluginId && capability.methods?.includes(egressMethod));
}

function isLoopback(hostname: string) {
  const host = stripIpv6Brackets(hostname);
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

export async function resolveChannelEgress(host: EgressHost, nodeId?: string | null) {
  if (!hasEgress(host)) return;
  return host.callCapability<NetworkEgressEndpoint>("shiko.core", egressMethod, nodeId ? { nodeId } : {}, { pluginId: corePluginId });
}

async function channelProxy(host: EgressHost, getNodeId: GetNodeId, target: URL, signal?: AbortSignal) {
  if (isLoopback(target.hostname)) return;
  const nodeId = await abortable(Promise.resolve(getNodeId()), signal);
  signal?.throwIfAborted();
  const endpoint = await abortable(resolveChannelEgress(host, nodeId), signal);
  if (!endpoint || endpoint.mode === "direct") return;
  const proxy = new URL(endpoint.url);
  if (proxy.protocol !== "http:" || !isLoopback(proxy.hostname) || proxy.username || proxy.password) {
    throw failedPrecondition("Expected a credential-free local egress endpoint.");
  }
  return proxy.href;
}

async function openTunnel(target: URL, proxy: string, signal?: AbortSignal) {
  const { socket } = await openProxyConnection(target, { mode: "custom", url: proxy }, handshakeMs, signal, { alwaysConnect: true });
  if (signal?.aborted) {
    socket.destroy();
    signal.throwIfAborted();
  }
  return socket;
}

export async function channelFetch(host: EgressHost, getNodeId: GetNodeId, url: string | URL, init: ChannelRequest = {}) {
  const target = new URL(url);
  const signal = init.signal ?? undefined;
  signal?.throwIfAborted();
  const proxy = await channelProxy(host, getNodeId, target, signal);
  if (!proxy) return fetch(url, init);

  const headers = new Headers(init.headers);
  headers.set("accept-encoding", "identity");
  if (init.body !== undefined) headers.set("content-length", String(Buffer.byteLength(init.body)));
  const socket = await openTunnel(target, proxy, signal);
  const send = target.protocol === "https:" ? httpsRequest : httpRequest;
  try {
    return await new Promise<Response>((resolve, reject) => {
      const request = send(target, {
        method: init.method, headers: Object.fromEntries(headers), signal, createConnection: () => socket,
      }, response => {
        const status = response.statusCode!;
        if ([301, 302, 303, 307, 308].includes(status) && init.redirect !== "manual") {
          request.destroy();
          reject(new TypeError("Channel API returned an unexpected redirect."));
          return;
        }
        const responseHeaders = new Headers();
        for (let i = 0; i < response.rawHeaders.length; i += 2) {
          responseHeaders.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
        }
        const bodyless = request.method === "HEAD" || [204, 205, 304].includes(status);
        if (bodyless) response.resume();
        const body = bodyless ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>;
        resolve(new Response(body, { status, statusText: response.statusMessage, headers: responseHeaders }));
      });
      request.once("error", reject);
      request.end(init.body);
    });
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export function createChannelProxyAgent(host: EgressHost, getNodeId: GetNodeId, signal: AbortSignal): Agent | undefined {
  if (!hasEgress(host)) return;
  return new class extends Agent {
    override createConnection(options: RequestOptions, callback?: (error: Error | null, stream: Duplex) => void) {
      if (!callback) throw new TypeError("Channel agent requires a connection callback.");
      const hostname = stripIpv6Brackets(options.host ?? options.hostname ?? "localhost");
      const authority = hostname.includes(":") ? "[" + hostname + "]" : hostname;
      const target = new URL("https://" + authority + ":" + (options.port ?? 443));
      const connect = async () => {
        const proxy = await channelProxy(host, getNodeId, target, signal);
        signal.throwIfAborted();
        return proxy ? openTunnel(target, proxy, signal) : super.createConnection(options)!;
      };
      void connect().then(socket => callback(null, socket), error => callback(error, undefined as never));
      return undefined;
    }
  }({ keepAlive: false });
}
