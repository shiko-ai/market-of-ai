import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOpenHandsCliAdapter, isSupportedOpenHandsVersion, parseOpenHandsVersion } from "./index.js";

test("openhands-cli version and dual-protocol gateway loopback reject double /v1", async (t) => {
  assert.equal(parseOpenHandsVersion("OpenHands CLI 0.52.0"), "0.52.0");
  assert.equal(parseOpenHandsVersion("claude 0.52.0"), null);
  assert.equal(isSupportedOpenHandsVersion("0.52.0"), true);

  const root = await mkdtemp(join(tmpdir(), "openhands-gw-test-"));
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
  const fakeBin = join(root, "fake-openhands.mjs");
  await writeFile(
    fakeBin,
    `#!${process.execPath}
import { serveAcp } from ${JSON.stringify(acpHelperUrl)};
const { on, prompt } = await serveAcp(${JSON.stringify(coreUrl)}, {
  version: "OpenHands CLI 0.52.0",
  help: "Usage: openhands acp [options]\\nRun OpenHands Agent-Client Protocol server\\n",
});
on("new", () => ({ sessionId: "oh-sess-1" }));
prompt(async () => {
  const model = process.env.LLM_MODEL || "";
  const base = process.env.LLM_BASE_URL || "";
  const suffix = model.startsWith("anthropic/") ? "/v1/messages" : "/chat/completions";
  const res = await fetch(base + suffix, { method: "POST" });
  return model + ":" + res.status;
});
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const adapter = createOpenHandsCliAdapter();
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
        apiKey: "sk-oh-test",
        defaultModelId: "claude-sonnet-4",
      },
    });
    assert.equal(await session.fileSize?.(), 0);
    const turn = await session.send("ping");
    assert.ok((await session.fileSize?.())! > 0);
    await session.close();
    assert.equal(await session.fileSize?.(), null);
    assert.equal(turn.complete, true);
    assert.ok(turn.text?.includes(":200"));
    await session.close();
    assert.equal(seenPaths.at(-1), expectedPath);
    assert.ok(!seenPaths.at(-1)?.includes("/v1/v1"));
  }
});
