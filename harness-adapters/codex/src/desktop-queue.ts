import { codexHistoryHome, codexTurnMessages, codexTurnModels } from "./history.js";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { unavailable, type HarnessLaunchPlan, type HarnessTurnEvent, type HarnessTurnResult } from "@vortex-of-ai/ai-law-contracts";
import { JsonRpcPeer, runProcess } from "@vortex-of-ai/ai-tide-core";
import { asRecord, asString } from "./app-server.js";

function turnHasUserText(turn: Record<string, unknown>, text: string): boolean {
  const items = Array.isArray(turn.items) ? turn.items : [];
  return items.some((rawItem) => {
    const item = asRecord(rawItem);
    if (item?.type !== "userMessage" || !Array.isArray(item.content)) return false;
    const chunks = item.content.map((block) => asRecord(block)?.text);
    return chunks.filter((chunk): chunk is string => typeof chunk === "string").join("").trim() === text;
  });
}

function turnAgentText(turn: Record<string, unknown>): string {
  const items = Array.isArray(turn.items) ? turn.items : [];
  const chunks: string[] = [];
  for (const rawItem of items) {
    const item = asRecord(rawItem);
    if (item?.type === "agentMessage" && typeof item.text === "string" && item.text) {
      chunks.push(item.text);
    }
  }
  return chunks.join("\n").trim();
}

export async function queueCodexMessage(launch: HarnessLaunchPlan, nativeSessionId: string, text: string, signal?: AbortSignal): Promise<void> {
  const queued = await runProcess(
    launch.command,
    ["queue", "--thread", nativeSessionId, `--message=${text}`],
    { cwd: launch.cwd, env: launch.env, timeoutMs: 15_000, signal },
  );
  if (queued.code !== 0 || queued.error || queued.timedOut) {
    throw unavailable(`codex queue failed: ${(queued.stderr || queued.stdout || queued.error || "").trim().slice(0, 300)}`);
  }
}

export async function readQueuedTurn(
  peer: JsonRpcPeer, launch: HarnessLaunchPlan, nativeSessionId: string, trimmed: string, messageId: string,
  pollIntervalMs: number, signal: AbortSignal | undefined, isClosed: () => boolean, onQueued: () => void,
  emit: (event: HarnessTurnEvent) => void,
): Promise<{ result: HarnessTurnResult; interrupted: boolean }> {
  const before = asRecord(
    await peer.call("thread/read", { threadId: nativeSessionId, includeTurns: true }),
  );
  const beforeTurns = Array.isArray(asRecord(before?.thread)?.turns)
    ? (asRecord(before?.thread)?.turns as unknown[]).length
    : 0;

  if (isClosed()) throw unavailable("Codex session is closed.");
  await queueCodexMessage(launch, nativeSessionId, trimmed, signal);
  onQueued();

  const streamed = new Map<string, string>();
  const tools = new Map<string, string>();
  let hasText = false;
  while (!isClosed() && !peer.isClosed) {
    signal?.throwIfAborted();
    await delay(pollIntervalMs);
    if (isClosed() || peer.isClosed) break;
    const raw = asRecord(
      await peer.call("thread/read", { threadId: nativeSessionId, includeTurns: true }),
    );
    const turns = Array.isArray(asRecord(raw?.thread)?.turns)
      ? (asRecord(raw?.thread)?.turns as unknown[])
      : [];
    const candidates = turns
      .slice(beforeTurns)
      .map((t) => asRecord(t))
      .filter((t): t is Record<string, unknown> => t !== null);
    const matchIndex = candidates.findIndex((turn) => turnHasUserText(turn, trimmed));
    if (matchIndex === -1) continue;
    const matched = candidates[matchIndex];
    for (const { id, role, parts } of codexTurnMessages(matched)) {
      if (role !== "assistant") continue;
      const part = parts[0];
      if (part.type === "text" || part.type === "reasoning") {
        const previous = streamed.get(id) ?? "";
        if (!part.text.startsWith(previous) || part.text === previous) continue;
        const prefix = part.type === "text" && !previous && hasText ? "\n" : "";
        const delta = prefix + part.text.slice(previous.length);
        streamed.set(id, part.text);
        if (part.type === "text") hasText = true;
        emit({ type: part.type === "text" ? "text-delta" : "reasoning-delta", messageId, delta });
      } else if (part.type === "tool") {
        const revision = JSON.stringify(part);
        if (tools.get(id) === revision) continue;
        tools.set(id, revision);
        const { callId, name, status, input, output } = part;
        emit({ type: "tool-update", messageId, callId, name, status: status ?? "running", input, output });
      }
    }
    const status = asString(matched.status);
    // An external reader's `thread/read` reports an active in-progress turn as "interrupted"
    // until the writer flushes its completion event; only accept "interrupted" if a newer turn followed.
    const definitelyInterrupted = status === "interrupted" && matchIndex < candidates.length - 1;
    if (status !== "completed" && status !== "failed" && !definitelyInterrupted) continue;

    const complete = status === "completed";
    const interrupted = status === "interrupted";
    const replyText = turnAgentText(matched);
    const errDetail = asString(asRecord(matched.error)?.message);
    const errorMessage = complete
      ? undefined
      : interrupted
        ? "Turn interrupted."
        : errDetail ?? "Codex turn failed.";
    const turnId = asString(matched.id);
    const models = complete && turnId ? await codexTurnModels(codexHistoryHome({ env: launch.env }),
      asRecord(raw?.thread)?.path, nativeSessionId) : undefined;
    const observedModel = turnId ? models?.final.get(turnId) : undefined;
    const result: HarnessTurnResult = {
      messageId,
      nativeSessionId: nativeSessionId,
      accepted: true,
      complete,
      ...(replyText ? { text: replyText } : {}),
      ...(observedModel ? { observedModel } : {}),
      ...(errorMessage ? { error: errorMessage } : {}),
    };
    return { result, interrupted };
  }

  throw unavailable("Could not match the queued turn in Codex Desktop; delivery status is unverified.", {
    code: "DELIVERY_UNVERIFIED",
    engineName: "Codex",
    deliveryUncertain: true,
  });
}
