import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readUsage } from "./usage.js";

test("local usage imports only business-key records and skips unchanged files", async t => {
  const root = await mkdtemp(join(process.cwd(), ".usage-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "sessions/2026/12/06/rollout-fixture.jsonl");
  const timestamp = "2026-12-06T00:00:00Z";
  await mkdir(dirname(path), { recursive: true });
  const rows = [
    { type: "event_msg", timestamp, payload: { type: "token_count", total_token_usage: { input_tokens: 200 } } },
    ...["a", "b", "a"].map((response_id, i) => ({ type: "token_usage_record", timestamp, payload: {
      thread_id: "same-thread", response_id, usage: { input_tokens: i + 2, output_tokens: 1 },
    } })),
  ];
  await writeFile(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n{partial");
  const result = await readUsage("trae-cn", root);
  const [{ records, mtimeMs, size }] = result.scannedFiles;
  assert.deepEqual(records.map(row => row.inputTokens), [4, 3]);
  assert.equal(new Set(records.map(row => row.id)).size, 2);
  const cached = await readUsage("trae-cn", root, { knownFiles: { [path]: { mtimeMs, size, parserVersion: result.parserVersion } } });
  assert.deepEqual(cached.presentFiles, [path]);
  assert.deepEqual(cached.scannedFiles, []);
});
