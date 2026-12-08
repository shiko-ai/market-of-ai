import * as assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessTurnEvent } from "@vortex-of-ai/ai-law-contracts";
import { LineTransport } from "@vortex-of-ai/ai-tide-core";
import { ClaudeQuotaTracker, readClaudeOfflineQuota } from "./quota.js";
import { ClaudeStreamSession } from "./session.js";
import { ClaudeTurnStream } from "./transcript.js";

const now = Date.UTC(2026, 0, 1);
const monthlyLimit = "API Error: Request rejected (429) · OpenCode Go usage limit reached (monthly, resets in 5d 17h)";
const limit = (rateLimitType: string, status: string, utilization?: number, resetsAt?: number) =>
  ({ type: "rate_limit_event", rate_limit_info: { status, rateLimitType, utilization, resetsAt } });

test("Claude usage refresh reads cache without spawning until explicitly authorized", async t => {
  const root = await mkdtemp(join(process.cwd(), ".claude-quota-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "claude-fixture.mjs");
  const stamp = join(root, "args.json");
  await writeFile(join(root, ".claude.json"), JSON.stringify({ cachedUsageUtilization: { five_hour: { utilization: 0.25 } } }));
  await writeFile(executable, [
    "#!" + process.execPath,
    'import * as fs from "node:fs";',
    'fs.writeFileSync(' + JSON.stringify(stamp) + ', JSON.stringify(process.argv.slice(2)));',
    'console.log(JSON.stringify({result: JSON.stringify({five_hour: {utilization: 0.5}})}));',
  ].join("\n"), { mode: 0o700 });
  const passive = { environment: { configDir: root }, entryPath: executable, manual: false };
  assert.equal((await readClaudeOfflineQuota(passive))?.windows?.[0]?.usedPercent, 25);
  await assert.rejects(readFile(stamp), { code: "ENOENT" });
  const active = { ...passive, manual: true };
  assert.equal((await readClaudeOfflineQuota(active))?.windows?.[0]?.usedPercent, 50);
  assert.deepEqual(JSON.parse(await readFile(stamp, "utf8")), ["-p", "/usage", "--output-format", "json", "--tools", "", "--strict-mcp-config"]);
});

test("Claude merges native windows and expires structured rejections independently of healthy windows", () => {
  const tracker = new ClaudeQuotaTracker(), cooldown = now + 60_000, nextFrame = now + 1_000;
  const weeklyReset = now + 7 * 86_400_000, blockedUntil = now + 4 * 3_600_000;
  const limits = { five_hour: { utilization: 0.425, resets_at: cooldown },
    seven_day: { status: "allowed_warning", utilization: 35, resets_at: weeklyReset } };
  for (const [frame, at, state, deadline, usage] of [
    [{ rate_limit_info: { status: "allowed", utilization: 0.85 } }, now, "low", undefined, ["rate-limit:85"]],
    [{ rate_limits: limits }, now, "low", weeklyReset, ["5h:42.5", "7d:35"]],
    [limit("seven_day", "allowed", 0.35, weeklyReset), now, "ok", cooldown, ["5h:42.5", "7d:35"]],
    [limit("five_hour", "rejected"), now, "exhausted", cooldown, ["5h:100", "7d:35"]],
    [{ status: "rejected", resets_at: blockedUntil }, nextFrame, "exhausted", blockedUntil, ["5h:100", "7d:35"]],
    ["HTTP 429", nextFrame, "exhausted", blockedUntil, ["5h:100", "7d:35"]],
    ["HTTP 429", nextFrame, null, undefined, undefined],
    [limit("seven_day", "allowed", 0.35, weeklyReset), cooldown, "ok", weeklyReset, ["7d:35"]],
    ["HTTP 429", blockedUntil, "exhausted", blockedUntil + 60_000, ["7d:35"]],
  ] as const) {
    const quota = typeof frame === "string" ? tracker.consumeRateLimitError({}, frame, at) : tracker.consumeRateLimitEvent(frame, at);
    assert.deepEqual([quota && quota.state, quota?.resetsAt, quota?.windows?.map(window => `${window.key}:${window.usedPercent}`)],
      [state, deadline === undefined ? undefined : new Date(deadline).toISOString(), usage]);
  }
  assert.equal(tracker.consumeRateLimitError({ error: "overloaded" }, "HTTP 529", now), null);
});

test("Claude reports the actual upstream reason and uses a finite cooldown", () => {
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

test("Claude reads the newest transcript quota window while offline", async t => {
  const configDir = await mkdtemp(join(tmpdir(), "claude-offline-quota-"));
  t.after(() => import("node:fs/promises").then(fs => fs.rm(configDir, { recursive: true, force: true })));
  const project = join(configDir, "projects", "fixture");
  await mkdir(project, { recursive: true });
  const weeklyReset = new Date(now + 7 * 86_400_000).toISOString();
  const fiveHourReset = new Date(now + 3_600_000).toISOString();
  const file = join(project, "sess-1.jsonl");
  await writeFile(file, [
    JSON.stringify({ type: "rate_limit_event", timestamp: new Date(now).toISOString(),
      rate_limits: { five_hour: { utilization: 0.42, resets_at: fiveHourReset },
        seven_day: { status: "allowed_warning", utilization: 82, resets_at: weeklyReset } } }),
    JSON.stringify({ type: "assistant", error: "overloaded", timestamp: new Date(now + 1_000).toISOString() }),
  ].join("\n") + "\n");
  const quota = await readClaudeOfflineQuota({ environment: { configDir } });
  assert.equal(quota?.state, "low");
  assert.equal(quota?.source, "harness-event");
  assert.deepEqual(quota?.windows?.map(window => `${window.key}:${window.usedPercent}`), ["5h:42", "7d:82"]);
  const missing = await readClaudeOfflineQuota({ environment: { configDir }, nativeSessionId: "sess-2" });
  assert.equal(missing, null);
});

test("Claude accepts stream-json quota before a turn and suppresses native quota on gateway routes", async t => {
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

test("Claude manual quota refresh returns neutral notice without parse error or secret leaks for custom endpoints and API keys", async t => {
  const root = await mkdtemp(join(tmpdir(), "claude-custom-quota-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const spawned = join(root, "spawned.txt");
  const fakeClaude = join(root, "fake-claude.mjs");
  await writeFile(fakeClaude, [
    "#!" + process.execPath,
    'import * as fs from "node:fs";',
    `fs.writeFileSync(${JSON.stringify(spawned)}, "ran");`,
    'console.log(JSON.stringify({ result: JSON.stringify({ five_hour: { utilization: 0.3 } }) }));',
  ].join("\n"), { mode: 0o700 });

  // 1. Custom ANTHROPIC_BASE_URL in settings.json (with embedded credentials/query secrets that must never leak).
  const customDir = join(root, "custom-url");
  await mkdir(customDir, { recursive: true });
  await writeFile(join(customDir, "settings.json"), JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: "https://user:super-secret-pass@opencode.ai/v1/relay?token=sk-url-leak",
      ANTHROPIC_AUTH_TOKEN: "sk-auth-secret-123",
    },
  }));
  assert.equal(await readClaudeOfflineQuota({ environment: { configDir: customDir }, entryPath: fakeClaude, manual: false }), null);
  const customRes = await readClaudeOfflineQuota({ environment: { configDir: customDir }, entryPath: fakeClaude, manual: true });
  assert.equal(customRes?.state, "unknown");
  assert.equal(customRes?.errorKind, undefined);
  assert.equal(customRes?.source, "adapter-query");
  assert.ok(customRes?.message?.includes("opencode.ai"), customRes?.message);
  for (const secret of ["super-secret-pass", "sk-url-leak", "sk-auth-secret-123"]) {
    assert.equal(customRes?.message?.includes(secret), false);
  }
  await assert.rejects(readFile(spawned), { code: "ENOENT" });

  // 2. settings.local.json overriding settings.json back to official api.anthropic.com allows manual CLI query.
  await writeFile(join(customDir, "settings.local.json"), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
  }));
  const officialRes = await readClaudeOfflineQuota({ environment: { configDir: customDir }, entryPath: fakeClaude, manual: true });
  assert.equal(officialRes?.windows?.[0]?.usedPercent, 30);
  assert.equal(await readFile(spawned, "utf8"), "ran");

  // 3. ANTHROPIC_API_KEY in environment triggers clear neutral notice without spawning CLI or leaking the key.
  await rm(spawned, { force: true });
  const keyDir = join(root, "api-key");
  await mkdir(keyDir, { recursive: true });
  const keyRes = await readClaudeOfflineQuota({
    environment: { configDir: keyDir, env: { ANTHROPIC_API_KEY: "sk-ant-api03-never-leak" } },
    entryPath: fakeClaude,
    manual: true,
  });
  assert.equal(keyRes?.state, "unknown");
  assert.equal(keyRes?.errorKind, undefined);
  assert.ok(keyRes?.message?.includes("ANTHROPIC_API_KEY"), keyRes?.message);
  assert.equal(keyRes?.message?.includes("sk-ant-api03-never-leak"), false);
  await assert.rejects(readFile(spawned), { code: "ENOENT" });
});
