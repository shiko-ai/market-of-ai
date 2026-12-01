import { connect, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";

const socketPath = process.argv[2];
const serverName = process.argv[3] || "shiko-group-chat";
if (!socketPath) {
  console.error("Usage: mcp-bridge <socketPath> [serverName]");
  process.exit(1);
}

let activeSocket: Socket | undefined;
let connecting: Promise<Socket | undefined> | undefined;
let stdinClosed = false;
let needsListChanged = false;

function openSocket(): Promise<Socket | undefined> {
  if (activeSocket && !activeSocket.destroyed && activeSocket.writable) return Promise.resolve(activeSocket);
  return (connecting ??= new Promise<Socket | undefined>((resolve) => {
    const socket = connect(socketPath);
    let settled = false;
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    const settle = (value: Socket | undefined) => {
      if (settled) return;
      settled = true;
      connecting = undefined;
      resolve(value);
    };
    const timer = setTimeout(() => {
      socket.destroy();
      settle(undefined);
    }, 1_000);
    socket.once("connect", () => {
      clearTimeout(timer);
      activeSocket = socket;
      if (needsListChanged) {
        needsListChanged = false;
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }) + "\n");
      }
      settle(socket);
    });
    socket.on("data", (chunk) => {
      buffer += decoder.write(chunk);
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) process.stdout.write(line + "\n");
      }
    });
    const onDown = () => {
      clearTimeout(timer);
      if (activeSocket === socket) {
        activeSocket = undefined;
        needsListChanged = true;
      }
      settle(undefined);
    };
    socket.once("error", onDown);
    socket.once("close", onDown);
  }));
}

function fallbackResponse(rpc: Record<string, unknown>): Record<string, unknown> | null {
  const id = rpc.id;
  if (id === undefined) return null;
  if (rpc.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: serverName, version: "0.1.0" },
      },
    };
  }
  if (rpc.method === "tools/list") {
    needsListChanged = true;
    return { jsonrpc: "2.0", id, result: { tools: [] } };
  }
  if (rpc.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32000, message: "No active Shiko session is attached to this conversation." },
  };
}

// Keep a background reconnect loop so Shiko daemon restarts immediately deliver notifications/tools/list_changed.
const reconnectTimer = setInterval(() => {
  if (!stdinClosed && !activeSocket) void openSocket();
}, 2_000);
reconnectTimer.unref();
void openSocket();

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => {
  stdinClosed = true;
  clearInterval(reconnectTimer);
  activeSocket?.destroy();
});
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  void (async () => {
    let rpc: Record<string, unknown>;
    try {
      rpc = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    const socket = await openSocket();
    if (socket && !socket.destroyed && socket.writable) {
      socket.write(trimmed + "\n");
      return;
    }
    const fallback = fallbackResponse(rpc);
    if (fallback) process.stdout.write(JSON.stringify(fallback) + "\n");
  })();
});
