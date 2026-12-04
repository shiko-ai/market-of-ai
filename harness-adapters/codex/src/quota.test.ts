import * as assert from "node:assert/strict";
import { mkdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessQuotaUpdate, HarnessSessionOptions } from "@vortex-of-ai/ai-law-contracts";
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
