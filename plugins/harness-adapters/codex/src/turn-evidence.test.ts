import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { codexTurnEvidence } from "./turn-evidence.js";

test("Codex proves one turn's token rollup and call pairs from its native thread", async t => {
  const home = await mkdtemp(join(tmpdir(), "codex-evidence-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "sessions"));
  const path = join(home, "sessions", "rollout-thread.jsonl");
  const row = (type: string, payload: object) => ({ type, payload });
  const event = (type: string) => row("event_msg", { type, turn_id: "turn" });
  const usage = (response_id: string, input_tokens: number, cumulative: number) => row("token_usage_record", {
    turn_id: "turn", thread_id: "thread", response_id, usage: { input_tokens }, turn_token_usage: { input_tokens: cumulative },
  });
  const log = [
    row("session_meta", { id: "thread" }), event("task_started"), usage("one", 5, 5), usage("one", 5, 5),
    row("response_item", { type: "function_call", call_id: "call", name: "exec" }),
    row("response_item", { type: "function_call_output", call_id: "call" }),
    ...[["commentary", "I will verify the result."], ["final_answer", '{"report.md":"done"}']].map(([phase, text]) =>
      row("response_item", { type: "message", role: "assistant", phase, content: [{ type: "output_text", text }] })),
  ];
  const store = (total: number, last_agent_message = '{"report.md":"done"}') => writeFile(path,
    [...log, usage("two", 15, total), row("event_msg", { type: "task_complete", turn_id: "turn", last_agent_message })]
      .map(value => JSON.stringify(value)).join("\n") + "\n");
  await store(20);
  const metering = {
    turnUsage: { source: "codex_native_jsonl_dedup_response_id", responseIds: ["one", "two"], inputTokens: 20 },
    toolObservable: true, toolCalls: [{ callId: "call", name: "exec", status: "completed", sourceLine: 5, outputLine: 6 }],
  };
  assert.deepEqual(await codexTurnEvidence(home, path, "thread", "turn"), { ...metering, finalAnswer: '{"report.md":"done"}' });
  await store(20, "Not the final message.");
  assert.deepEqual(await codexTurnEvidence(home, path, "thread", "turn"), metering);
  await store(19);
  assert.deepEqual(await codexTurnEvidence(home, path, "thread", "turn"), {});
});
import type { HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";
import { handleTurnNotification, type PendingTurn } from "./turn-events.js";

test("Codex separates agent messages without splitting chunks or repeating completed items", () => {
  const pending: PendingTurn = { messageId: "message", turnId: "turn", turnIdReady: Promise.resolve("turn"),
    text: "", stepStartedAt: 0, resolve() {}, reject() {}, resolveTurnId() {} };
  const output: string[] = [];
  const emit = (event: HarnessTurnEvent) => { if (event.type === "text-delta") output.push(event.delta); };
  const send = (method: string, params: Record<string, unknown>) =>
    handleTurnNotification(method, params, "thread", pending, emit, () => {}, async () => {});
  send("agentMessage/delta", { delta: "Fi" });
  send("item/agentMessage/delta", { itemId: "one", delta: "rst" });
  send("item/completed", { item: { type: "agentMessage", id: "one", text: "First" } });
  send("item/agentMessage/delta", { itemId: "two", delta: "Sec" });
  send("item/agentMessage/delta", { itemId: "two", delta: "ond" });
  send("item/completed", { item: { type: "agentMessage", id: "two", text: "Second" } });
  send("item/completed", { item: { type: "agentMessage", id: "three", text: "\n\nThird" } });
  assert.equal(pending.text, "First\n\nSecond\n\nThird");
  assert.equal(output.join(""), pending.text);
});
