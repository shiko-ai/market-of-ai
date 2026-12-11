import * as assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKiroCliAdapter, isSupportedKiroCliVersion, parseKiroCliVersion } from "./index.js";

test("kiro-cli version check and ACP session work end to end", async (t) => {
  assert.equal(parseKiroCliVersion("kiro-cli 1.24.0"), "1.24.0");
  assert.equal(parseKiroCliVersion("claude 2.0.0"), null);
  assert.equal(isSupportedKiroCliVersion("1.24.0"), true);
  assert.equal(isSupportedKiroCliVersion("0.9.0"), false);

  const root = await mkdtemp(join(tmpdir(), "kiro-cli-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const coreUrl = import.meta.resolve("@vortex-of-ai/ai-tide-core");
  const acpHelperUrl = new URL("../../test/acp.mjs", import.meta.url).href;
  const fakeBin = join(root, "fake-kiro.mjs");
  await writeFile(
    fakeBin,
    `#!${process.execPath}
import { serveAcp } from ${JSON.stringify(acpHelperUrl)};
const { on, prompt } = await serveAcp(${JSON.stringify(coreUrl)}, {
  version: "kiro-cli 1.24.0",
  help: "Usage: kiro-cli acp [options]\\nRun Kiro as an Agent Client Protocol server\\n",
});
on("new", () => ({ sessionId: "kiro-sess-1" }));
prompt(() => "kiro acp reply");
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const adapter = createKiroCliAdapter();
  const probed = await adapter.probe(fakeBin);
  assert.equal(probed.available, true);
  assert.equal(probed.version, "1.24.0");

  const loc = await adapter.resolveLocation({ installation: probed, identityProfileDir: join(root, "profile-a") });
  const session = await adapter.openSession({
    entryPath: fakeBin,
    cwd: root,
    action: "new",
    environment: loc.environment,
  });
  assert.equal(await session.fileSize?.(), 0);
  const turn = await session.send("hello kiro");
  assert.ok((await session.fileSize?.())! > 0);
  await session.close();
  assert.equal(await session.fileSize?.(), null);
  assert.equal(turn.complete, true);
  assert.equal(turn.text, "kiro acp reply");
  await session.close();
});
