import assert from "node:assert/strict";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { Duplex } from "node:stream";

class MemorySocket extends Duplex {
  _read() {}
  _write(chunk, _encoding, done) {
    this.peer.push(chunk);
    done();
  }
  _final(done) { this.peer.push(null); done(); }
  setTimeout() { return this; }
  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  destroySoon() { this.end(); }
}

// Exercise the normal HTTP parsers and both gateway hops without opening a socket.
export function memoryHttp(t) {
  const listeners = new Map();
  let nextPort = 15300;
  t.mock.method(http.Server.prototype, "listen", function (_port, hostname) {
    assert.equal(hostname, "127.0.0.1");
    const port = nextPort++;
    listeners.set(port, this);
    Object.defineProperty(this, "listening", { get: () => listeners.has(port) });
    this.address = () => ({ address: hostname, family: "IPv4", port });
    this.close = done => { listeners.delete(port); done?.(); };
    queueMicrotask(() => this.emit("listening"));
    return this;
  });
  const original = http.request;
  t.mock.method(http, "request", (url, options) => {
    const address = new URL(url);
    const listener = listeners.get(Number(address.port));
    assert.ok(address.hostname === "127.0.0.1" && listener, "Unexpected external request " + address.origin);
    const agent = new http.Agent();
    agent.createConnection = () => {
      const client = new MemorySocket(), server = new MemorySocket();
      client.peer = server;
      server.peer = client;
      client.on("close", () => server.destroy());
      server.on("close", () => client.destroy());
      listener.emit("connection", server);
      return client;
    };
    return original(url, { ...options, agent });
  });
  syncBuiltinESMExports();
  return () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  };
}

export async function post(url, headers, payload) {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const request = http.request(url, {
      method: "POST", headers: { ...headers, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    });
    request.once("error", reject);
    request.once("response", async res => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) });
      } catch (error) {
        reject(error);
      }
    });
    request.end(body);
  });
}
