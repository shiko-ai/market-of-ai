import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readUsage } from "./usage.js";

test("local usage imports only business-key records and skips unchanged files", async t => {
  const root = await mkdtemp(join(process.cwd(), ".usage-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "v2/sessions/2026/12/06/s1/messages.jsonl");
  const timestamp = "2026-12-06T00:00:00Z";
  await mkdir(dirname(path), { recursive: true });
  await writeFile(join(dirname(path), "manifest.json"), '{"sessionId":"s1"}');
  const rows = [
    ...["a", "b", "a"].map((message_id, i) => ({ message_id, turn_id: "same-turn", message: {
      role: "assistant", timestamp: Date.parse(timestamp), usage: { input: i + 2, output: 1 },
    } })),
  ];
  await writeFile(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n{partial");
  const result = await readUsage("minimax-code", root);
  const [{ records, mtimeMs, size }] = result.scannedFiles;
  assert.deepEqual(records.map(row => row.freshInputTokens), [4, 3]);
  assert.equal(new Set(records.map(row => row.id)).size, 2);
  const cached = await readUsage("minimax-code", root, { knownFiles: { [path]: { mtimeMs, size, parserVersion: result.parserVersion } } });
  assert.deepEqual(cached.presentFiles, [path]);
  assert.deepEqual(cached.scannedFiles, []);
});
