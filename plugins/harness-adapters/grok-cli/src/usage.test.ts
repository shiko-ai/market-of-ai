import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readUsage } from "./usage.js";

test("local usage imports only business-key records and skips unchanged files", async t => {
  const root = await mkdtemp(join(process.cwd(), ".usage-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "agent-host/sessions/s1/usage.json");
  const timestamp = "2026-12-06T00:00:00Z";
  await mkdir(dirname(path), { recursive: true });
  const rows = { sessionId: "s1", session: { inputTokens: 90 }, turns: [
    { turnId: "t1", endedAt: timestamp, inputTokens: 2 },
    { turnId: "t1", endedAt: timestamp, inputTokens: 4, modelUsage: { x: { inputTokens: 4 } } },
    { turnId: "t2", endedAt: timestamp, inputTokens: 2 },
  ] };
  await writeFile(path, JSON.stringify(rows));
  const result = await readUsage("grok-cli", root);
  const [{ records, mtimeMs, size }] = result.scannedFiles;
  assert.deepEqual(records.map(row => row.inputTokens), [4, 2]);
  assert.equal(new Set(records.map(row => row.id)).size, 2);
  const cached = await readUsage("grok-cli", root, { knownFiles: { [path]: { mtimeMs, size, parserVersion: result.parserVersion } } });
  assert.deepEqual(cached.presentFiles, [path]);
  assert.deepEqual(cached.scannedFiles, []);
});
