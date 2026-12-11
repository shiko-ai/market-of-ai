import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createCopilotCliAdapter,
  isSupportedCopilotHelp,
  isSupportedCopilotVersion,
  parseCopilotVersion,
} from "./index.js";

test("copilot-cli version and help detection work accurately", () => {
  assert.equal(parseCopilotVersion("GitHub Copilot CLI 1.0.122\n"), "1.0.122");
  assert.equal(parseCopilotVersion("0.0.369"), "0.0.369");
  assert.equal(parseCopilotVersion("claude 1.2.3"), null);
  assert.equal(isSupportedCopilotVersion("1.0.122"), true);
  assert.equal(isSupportedCopilotVersion("0.0.350"), true);
  assert.equal(isSupportedCopilotVersion("0.0.300"), false);
  assert.equal(isSupportedCopilotHelp("Usage: copilot [options]\n  --acp  Start ACP server\n"), true);
  assert.equal(isSupportedCopilotHelp("Usage: gh [options]\n"), false);
});

test("copilot-cli BYOK gateway loopback rejects double /v1 across all three protocols", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "copilot-gw-test-"));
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
  const fakeBin = join(root, "fake-copilot.mjs");
  await writeFile(
    fakeBin,
    `#!${process.execPath}
import { serveAcp } from ${JSON.stringify(acpHelperUrl)};
const { on, prompt } = await serveAcp(${JSON.stringify(coreUrl)}, {
  version: "GitHub Copilot CLI 1.0.122",
  help: "Usage: copilot [options]\\n  --acp\\n",
});
on("new", () => ({ sessionId: "cop-sess-1" }));
prompt(async () => {
  const type = process.env.COPILOT_PROVIDER_TYPE;
  const wire = process.env.COPILOT_PROVIDER_WIRE_API;
  const base = process.env.COPILOT_PROVIDER_BASE_URL;
  const suffix = type === "anthropic" ? "/v1/messages" : wire === "responses" ? "/responses" : "/chat/completions";
  const res = await fetch(base + suffix, { method: "POST", headers: { authorization: "Bearer " + process.env.COPILOT_PROVIDER_API_KEY } });
  return type + ":" + res.status + ":" + base;
});
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const adapter = createCopilotCliAdapter();
  const probed = await adapter.probe(fakeBin);
  assert.equal(probed.available, true);

  for (const [protocol, expectedPath] of [
    ["openai-chat", "/v1/chat/completions"],
    ["openai-responses", "/v1/responses"],
    ["anthropic-messages", "/v1/messages"],
  ] as const) {
    const loc = await adapter.resolveLocation({ installation: probed, identityProfileDir: join(root, `p-${protocol}`) });
    const session = await adapter.openSession({
      entryPath: fakeBin,
      cwd: root,
      action: "new",
      model: "test-model",
      environment: loc.environment,
      modelEndpoint: {
        protocol,
        baseUrl: `http://127.0.0.1:${port}/v1/`,
        apiKey: "sk-shiko-test",
        defaultModelId: "test-model",
      },
    });
    assert.equal(await session.fileSize?.(), null);
    const sessionDir = join(loc.environment!.configDir!, "session-state", "cop-sess-1");
    await mkdir(sessionDir, { recursive: true });
    const file = join(sessionDir, "events.jsonl");
    await writeFile(file, "日志");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志"));
    await writeFile(file, "日志 plus");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志 plus"));
    const turn = await session.send("ping");
    assert.equal(turn.complete, true);
    assert.ok(turn.text?.includes(":200:"));
    await session.close();
    assert.equal(await session.fileSize?.(), null);
    assert.equal(seenPaths.at(-1), expectedPath);
    assert.ok(!seenPaths.at(-1)?.includes("/v1/v1"), `double /v1 detected: ${seenPaths.at(-1)}`);
  }
});
