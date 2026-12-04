import * as assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";
import { LineTransport } from "@vortex-of-ai/ai-tide-core";
import { ClaudeQuotaTracker } from "./quota.js";
import { ClaudeStreamSession } from "./session.js";
import { ClaudeTurnStream } from "./transcript.js";

const limit = (rateLimitType: string, status: string, utilization?: number) =>
  ({ type: "rate_limit_event", rate_limit_info: { status, rateLimitType, utilization } });

test("Claude merges native windows and distinguishes warnings, rejected limits, 429 and overload", () => {
  const tracker = new ClaudeQuotaTracker(), now = Date.UTC(2026, 0, 1);
  const unlabelled = tracker.consumeRateLimitEvent({ rate_limit_info: { status: "allowed", utilization: 0.85 } }, now);
  assert.deepEqual([unlabelled?.state, tracker.consumeRateLimitEvent(limit("five_hour", "allowed", 0.425), now)?.windows?.[0].usedPercent], ["low", 42.5]);
  assert.deepEqual(tracker.consumeRateLimitEvent({ rate_limits: { seven_day: { utilization: 35 } } }, now)?.windows,
    [{ key: "5h", usedPercent: 42.5 }, { key: "7d", usedPercent: 35 }]);
  const weeklyReset = Date.UTC(2026, 0, 8);
  const warning = { ...limit("seven_day", "allowed_warning").rate_limit_info, resetsAt: weeklyReset };
  assert.equal(tracker.consumeRateLimitEvent({ rate_limit_info: warning }, now)?.state, "low");
  const short = { ...limit("five_hour", "allowed", 0.2).rate_limit_info, resetsAt: now + 60_000 };
  const merged = tracker.consumeRateLimitEvent({ rate_limit_info: short }, now);
  assert.deepEqual([merged?.state, merged?.resetsAt], ["low", new Date(weeklyReset).toISOString()]);
  assert.equal(tracker.consumeRateLimitEvent(limit("five_hour", "rejected"), now)?.windows?.[0].usedPercent, 100);
  const error = tracker.consumeRateLimitError({ retry_after: 60 }, "HTTP 429 fixture payload", now);
  assert.deepEqual([error?.source, error?.resetsAt, error?.message], ["runtime-error", "2026-01-01T00:01:00.000Z", "HTTP 429 fixture payload"]);
  assert.equal(tracker.consumeRateLimitError({ retry_after: 60 }, "HTTP 429", now), null);
  assert.equal(tracker.consumeRateLimitError({ error: "overloaded" }, "HTTP 529", now), null);
});

const monthlyLimit = "API Error: Request rejected (429) · OpenCode Go usage limit reached (monthly, resets in 5d 17h)";

test("Claude reports the actual upstream reason and uses a finite cooldown", () => {
  const now = Date.UTC(2026, 0, 1);
  for (const [message, cooldown] of [
    ["HTTP 429", 60_000],
    [monthlyLimit, (5 * 24 + 17) * 3_600_000],
    ["API Error: 429 resets in 2h 5m", 7_500_000],
    ["Rate limit exceeded, resets in 8m", 480_000],
  ] as const) {
    const quota = new ClaudeQuotaTracker().consumeRateLimitError({}, message, now);
    assert.deepEqual([quota?.state, quota?.resetsAt, quota?.message], ["exhausted", new Date(now + cooldown).toISOString(), message]);
  }
  assert.equal(new ClaudeQuotaTracker().consumeRateLimitError({}, "API Error: invalid input at line 429", now), null);
});

test("Claude accepts stream-json quota before a turn and suppresses native quota on gateway routes", async t => {
  const now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, "now", () => now);
  for (const isGateway of [false, true]) {
    const input = new PassThrough(), output = new PassThrough();
    const tempDir = await mkdtemp(join(tmpdir(), "claude-quota-"));
    const session = new ClaudeStreamSession({ child: new ChildProcess(), transport: new LineTransport({ input, output }),
      nativeSessionId: "native", configDir: tempDir, tempDir, isGateway });
    t.after(() => session.close());
    const project = join(tempDir, "projects", "fixture");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, "native.jsonl"), "日志");
    assert.equal(await session.fileSize(), Buffer.byteLength("日志"));
    const events: Array<[string, string | undefined, string | undefined]> = [];
    session.onQuota(quota => events.push([quota.source, quota.resetsAt, quota.message]));
    const write = (row: object) => input.write(JSON.stringify(row) + "\n");
    write(limit("five_hour", "allowed", 0.5));
    const turn = session.send("fixture");
    write({ type: "assistant", error: "rate_limit" });
    write({ type: "result", is_error: true, result: monthlyLimit, retry_after: 120 });
    await turn;
    assert.deepEqual(events, isGateway ? [] :
      [["harness-event", undefined, undefined], ["runtime-error", new Date(now + 60_000).toISOString(), undefined],
        ["runtime-error", new Date(now + 120_000).toISOString(), monthlyLimit]]);
  }
});

test("ClaudeTurnStream refreshes delayed AskUserQuestion input, warns once, and clears on reset", async () => {
  const notices: Extract<HarnessTurnEvent, { type: "notice" }>[] = [], target = { text: "" };
  const stream = new ClaudeTurnStream((e) => { if (e.type === "notice") notices.push(e); }, undefined, 35);
  const start = (id: string, name: string) => stream.consume(
    { type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", id, name, input: {} } } }, "m1", target);
  start("q1", "AskUserQuestion"); start("q-fast", "AskUserQuestion"); start("read", "Read");
  await delay(10);
  stream.consume({ type: "assistant", message: { content: [{ type: "tool_use", id: "q1", name: "AskUserQuestion",
    input: { questions: [{ question: "Ship 0.3.4?", options: [{ label: "Yes", description: "Now" }, { label: "Wait" }] }] } }] } }, "m1", target);
  stream.consume({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "q-fast", content: "ok" }] } }, "m1", target);
  await delay(45);
  assert.deepEqual([notices.length, notices[0]?.level], [1, "warn"]);
  assert.match(notices[0].text, /Ship 0\.3\.4\?[\s\S]*Yes（Now）[\s\S]*Wait[\s\S]*请在 Shiko 中断本轮后，直接以文字回复你的选择。$/);
  start("q-reset", "AskUserQuestion"); stream.reset(); await delay(50); assert.equal(notices.length, 1);
});
