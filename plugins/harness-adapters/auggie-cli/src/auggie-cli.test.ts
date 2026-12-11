import * as assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAuggieCliAdapter, isSupportedAuggieHelp, isSupportedAuggieVersion, parseAuggieVersion } from "./index.js";

test("auggie-cli version, help, probe, and ACP session work end to end", async (t) => {
  assert.equal(parseAuggieVersion("1.2.3"), "1.2.3");
  assert.equal(parseAuggieVersion("claude 1.2.3"), null);
  assert.equal(isSupportedAuggieVersion("1.2.3"), true);
  assert.equal(isSupportedAuggieVersion("0.4.9"), false);
  assert.equal(isSupportedAuggieHelp("Usage: auggie [options]\n  --acp  Start ACP server\n"), true);

  const root = await mkdtemp(join(tmpdir(), "auggie-cli-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const coreUrl = import.meta.resolve("@vortex-of-ai/ai-tide-core");
  const acpHelperUrl = new URL("../../test/acp.mjs", import.meta.url).href;
  const fakeBin = join(root, "fake-auggie.mjs");
  await writeFile(
    fakeBin,
    `#!${process.execPath}
import { serveAcp } from ${JSON.stringify(acpHelperUrl)};
const { on, prompt } = await serveAcp(${JSON.stringify(coreUrl)}, {
  version: "1.2.3",
  help: "Usage: auggie [options]\\n  --acp  Run as ACP server\\n",
});
on("new", () => ({ sessionId: "aug-sess-1" }));
prompt(() => "auggie acp reply");
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const adapter = createAuggieCliAdapter();
  const probed = await adapter.probe(fakeBin);
  assert.equal(probed.available, true);
  assert.equal(probed.version, "1.2.3");

  const loc = await adapter.resolveLocation({ installation: probed, identityProfileDir: join(root, "profile-a") });
  const session = await adapter.openSession({
    entryPath: fakeBin,
    cwd: root,
    action: "new",
    environment: loc.environment,
  });
  assert.equal(await session.fileSize?.(), 0);
  const turn = await session.send("hello auggie");
  assert.ok((await session.fileSize?.())! > 0);
  await session.close();
  assert.equal(await session.fileSize?.(), null);
  assert.equal(turn.complete, true);
  assert.equal(turn.text, "auggie acp reply");
  await session.close();
});
