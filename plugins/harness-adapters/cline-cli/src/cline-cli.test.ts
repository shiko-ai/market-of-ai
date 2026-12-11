import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createClineCliAdapter, isSupportedClineHelp, isSupportedClineVersion, parseClineVersion } from "./index.js";

test("cline-cli version, help, and dual-protocol gateway loopback reject double /v1", async (t) => {
  assert.equal(parseClineVersion("3.0.76"), "3.0.76");
  assert.equal(parseClineVersion("claude 3.0.76"), null);
  assert.equal(isSupportedClineVersion("3.0.76"), true);
  assert.equal(isSupportedClineHelp("Usage: cline [options]\n  --acp  Start ACP mode\n"), true);

  const root = await mkdtemp(join(tmpdir(), "cline-gw-test-"));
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

  const coreUrl = import.meta.resolve("@vortex-of-ai/ai-tide-core");
  const acpHelperUrl = new URL("../../test/acp.mjs", import.meta.url).href;
  const fakeBin = join(root, "fake-cline.mjs");
  await writeFile(
    fakeBin,
    `#!${process.execPath}
import { serveAcp } from ${JSON.stringify(acpHelperUrl)};
const { on, prompt } = await serveAcp(${JSON.stringify(coreUrl)}, {
  version: "3.0.76",
  help: "Usage: cline [options]\\n  --acp\\n",
});
on("new", () => ({ sessionId: "cline-sess-1" }));
prompt(async () => {
  const url = process.env.ANTHROPIC_BASE_URL
    ? process.env.ANTHROPIC_BASE_URL + "/v1/messages"
    : process.env.OPENAI_BASE_URL + "/chat/completions";
  const res = await fetch(url, { method: "POST" });
  return "cline:" + res.status;
});
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const adapter = createClineCliAdapter();
  const probed = await adapter.probe(fakeBin);
  assert.equal(probed.available, true);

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
      environment: loc.environment,
      modelEndpoint: {
        protocol,
        baseUrl: `http://127.0.0.1:${port}/v1/`,
        apiKey: "sk-cline-test",
        defaultModelId: "claude-sonnet-4",
      },
    });
    assert.equal(await session.fileSize?.(), null);
    const dir = join(loc.environment!.configDir!, "data", "sessions", "cline-sess-1");
    await mkdir(dir, { recursive: true });
    const file = join(dir, "cline-sess-1.messages.json");
    await writeFile(file, "日志");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志"));
    await writeFile(file, "日志 plus");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志 plus"));
    const turn = await session.send("ping");
    await session.close();
    assert.equal(await session.fileSize?.(), null);
    assert.equal(turn.complete, true);
    assert.equal(turn.text, "cline:200");
    await session.close();
    assert.equal(seenPaths.at(-1), expectedPath);
    assert.ok(!seenPaths.at(-1)?.includes("/v1/v1"));
  }
});
