import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createGeminiCliAdapter,
  isConfiguredGeminiMcpPermission,
  isSupportedGeminiCliHelp,
  isSupportedGeminiCliVersion,
  parseGeminiCliVersion,
} from "./index.js";

test("gemini-cli version/help parser excludes agy/antigravity and accepts @google/gemini-cli", () => {
  assert.equal(parseGeminiCliVersion("0.72.1\n"), "0.72.1");
  assert.equal(parseGeminiCliVersion("gemini 0.34.0-preview.1"), "0.34.0-preview.1");
  assert.equal(parseGeminiCliVersion("agy 1.5.0"), null);
  assert.equal(parseGeminiCliVersion("Antigravity CLI 1.5.0"), null);
  assert.equal(isSupportedGeminiCliVersion("0.72.1"), true);
  assert.equal(isSupportedGeminiCliVersion("0.9.0"), false);
  assert.equal(isSupportedGeminiCliHelp("Usage: gemini [options]\n  --acp  Start in ACP mode\n"), true);
  assert.equal(isSupportedGeminiCliHelp("Usage: gemini [options]\n  --experimental-acp\n"), true);
  assert.equal(isSupportedGeminiCliHelp("Usage: agy acp\n"), false);
});

test("gemini-cli MCP permission helper matches _meta['gemini-cli'].mcp.server_name strictly", () => {
  const configured = new Set(["shiko-group-chat"]);
  assert.equal(
    isConfiguredGeminiMcpPermission(
      { toolCall: { _meta: { "gemini-cli": { mcp: { server_name: "shiko-group-chat", tool_name: "send_message" } } } } },
      configured,
    ),
    true,
  );
  assert.equal(
    isConfiguredGeminiMcpPermission(
      { toolCall: { _meta: { "gemini-cli": { mcp: { server_name: "untrusted-server", tool_name: "exec" } } } } },
      configured,
    ),
    false,
  );
});

test("gemini-cli probe, isolated ACP session, skills mount, and local usage scan work via mock CLI", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gemini-cli-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const coreUrl = import.meta.resolve("@vortex-of-ai/ai-tide-core");
  const acpHelperUrl = new URL("../../test/acp.mjs", import.meta.url).href;
  const argvFile = join(root, "argv.json");
  const fakeBin = join(root, "fake-gemini.mjs");
  await writeFile(
    fakeBin,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { serveAcp } from ${JSON.stringify(acpHelperUrl)};
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify({ args, geminiHome: process.env.GEMINI_CLI_HOME }));
const { on, prompt } = await serveAcp(${JSON.stringify(coreUrl)}, {
  version: "0.72.1",
  help: "Usage: gemini [options]\\n  --acp  Start in ACP mode\\n  --model <model>\\n",
});
on("new", () => ({ sessionId: "gem-sess-1" }));
prompt(() => "gemini mock reply");
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const adapter = createGeminiCliAdapter();
  const probed = await adapter.probe(fakeBin);
  assert.equal(probed.available, true);
  assert.equal(probed.version, "0.72.1");

  const isolatedHome = join(root, "profile-a");
  const skillDir = join(root, "skill-review");
  await mkdir(skillDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "# Review\n");

  const loc = await adapter.resolveLocation({ installation: probed, identityProfileDir: isolatedHome });
  const session = await adapter.openSession({
    entryPath: fakeBin,
    cwd: root,
    action: "new",
    model: "gemini-2.5-pro",
    extraDirs: [root],
    skills: [{ name: "code-review", dirPath: skillDir }],
    environment: loc.environment,
  });
  const sessionDir = join(isolatedHome, ".gemini", "tmp", "project", "chats");
  await mkdir(sessionDir, { recursive: true });
  const sessionFile = join(sessionDir, "session-test.json");
  const first = JSON.stringify({ sessionId: "gem-sess-1", messages: ["日志"] });
  await writeFile(sessionFile, first);
  assert.equal(await session.fileSize?.(), Buffer.byteLength(first));
  const second = JSON.stringify({ sessionId: "gem-sess-1", messages: ["日志", "growth"] });
  await writeFile(sessionFile, second);
  assert.equal(await session.fileSize?.(), Buffer.byteLength(second));
  const turn = await session.send("hello gemini");
  assert.equal(turn.complete, true);
  assert.equal(turn.text, "gemini mock reply");
  await session.close();
  assert.equal(await session.fileSize?.(), null);
  await rm(sessionFile);

  const recorded = JSON.parse(await readFile(argvFile, "utf8"));
  assert.equal(recorded.geminiHome, isolatedHome);
  assert.ok(recorded.args.includes("--acp"));
  assert.ok(recorded.args.includes("--model"));
  assert.ok(recorded.args.includes("gemini-2.5-pro"));
  assert.ok(recorded.args.includes("--include-directories"));

  // Local usage scan from .gemini/tmp/<proj>/chats/session-*.json
  const prevHome = process.env.GEMINI_CLI_HOME;
  process.env.GEMINI_CLI_HOME = isolatedHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.GEMINI_CLI_HOME;
    else process.env.GEMINI_CLI_HOME = prevHome;
  });
  const chatsDir = join(isolatedHome, ".gemini", "tmp", "proj-1", "chats");
  await mkdir(chatsDir, { recursive: true });
  await writeFile(
    join(chatsDir, "session-2026.json"),
    JSON.stringify({
      sessionId: "gem-u1",
      messages: [
        { id: "m1", type: "user", timestamp: "2026-12-08T00:00:00Z" },
        {
          id: "m2",
          type: "gemini",
          model: "gemini-2.5-pro",
          timestamp: "2026-12-08T00:00:05Z",
          tokens: { input: 1200, output: 300, cached: 400, thoughts: 50 },
        },
      ],
    }),
  );
  const usage = await adapter.readUsage();
  assert.equal(usage.scannedFiles.length, 1);
  assert.equal(usage.scannedFiles[0]?.records[0]?.inputTokens, 1200);
  assert.equal(usage.scannedFiles[0]?.records[0]?.outputTokens, 300);
  assert.equal(usage.scannedFiles[0]?.records[0]?.cacheReadTokens, 400);
  assert.equal(usage.scannedFiles[0]?.records[0]?.reasoningTokens, 50);
});
