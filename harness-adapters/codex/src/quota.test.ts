import * as assert from "node:assert/strict";
import { mkdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { classifyQuotaState, type HarnessQuotaUpdate, type HarnessSessionOptions } from "@vortex-of-ai/ai-law-contracts";
import { CodexAdapter } from "./index.js";
import { parseCodexRateLimits, readCodexOfflineQuota } from "./quota.js";
import { appServer, temporary } from "./test/fixture.js";

const rateLimits = { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1_900_000_000 },
  credits: { hasCredits: true, unlimited: false, balance: "0" } };

test("Codex parses native windows without treating zero optional credits as a subscription limit", () => {
  const camel = parseCodexRateLimits({ rateLimits });
  const snake = parseCodexRateLimits({ rate_limits: { primary: { used_percent: 40, resets_at: 1_900_000_000_000 },
    secondary: { used_percent: 90, window_minutes: 10080 }, credits: { has_credits: true, balance: "4" } } });
  assert.deepEqual([camel?.state, camel?.remaining, camel?.windows?.[0].key], ["ok", undefined, "5h"]);
  assert.deepEqual([snake?.state, snake?.remaining, snake?.windows?.[1].key], ["low", 4, "7d"]);
  assert.equal(camel?.resetsAt, "2030-03-17T17:46:40.000Z");
  assert.equal(parseCodexRateLimits({ credits: rateLimits.credits })?.state, "exhausted");
  const foreign = { ...rateLimits, limitId: "codex_other" };
  assert.equal(parseCodexRateLimits({ rateLimits: foreign }), null);
});

test("Codex downgrades 100% subscription windows to low when paid credits cover usage unless hard-blocked", () => {
  const full5h = { primary: { used_percent: 100, window_minutes: 300 }, secondary: { used_percent: 45, window_minutes: 10080 } };
  const full7d = { primary: { usedPercent: 30 }, secondary: { usedPercent: 100 } };
  const expectedMsg = "订阅窗口已满，当前消耗付费积分";
  assert.equal(classifyQuotaState({ windows: [{ key: "5h", usedPercent: 100 }], remaining: 12.5 }), "exhausted");
  const paid5h = parseCodexRateLimits({ rate_limits: { ...full5h, credits: { has_credits: true, balance: "12.5" } } });
  assert.deepEqual([paid5h?.state, paid5h?.remaining, paid5h?.unit, paid5h?.message], ["low", 12.5, "credits", expectedMsg]);
  const paid7d = parseCodexRateLimits({ rateLimits: { ...full7d, credits: { hasCredits: true, balance: 8 } } });
  assert.deepEqual([paid7d?.state, paid7d?.remaining, paid7d?.message], ["low", 8, expectedMsg]);
  const unlimited = parseCodexRateLimits({ rate_limits: { ...full5h, credits: { unlimited: true }, rate_limit_reached_type: "none" } });
  assert.deepEqual([unlimited?.state, unlimited?.remaining, unlimited?.message], ["low", undefined, expectedMsg]);
  for (const credits of [{ has_credits: true, balance: "0" }, { has_credits: false, balance: "12.5" }, undefined]) {
    const res = parseCodexRateLimits({ rate_limits: { ...full5h, ...(credits && { credits }) } });
    assert.deepEqual([res?.state, res?.message], ["exhausted", undefined]);
  }
  const hardSnake = parseCodexRateLimits({ rate_limits: { ...full5h, credits: { has_credits: true, balance: "12.5" }, rate_limit_reached_type: "usage_limit_reached" } });
  const hardCamel = parseCodexRateLimits({ rateLimits: { ...full5h, credits: { unlimited: true }, rateLimitReachedType: "workspace_owner_credits_exhausted" } });
  const runtimeErr = parseCodexRateLimits({ rate_limits: { ...full5h, credits: { has_credits: true, balance: "12.5" } } }, undefined, "runtime-error");
  assert.deepEqual([hardSnake?.state, hardCamel?.state, runtimeErr?.state, hardSnake?.message], ["exhausted", "exhausted", "exhausted", undefined]);
  const okWithCredits = parseCodexRateLimits({ rate_limits: { primary: { used_percent: 40 }, credits: { has_credits: true, balance: "12.5" } } });
  assert.deepEqual([okWithCredits?.state, okWithCredits?.remaining, okWithCredits?.message], ["ok", 12.5, undefined]);
});

test("Codex tail reads only matching ordinary rollouts and skips oversized token counts", async t => {
  const dir = await temporary(t), day = join(dir, "sessions", "2030", "03", "17");
  await mkdir(day, { recursive: true });
  const token = (used_percent: number, padding = "") => JSON.stringify({ timestamp: "2026-01-01T00:00:00Z",
    payload: { type: "token_count", rate_limits: { primary: { used_percent } }, padding } });
  const file = join(day, "rollout-test-native.jsonl");
  await writeFile(file, [token(40), token(100, "x".repeat(70 * 1024)), ""].join("\n"));
  await symlink(file, join(day, "rollout-test-link.jsonl"));
  const quota = await readCodexOfflineQuota({ extraDirs: [dir, dir], nativeSessionId: "native" });
  assert.deepEqual([quota?.windows?.[0].usedPercent, quota?.source, quota?.checkedAt], [40, "harness-event", "2026-01-01T00:00:00.000Z"]);
  assert.equal(await readCodexOfflineQuota({ extraDirs: [dir], nativeSessionId: "link" }), null);
  const oldDay = join(dir, "sessions", "2025");
  await mkdir(oldDay);
  await writeFile(join(oldDay, "rollout-restored.jsonl"), token(72));
  const staleFiles = [file, ...Array.from({ length: 5 }, (_, index) => join(day, `rollout-stale-${index}.jsonl`))];
  for (const path of staleFiles) {
    await writeFile(path, token(33));
    await utimes(path, 0, 0);
  }
  assert.equal((await readCodexOfflineQuota({ extraDirs: [dir] }))?.windows?.[0].usedPercent, 72);
});

test("Codex observes app-server quota, queries only a connected session, and omits gateway quota", async t => {
  const root = await temporary(t), starts = join(root, "starts");
  const entryPath = await appServer(root, `
fs.appendFileSync(${JSON.stringify(starts)}, "start\\n");
const rateLimits = ${JSON.stringify(rateLimits)};
read(msg => {
  if (msg.method === "thread/start") reply(msg, { thread: { id: "native" } });
  if (msg.method === "account/rateLimits/read") reply(msg, { rateLimits });
  if (msg.method === "turn/start") {
    notify("account/rateLimits/updated", { rateLimits, turnId: "different" });
    reply(msg, { turn: { id: "turn", status: "completed" } });
  }
});`);
  const options = { entryPath, cwd: root, action: "new", environment: { configDir: root } } satisfies HarnessSessionOptions;
  for (const modelEndpoint of [undefined, { protocol: "openai-responses" as const, baseUrl: "http://127.0.0.1:1/v1", apiKey: "fixture" }]) {
    const session = await new CodexAdapter().openSession({ ...options, modelEndpoint }), seen: HarnessQuotaUpdate[] = [];
    t.after(() => session.close());
    session.onQuota?.(quota => seen.push(quota));
    assert.equal((await session.readQuota?.())?.source ?? null, modelEndpoint ? null : "adapter-query");
    await session.send("turn");
    assert.equal(await session.readQuota?.(), null);
    assert.deepEqual(seen.map(quota => quota.source), modelEndpoint ? [] : ["adapter-query", "harness-event"]);
  }
  assert.equal(await readFile(starts, "utf8"), "start\nstart\n");
});
