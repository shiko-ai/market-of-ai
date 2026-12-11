import * as assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createCursorCliAdapter,
  isSupportedCursorCliVersion,
  parseCursorCliVersion,
  parseCursorModels,
} from "./index.js";

test("cursor-cli version parser supports live CalVer format and SemVer", () => {
  assert.equal(
    parseCursorCliVersion("Tip: You can start the Cursor CLI with `agent`.\n2026.03.11-6dfa30c\n"),
    "2026.03.11-6dfa30c",
  );
  assert.equal(parseCursorCliVersion("1.4.2"), "1.4.2");
  assert.equal(parseCursorCliVersion("claude 2.0.0"), null);
  assert.equal(isSupportedCursorCliVersion("2026.03.11-6dfa30c"), true);
  assert.equal(isSupportedCursorCliVersion("2024.12.01-abc"), false);
  assert.deepEqual(
    parseCursorModels("Available models:\n  - gpt-5 - GPT-5 (default)\n  - sonnet-4 - Claude Sonnet 4\n"),
    [
      { id: "gpt-5", label: "GPT-5" },
      { id: "sonnet-4", label: "Claude Sonnet 4" },
    ],
  );
});

test("cursor-cli probe, models list, and ACP session work end to end", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cursor-cli-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const coreUrl = import.meta.resolve("@vortex-of-ai/ai-tide-core");
  const acpHelperUrl = new URL("../../test/acp.mjs", import.meta.url).href;
  const fakeBin = join(root, "fake-cursor-agent.mjs");
  await writeFile(
    fakeBin,
    `#!${process.execPath}
import { serveAcp } from ${JSON.stringify(acpHelperUrl)};
const args = process.argv.slice(2);
if (args[0] === "models") {
  console.log("Available models:\\n- auto - Auto (default)\\n- sonnet-4 - Claude Sonnet 4");
  process.exit(0);
}
const { on, prompt } = await serveAcp(${JSON.stringify(coreUrl)}, {
  version: "2026.03.11-6dfa30c",
  help: "Usage: agent acp [options]\\nStart the Cursor Agent as an ACP (Agent Client Protocol) server\\n",
});
on("new", () => ({ sessionId: "cur-sess-1" }));
prompt(() => "cursor acp reply");
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const adapter = createCursorCliAdapter();
  assert.equal(adapter.capabilities.releaseTier, "ga");
  const probed = await adapter.probe(fakeBin);
  assert.equal(probed.available, true);
  assert.equal(probed.version, "2026.03.11-6dfa30c");

  const listed = await adapter.listModels({ entryPath: fakeBin });
  assert.equal(listed.models.length, 2);
  assert.equal(listed.models[1]?.id, "sonnet-4");

  const loc = await adapter.resolveLocation({ installation: probed, identityProfileDir: join(root, "profile-a") });
  const session = await adapter.openSession({
    entryPath: fakeBin,
    cwd: root,
    action: "new",
    environment: loc.environment,
  });
  assert.equal(await session.fileSize?.(), 0);
  const turn = await session.send("hi cursor");
  assert.ok((await session.fileSize?.())! > 0);
  await session.close();
  assert.equal(await session.fileSize?.(), null);
  assert.equal(turn.complete, true);
  assert.equal(turn.text, "cursor acp reply");
  await session.close();
});
