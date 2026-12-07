import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readUsage } from "./usage.js";

test("local usage imports only business-key records and skips unchanged files", async t => {
  const root = await mkdtemp(join(process.cwd(), ".usage-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "usage/token-usage-2026-12.jsonl");
  const timestamp = "2026-12-06T00:00:00Z";
  await mkdir(dirname(path), { recursive: true });
  const rows = [
    { id: "a", timestamp, executionId: "one", source: "main", inputTokens: 2, outputTokens: 1 },
    { id: "a", timestamp, executionId: "one", source: "main", inputTokens: 4, outputTokens: 1 },
    { id: "b", timestamp, executionId: "one", source: "memory", inputTokens: 2, outputTokens: 1 },
  ];
  await writeFile(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n{partial");
  const result = await readUsage("qwen-code", root);
  const [{ records, mtimeMs, size }] = result.scannedFiles;
  assert.deepEqual(records.map(row => row.inputTokens), [4, 2]);
  assert.deepEqual(records.map(row => (row as typeof row & { source?: string }).source), ["main", "memory"]);
  assert.equal(new Set(records.map(row => row.id)).size, 2);
  const cached = await readUsage("qwen-code", root, { knownFiles: { [path]: { mtimeMs, size, parserVersion: result.parserVersion } } });
  assert.deepEqual(cached.presentFiles, [path]);
  assert.deepEqual(cached.scannedFiles, []);
});
