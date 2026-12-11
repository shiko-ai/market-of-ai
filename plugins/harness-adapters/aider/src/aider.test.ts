import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAiderAdapter, isSupportedAiderHelp, isSupportedAiderVersion, parseAiderModels, parseAiderVersion } from "./index.js";

test("aider version, help, models parser, --read skill injection, and dual-protocol loopback reject double /v1", async (t) => {
  assert.equal(parseAiderVersion("aider 0.85.2"), "0.85.2");
  assert.equal(parseAiderVersion("claude 0.85.2"), null);
  assert.equal(isSupportedAiderVersion("0.85.2"), true);
  assert.equal(isSupportedAiderVersion("0.60.0"), false);
  assert.equal(isSupportedAiderHelp("usage: aider [options]\n  --message MSG\n  --yes-always\n"), true);
  assert.deepEqual(parseAiderModels("Models matching:\n- openai/gpt-4o\n- anthropic/claude-sonnet-4\n"), [
    { id: "openai/gpt-4o" },
    { id: "anthropic/claude-sonnet-4" },
  ]);

  const root = await mkdtemp(join(tmpdir(), "aider-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const seenPaths: string[] = [];
  const server = createServer((req, res) => {
    seenPaths.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;

  const fakeBin = join(root, "fake-aider");
  await writeFile(
    fakeBin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("aider 0.85.2"); process.exit(0); }
if (args.includes("--help")) { console.log("usage: aider\\n  --message\\n  --yes-always\\n"); process.exit(0); }
if (args.includes("--list-models")) { console.log("- openai/gpt-4o\\n- anthropic/claude-sonnet-4"); process.exit(0); }
(async () => {
  const modelIdx = args.indexOf("--model");
  const model = modelIdx >= 0 ? args[modelIdx + 1] : "";
  const url = model.startsWith("anthropic/")
    ? process.env.ANTHROPIC_API_BASE + "/v1/messages"
    : process.env.OPENAI_API_BASE + "/chat/completions";
  const res = await fetch(url, { method: "POST" });
  const hasRead = args.includes("--read");
  const hasRestore = args.includes("--restore-chat-history");
  process.stdout.write(model + ":" + res.status + ":read=" + hasRead + ":restore=" + hasRestore + "\\n");
})();
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const skillDir = join(root, "skill-a");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "# Coding Skill\n");

  const adapter = createAiderAdapter();
  const probed = await adapter.probe(fakeBin);
  assert.equal(probed.available, true);
  assert.equal((await adapter.listModels({ entryPath: fakeBin })).models.length, 2);

  for (const [protocol, expectedPath] of [
    ["openai-chat", "/v1/chat/completions"],
    ["anthropic-messages", "/v1/messages"],
  ] as const) {
    const loc = await adapter.resolveLocation({ installation: probed, identityProfileDir: join(root, `p-${protocol}`) });
    const session = await adapter.openSession({
      entryPath: fakeBin,
      cwd: root,
      action: "new",
      model: "claude-sonnet-4",
      skills: [{ name: "coding", dirPath: skillDir }],
      environment: loc.environment,
      modelEndpoint: {
        protocol,
        baseUrl: `http://127.0.0.1:${port}/v1/`,
        apiKey: "sk-aider-test",
        defaultModelId: "claude-sonnet-4",
      },
    });
    const historyFile = join(loc.environment!.homeDir!, ".aider", "shiko-sessions", `${session.nativeSessionId}.md`);
    assert.equal(await session.fileSize?.(), null);
    await writeFile(historyFile, "日志");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志"));
    await writeFile(historyFile, "日志 expanded");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志 expanded"));
    const turn1 = await session.send("turn one");
    assert.equal(turn1.complete, true);
    assert.ok(turn1.text?.includes(":200:read=true:restore=false"));
    const turn2 = await session.send("turn two");
    assert.equal(turn2.complete, true);
    assert.ok(turn2.text?.includes(":200:read=true:restore=true"));
    assert.equal((await session.history!()).messages.length, 4);
    await session.close();
    assert.equal(await session.fileSize?.(), null);
    assert.equal(seenPaths.at(-1), expectedPath);
    assert.ok(!seenPaths.at(-1)?.includes("/v1/v1"));
  }
});
