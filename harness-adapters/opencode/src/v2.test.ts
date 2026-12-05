import * as assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OpenCodeAdapter } from "./index.js";
import { exportOpenCodeV2Turn } from "./v2/history.js";
import { readOpenCodeTurnEvidence } from "./v2/turn-evidence.js";

test("OpenCode routes the previous v1 and supported v2 installations to their native drivers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "opencode-versions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const adapter = new OpenCodeAdapter();
  for (const [version, available, command] of [["1.19.5", true, "serve"], ["2.3.1", false, null],
    ["2.3.2", true, "acp"], ["3.0.0", false, null]] as const) {
    const entryPath = join(root, version);
    await writeFile(entryPath, `#!/bin/sh\nprintf 'opencode v%s\\n' '${version}'\n`, { mode: 0o755 });
    assert.equal((await adapter.probe(entryPath)).available, available);
    if (command) assert.equal((await adapter.prepareLaunch({ entryPath, cwd: root, action: "new" })).args[0], command);
  }
});

function assistant(id: string, tokens: object, content: unknown[] = []) {
  return { id, type: "assistant", model: { id: "test-model" }, time: { completed: 1 }, tokens, content };
}

const input = { id: "new-request", type: "user", text: "same prompt" };
const read = { type: "tool", id: "native-call", name: "read",
  state: { status: "completed", input: { path: "materials.json" }, content: [{ type: "text", text: "read back" }] } };

test("OpenCode uses only the completed assistant steps for the same request, keeps native zero and omits any unreported total", () => {
  const previous = [{ ...input, id: "old-request" }, assistant("old-reply", { input: 888 }, [read])];
  const readStep = assistant("reply-1", { input: 12, output: 2, reasoning: 0, cache: { read: 0, write: 0 }, total: 14 }, [read]);
  const finalStep = assistant("reply-2", { input: 0, output: 4, reasoning: 0, cache: { read: 9, write: 0 } });
  assert.deepEqual(readOpenCodeTurnEvidence(previous, [...previous, input, readStep, finalStep], input.text), {
    nativeTurnId: input.id, observedModel: "test-model", toolObservable: true,
    toolCalls: [{ callId: "native-call", name: "read", status: "completed" }],
    turnUsage: { source: "opencode_native_completed_assistant_messages", inputTokens: 12, outputTokens: 6,
      cachedInputTokens: 9, cacheWriteInputTokens: 0, reasoningOutputTokens: 0 },
  });
  assert.equal(readOpenCodeTurnEvidence(previous, [input, readStep], input.text), undefined);
  assert.equal(readOpenCodeTurnEvidence(previous, [...previous, input, readStep, { ...input, id: "other" }], input.text), undefined);
});

test("OpenCode distinguishes a recorded zero from missing usage or an unpaired tool", () => {
  const zero = readOpenCodeTurnEvidence([], [input, assistant("zero", { input: 0, total: 0 })], input.text);
  assert.equal(zero?.turnUsage?.totalTokens, 0);
  assert.deepEqual(zero?.toolCalls, []);
  assert.equal(zero?.toolObservable, true);
  const incomplete = assistant("partial", { input: -1 }, [{ ...read, state: { status: "running", input: {} } }]);
  const missing = readOpenCodeTurnEvidence([], [input, incomplete], input.text);
  assert.equal(missing?.turnUsage, undefined);
  assert.equal(missing?.toolObservable, undefined);
  assert.equal(missing?.toolCalls, undefined);
  assert.equal(readOpenCodeTurnEvidence([], [input, { ...incomplete, time: {} }], input.text), undefined);
  const errored = assistant("error-tool", { input: 1 }, [{ ...read, state: { status: "error", input: {}, error: { type: "tool" } } }]);
  assert.equal(readOpenCodeTurnEvidence([], [input, errored], input.text)?.toolCalls?.[0].status, "error");
});

test("OpenCode v2 accepts its exported message envelope only for the requested native session", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "opencode-export-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entryPath = join(root, "opencode");
  await writeFile(entryPath, `#!/bin/sh\nprintf '%s\\n' '{"info":{"id":"ses_expected"},"messages":[]}'\n`, { mode: 0o755 });
  const options = { entryPath, cwd: root, nativeSessionId: "ses_expected" };
  assert.deepEqual(await exportOpenCodeV2Turn(options), []);
  assert.equal(await exportOpenCodeV2Turn({ ...options, nativeSessionId: "ses_other" }), undefined);
});
