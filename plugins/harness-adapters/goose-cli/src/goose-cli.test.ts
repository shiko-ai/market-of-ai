import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createGooseCliAdapter,
  isSupportedGooseVersion,
  parseGooseVersion,
  parseGooseYamlExtensions,
} from "./index.js";

test("goose-cli parses version and YAML MCP extensions cleanly", () => {
  assert.equal(parseGooseVersion("goose 1.9.0"), "1.9.0");
  assert.equal(parseGooseVersion("claude 1.9.0"), null);
  assert.equal(isSupportedGooseVersion("1.9.0"), true);
  assert.equal(isSupportedGooseVersion("0.9.0"), false);

  const yaml = [
    "GOOSE_PROVIDER: openai",
    "extensions:",
    "  developer:",
    "    type: builtin",
    "    enabled: true",
    "  github:",
    "    type: stdio",
    "    cmd: npx",
    "    enabled: true",
    "  disabled-ext:",
    "    type: stdio",
    "    enabled: false",
  ].join("\n");
  const parsed = parseGooseYamlExtensions(yaml, "/tmp/config.yaml");
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.name, "github");
});

test("goose-cli dual-protocol gateway loopback rejects double /v1 on OpenAI and Anthropic", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "goose-gw-test-"));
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
  const fakeBin = join(root, "fake-goose.mjs");
  await writeFile(
    fakeBin,
    `#!${process.execPath}
import { serveAcp } from ${JSON.stringify(acpHelperUrl)};
const { on, prompt } = await serveAcp(${JSON.stringify(coreUrl)}, {
  version: "goose 1.9.0",
  help: "Usage: goose acp [OPTIONS]\\n  --with-builtin <NAME>\\n",
});
on("new", () => ({ sessionId: "goose-sess-1" }));
prompt(async () => {
  const provider = process.env.GOOSE_PROVIDER;
  const url = provider === "anthropic"
    ? process.env.ANTHROPIC_HOST + "/v1/messages"
    : process.env.OPENAI_BASE_URL + "/chat/completions";
  const res = await fetch(url, { method: "POST" });
  return provider + ":" + res.status;
});
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const adapter = createGooseCliAdapter();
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
      model: "gpt-4o",
      environment: loc.environment,
      modelEndpoint: {
        protocol,
        baseUrl: `http://127.0.0.1:${port}/v1/`,
        apiKey: "sk-goose-test",
        defaultModelId: "gpt-4o",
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
