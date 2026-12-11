import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDroidCliAdapter, isSupportedDroidVersion, parseDroidVersion } from "./index.js";

test("droid-cli version check and three-protocol BYOK customModels loopback reject double /v1 and plaintext disk keys", async (t) => {
  assert.equal(parseDroidVersion("droid 0.14.2"), "0.14.2");
  assert.equal(parseDroidVersion("claude 1.2.3"), null);
  assert.equal(isSupportedDroidVersion("0.14.2"), true);

  const root = await mkdtemp(join(tmpdir(), "droid-gw-test-"));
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
  const fakeBin = join(root, "fake-droid.mjs");
  await writeFile(
    fakeBin,
    `#!${process.execPath}
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serveAcp } from ${JSON.stringify(acpHelperUrl)};
const { on, prompt } = await serveAcp(${JSON.stringify(coreUrl)}, {
  version: "droid 0.14.2",
  help: "Usage: droid exec [options]\\n  --output-format <text|json|stream-json|acp>\\n",
});
on("new", () => ({ sessionId: "droid-sess-1" }));
prompt(async () => {
  const raw = readFileSync(join(process.env.HOME, ".factory", "settings.json"), "utf8");
  if (raw.includes("sk-secret-droid")) throw new Error("plaintext key leaked to settings.json");
  const cfg = JSON.parse(raw);
  const entry = cfg.customModels[0];
  const suffix = entry.provider === "anthropic" ? "/v1/messages" : entry.provider === "openai" ? "/responses" : "/chat/completions";
  const res = await fetch(entry.baseUrl + suffix, { method: "POST" });
  return entry.provider + ":" + res.status;
});
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const adapter = createDroidCliAdapter();
  const probed = await adapter.probe(fakeBin);
  assert.equal(probed.available, true);

  for (const [protocol, expectedPath] of [
    ["openai-chat", "/v1/chat/completions"],
    ["openai-responses", "/v1/responses"],
    ["anthropic-messages", "/v1/messages"],
  ] as const) {
    const loc = await adapter.resolveLocation({
      installation: probed,
      identityProfileDir: join(root, `p-${protocol}`),
      isolatedConfig: true,
    });
    const session = await adapter.openSession({
      entryPath: fakeBin,
      cwd: root,
      action: "new",
      model: "claude-sonnet-4",
      environment: loc.environment,
      modelEndpoint: {
        protocol,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "sk-secret-droid",
        defaultModelId: "claude-sonnet-4",
      },
    });
    assert.equal(await session.fileSize?.(), null);
    const sessionDir = join(loc.environment!.homeDir!, ".factory", "sessions", "project");
    await mkdir(sessionDir, { recursive: true });
    const file = join(sessionDir, "droid-sess-1.jsonl");
    await writeFile(file, "日志");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志"));
    await writeFile(file, "日志 plus");
    assert.equal(await session.fileSize?.(), Buffer.byteLength("日志 plus"));
    const turn = await session.send("ping");
    assert.equal(turn.complete, true);
    assert.ok(turn.text?.includes(":200"));
    await session.close();
    assert.equal(await session.fileSize?.(), null);
    assert.equal(seenPaths.at(-1), expectedPath);
    assert.ok(!seenPaths.at(-1)?.includes("/v1/v1"));
  }
});
