import * as assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { LineTransport } from "@vortex-of-ai/ai-tide-core";
import { ClaudeQuotaTracker } from "./quota.js";
import { ClaudeStreamSession } from "./session.js";

const limit = (rateLimitType: string, status: string, utilization?: number) =>
  ({ type: "rate_limit_event", rate_limit_info: { status, rateLimitType, utilization } });

test("Claude merges native windows and distinguishes warnings, rejected limits, 429 and overload", () => {
  const tracker = new ClaudeQuotaTracker(), now = Date.UTC(2026, 0, 1);
  const unlabelled = tracker.consumeRateLimitEvent({ rate_limit_info: { status: "allowed", utilization: 0.85 } }, now);
  assert.deepEqual([unlabelled?.state, tracker.consumeRateLimitEvent(limit("five_hour", "allowed", 0.425), now)?.windows?.[0].usedPercent], ["low", 42.5]);
  assert.deepEqual(tracker.consumeRateLimitEvent({ rate_limits: { seven_day: { utilization: 35 } } }, now)?.windows,
    [{ key: "5h", usedPercent: 42.5 }, { key: "7d", usedPercent: 35 }]);
  assert.equal(tracker.consumeRateLimitEvent(limit("seven_day_sonnet", "allowed_warning"), now)?.state, "low");
  assert.equal(tracker.consumeRateLimitEvent(limit("five_hour", "rejected"), now)?.windows?.[0].usedPercent, 100);
  const error = tracker.consumeRateLimitError({ retry_after: 60 }, "HTTP 429 fixture payload", now);
  assert.deepEqual([error?.source, error?.resetsAt, error?.message], ["runtime-error", "2026-01-01T00:01:00.000Z", "Claude Code 触发限流（429）"]);
  assert.equal(tracker.consumeRateLimitError({ error: "overloaded" }, "HTTP 529", now), null);
});

test("Claude accepts stream-json quota before a turn and suppresses native quota on gateway routes", async t => {
  for (const isGateway of [false, true]) {
    const input = new PassThrough(), output = new PassThrough();
    const tempDir = await mkdtemp(join(tmpdir(), "claude-quota-"));
    const session = new ClaudeStreamSession({ child: new ChildProcess(), transport: new LineTransport({ input, output }),
      nativeSessionId: "native", configDir: tempDir, tempDir, isGateway });
    t.after(() => session.close());
    const sources: string[] = [];
    session.onQuota(quota => sources.push(quota.source));
    const write = (row: object) => input.write(JSON.stringify(row) + "\n");
    write(limit("five_hour", "allowed", 0.5));
    const turn = session.send("fixture");
    write({ type: "assistant", error: "rate_limit", retry_after: 60 });
    write({ type: "result", is_error: true, result: "HTTP 429" });
    await turn;
    assert.deepEqual(sources, isGateway ? [] : ["harness-event", "runtime-error"]);
  }
});
