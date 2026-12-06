import { existsSync, fstatSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { JsonRpcPeer, LineTransport, findPathExecutables, runProcess } from "@vortex-of-ai/ai-tide-core";
import { isVortexError, unavailable } from "@vortex-of-ai/ai-law-contracts";

import { desktopDeliveryTimeout, desktopDeliveryUnconfirmed, desktopDisconnected, desktopNotConnected, desktopRefused, desktopTimeout } from "./desktop-errors.js";
import { isAntigravityTurnInput, readTranscriptHistory, readTranscriptRange, transcriptFile } from "./transcript-file.js";
import { readAntigravityNativeCursor, readAntigravityTurnEvidence } from "./turn-evidence.js";
import { adapterVersion } from "./adapter-version.js";

const socketPath = process.argv[2];
if (!socketPath) {
  console.error("Usage: sidecar-bridge <socketPath>");
  process.exit(1);
}

async function callConversationService<T = unknown>(
  method: string,
  body: Record<string, unknown>,
): Promise<T> {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  const creating = method === "CreateConversation";
  if (!address) throw unavailable(desktopNotConnected, creating ? { code: "NOT_SENT" } : undefined);
  const url = address.startsWith("http://") || address.startsWith("https://")
    ? `${address}/product.v1.ConversationService/${method}`
    : `http://${address}/product.v1.ConversationService/${method}`;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        ...(csrf ? { "x-antigravity-csrf-token": csrf } : {}),
      },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(20_000)]),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw unavailable("Antigravity 桌面端未能完成请求，请确认桌面端处于就绪状态后重试。", { status: response.status });
    }
    return await response.json() as T;
  } catch (error) {
    if (isVortexError(error)) throw error;
    const failure = error as Error & { code?: string; cause?: { code?: string } };
    const code = failure.cause?.code ?? failure.code;
    if (code === "ECONNREFUSED") {
      // Let the JSON-RPC response enter the socket's write queue before closing it.
      setImmediate(() => stop(true));
      throw unavailable(desktopRefused, { code: creating ? "NOT_SENT" : "ECONNREFUSED" });
    }
    if (failure.name === "TimeoutError" || failure.name === "AbortError" || code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") {
      throw unavailable(desktopTimeout);
    }
    if (code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET") throw unavailable(desktopDisconnected);
    throw unavailable(desktopRefused);
  }
}

async function resolveAgentApi(): Promise<string> {
  if (process.env.SHIKO_AGENTAPI_PATH) return process.env.SHIKO_AGENTAPI_PATH;
  const fromPath = (await findPathExecutables(["agentapi"]))[0];
  if (fromPath) return fromPath;
  return join(homedir(), ".gemini", "antigravity", "bin", "agentapi");
}

