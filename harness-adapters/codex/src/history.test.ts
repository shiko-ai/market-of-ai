import * as assert from "node:assert/strict";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { CodexAdapter } from "./index.js";
import { appServer, temporary } from "./test/fixture.js";

test("Codex reads the rollout during a turn and after thread/read fails", { timeout: 8_000 }, async (t) => {
  const root = await temporary(t), environment = { configDir: root };
  const historyCalls = join(root, "history-calls"), release = join(root, "release");
  const entryPath = await appServer(root, `
read((request) => {
  if (request.method === "thread/start") return reply(request, { thread: { id: "test-id" } });
  if (request.method === "thread/read") {
    fs.appendFileSync(${JSON.stringify(historyCalls)}, "read\\n");
    return send({ id: request.id, error: { code: -32603, message: "unavailable" } });
  }
  if (request.method !== "turn/start") return;
  const params = { threadId: "test-id", turnId: "turn" };
  reply(request, { turn: { id: "turn", status: "inProgress" } });
  notify("item/agentMessage/delta", { ...params, delta: "working" });
  const timer = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(release)})) return;
    clearInterval(timer);
    notify("error", { ...params, willRetry: false, error: { message: "Provider refused the turn" } });
    notify("turn/completed", { ...params, turn: { id: "turn", status: "failed" } });
  }, 10);
});
`);
  const directory = join(root, "sessions", "2026", "11", "28");
  await mkdir(directory, { recursive: true });
  const records = [
    { type: "session_meta", payload: { id: "test-id", context: "x".repeat(40 * 1024), cwd: join(root, "project", "repo") } },
    { type: "response_item", payload: { type: "message", id: "user", role: "user", content: [{ text: "hello" }] } },
    { type: "response_item", payload: { type: "function_call", id: "tool", call_id: "call", name: "Read", arguments: "{}" } },
    { type: "response_item", payload: { type: "function_call_output", call_id: "call", output: "read" } },
  ];
  await writeFile(join(directory, "rollout-fixture-test-id.jsonl"), records.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const outside = join(directory, "rollout-fixture-outside.jsonl");
  await writeFile(outside, JSON.stringify({ type: "session_meta", payload: { id: "outside", cwd: join(root, "project-other") } }));
  await utimes(outside, new Date(2_100_000_000_000), new Date(2_100_000_000_000));
  const adapter = new CodexAdapter();
  const session = await adapter.openSession({ entryPath, cwd: root, action: "new", environment });
  try {
    const page = await session.history!({ limit: 1 });
    assert.equal(page.oldestId, "tool");
    assert.deepEqual(page.messages[0].parts[0], {
      type: "tool", name: "Read", callId: "call", status: "completed", input: "{}", output: "read",
    });
    const older = await adapter.readHistory({ entryPath, environment, nativeSessionId: "test-id", limit: 1, beforeId: page.oldestId });
    assert.equal(older.oldestId, "user");
    assert.equal((await adapter.listNativeSessions({ entryPath, environment, cwd: join(root, "project"), limit: 1 }))[0]?.nativeSessionId, "test-id");

    const precedingReads = await readFile(historyCalls, "utf8");
    const started = new Promise<void>((resolve) => {
      session.onEvent((event) => { if (event.type === "text-delta") resolve(); });
    });
    const send = session.send("hello");
    await started;
    try {
      assert.equal((await session.history!({ limit: 1 })).oldestId, "tool");
      assert.equal(await readFile(historyCalls, "utf8"), precedingReads);
    } finally {
      await writeFile(release, "");
      const result = await send;
      assert.equal(result.error, "Provider refused the turn");
    }
  } finally { await session.close(); }
});

test("Codex resumes paging on disk after an online cursor is lost", async (t) => {
  const root = await temporary(t);
  const directory = join(root, "sessions");
  await mkdir(directory);
  const total = 12;
  const lines = Array.from({ length: total }, (_, index) => JSON.stringify({ type: "response_item", payload: {
    type: "message", role: "assistant", content: [{ text: `${index} ` + "字".repeat(256 * 1024) }],
  } }));
  await writeFile(join(directory, "rollout-fixture-long.jsonl"), lines.join("\n") + "\n");
  const adapter = new CodexAdapter();
  const options = { entryPath: root, environment: { configDir: root }, nativeSessionId: "long", limit: 2 };
  let page = await adapter.readHistory({ ...options, beforeId: "online-item" });
  assert.ok(page.messages.at(-1)?.parts.some((part) => part.type === "notice" && part.text.includes("离线")));
  const ids: string[] = [];
  for (;;) {
    ids.unshift(...page.messages.map(({ id }) => id));
    if (!page.truncated) break;
    assert.ok(page.oldestId && ids.length <= total);
    page = await adapter.readHistory({ ...options, beforeId: page.oldestId });
  }
  assert.equal(new Set(ids).size, total);
  assert.equal(ids[0], "rollout-0");
});
