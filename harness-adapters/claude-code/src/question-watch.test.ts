import * as assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";
import { ClaudeTurnStream } from "./transcript.js";

test("ClaudeTurnStream refreshes delayed AskUserQuestion input, emits one warn, and cancels on close/reset", async () => {
  const notices: Extract<HarnessTurnEvent, { type: "notice" }>[] = [];
  const stream = new ClaudeTurnStream((e) => { if (e.type === "notice") notices.push(e); }, undefined, 35);
  const target = { text: "" };
  const start = (id: string, name: string) => stream.consume(
    { type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", id, name, input: {} } } }, "m1", target);
  start("q1", "AskUserQuestion");
  start("q-fast", "AskUserQuestion");
  start("read", "Read");
  await delay(10);
  stream.consume({ type: "assistant", message: { content: [{ type: "tool_use", id: "q1", name: "AskUserQuestion",
    input: { questions: [{ question: "Ship 0.3.4?", options: [{ label: "Yes", description: "Now" }, { label: "Wait" }] }] } }] } }, "m1", target);
  stream.consume({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "q-fast", content: "ok" }] } }, "m1", target);
  await delay(45);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, "warn");
  assert.match(notices[0].text, /Ship 0\.3\.4\?[\s\S]*Yes（Now）[\s\S]*Wait/);
  start("q-reset", "AskUserQuestion");
  stream.reset();
  await delay(50);
  assert.equal(notices.length, 1);
});