function bindHandlers(peer: JsonRpcPeer): void {
  peer.onRequest("bridge.ping", () => ({
    ok: true,
    adapterVersion,
    hasServer: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
    antigravityEnvKeys: Object.keys(process.env).filter((k) => k.startsWith("ANTIGRAVITY_")).sort(),
  }));

  peer.onRequest("conversation.create", async (p) => {
    const body: Record<string, unknown> = {};
    if (typeof p.projectId === "string" && p.projectId) body.projectId = p.projectId;
    if (typeof p.title === "string" && p.title) body.title = p.title;
    if (typeof p.model === "string" && p.model) body.model = p.model;
    if (Array.isArray(p.tags)) body.tags = p.tags;
    if (typeof p.prompt === "string" && p.prompt) body.prompt = [{ text: p.prompt }];
    const res = await callConversationService<{ conversation?: Record<string, unknown> }>(
      "CreateConversation",
      body,
    );
    const conv = res.conversation ?? (res as unknown as Record<string, unknown>);
    const id = typeof conv?.id === "string" ? conv.id : "";
    if (!id) throw new Error("Antigravity CreateConversation did not return an id.");
    return { conversationId: id, conversation: conv };
  });

  peer.onRequest("conversation.get", async (p) => {
    const conversationId = String(p.conversationId ?? "").trim();
    if (!conversationId) throw new Error("conversationId is required.");
    return callConversationService("GetConversation", { conversationId });
  });

  peer.onRequest("conversation.send", async (p) => {
    const conversationId = String(p.conversationId ?? "").trim();
    const text = String(p.text ?? "");
    if (!conversationId || !text.trim()) throw new Error("conversationId and text are required.");
    const args = ["send-message"];
    if (typeof p.title === "string" && p.title.trim()) args.push(`--title=${p.title.trim()}`);
    args.push("--", conversationId, text);
    const bin = await resolveAgentApi();
    const res = await runProcess(bin, args, { env: process.env, timeoutMs: 25_000, signal: lifetime.signal });
    if (res.timedOut) throw unavailable(desktopDeliveryTimeout);
    if (res.code !== 0) throw unavailable(desktopDeliveryUnconfirmed);
    return { submitted: true };
  });

  const transcriptFor = (p: Record<string, unknown>, full?: boolean) =>
    transcriptFile(String(p.conversationId ?? ""), typeof p.dataDir === "string" ? p.dataDir : undefined, full);
  peer.onRequest("conversation.transcript", async (p) => {
    const offset = typeof p.offset === "number" ? p.offset : undefined;
    const full = typeof p.full === "boolean" ? p.full : undefined;
    const file = transcriptFor(p, full);
    const scope = isAntigravityTurnInput(p.turnInput) && typeof p.turnPayload === "string"
      ? { input: p.turnInput, payload: p.turnPayload, inputSeen: p.turnInputSeen === true } : undefined;
    if (!scope && (p.turnInput !== undefined || p.turnPayload !== undefined || p.turnInputSeen !== undefined)) {
      return { content: "", size: offset ?? 0, truncated: false, turnState: "unconfirmed" };
    }
    const result = await readTranscriptRange(file, offset, p.statOnly === true, scope);
    return { ...result, full: full ?? (result.size > 0 || existsSync(file) ? basename(file) === "transcript_full.jsonl" : undefined) };
  });
  peer.onRequest("conversation.history", (p) => readTranscriptHistory(transcriptFor(p), {
    limit: typeof p.limit === "number" ? p.limit : undefined,
    beforeId: typeof p.beforeId === "string" ? p.beforeId : undefined,
  }));
  peer.onRequest("conversation.nativeTranscriptCursor", async (p) => (
    await readAntigravityNativeCursor(String(p.conversationId ?? ""), typeof p.dataDir === "string" ? p.dataDir : undefined)
      .catch(() => undefined)
  ) ?? null);
  peer.onRequest("conversation.turnEvidence", async (p) => {
    if (!isAntigravityTurnInput(p.input) || typeof p.payload !== "string") return {};
    return (await readAntigravityTurnEvidence(
      String(p.conversationId ?? ""), typeof p.dataDir === "string" ? p.dataDir : undefined, p.input, p.payload, p.baseline,
    ).catch(() => undefined)) ?? {};
  });
}

const lifetime = new AbortController();
const initialParent = process.ppid;
let activeSocket: Socket | undefined;

function stop(flush = false) {
  lifetime.abort();
  clearInterval(watchParent);
  if (pipedInput) process.stdin.pause();
  if (flush) activeSocket?.end(() => activeSocket?.destroy());
  else activeSocket?.destroy();
}

function hasPipedInput() {
  try {
    const input = fstatSync(0);
    return input.isFIFO() || input.isSocket();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EBADF") throw error;
    return false;
  }
}

const pipedInput = hasPipedInput();
process.once("SIGTERM", () => stop());
process.once("SIGINT", () => stop());
if (pipedInput) {
  process.stdin.once("end", () => stop());
  process.stdin.once("close", () => stop());
  process.stdin.resume();
}
const watchParent = initialParent > 1 ? setInterval(() => {
  if (process.ppid !== initialParent) { stop(); return; }
  try { process.kill(initialParent, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") stop(); }
}, 5000).unref() : undefined;

while (!lifetime.signal.aborted) {
  await new Promise<void>((done) => {
    const socket = activeSocket = connect(socketPath);
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      activeSocket = undefined;
      done();
    };
    socket.once("connect", () => {
      const transport = new LineTransport({ input: socket, output: socket, onClose: finish });
      const peer = new JsonRpcPeer(transport);
      bindHandlers(peer);
      peer.notify("bridge.hello", { pid: process.pid, adapterVersion });
    });
    socket.once("error", finish);
    socket.once("close", finish);
  });
  if (!lifetime.signal.aborted) await delay(1_500, undefined, { signal: lifetime.signal }).catch(() => undefined);
}
