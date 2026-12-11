import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createVibeCliAdapter, isSupportedVibeVersion, parseVibeTomlMcps, parseVibeVersion } from "./index.js";

test("vibe-cli parses version and TOML [[mcp_servers]] cleanly", () => {
  assert.equal(parseVibeVersion("vibe 1.3.0"), "1.3.0");
  assert.equal(parseVibeVersion("claude 1.3.0"), null);
  assert.equal(isSupportedVibeVersion("1.3.0"), true);

  const toml = [
    'active_model = "devstral-2"',
    "[[mcp_servers]]",
    'name = "fetch_server"',
    'transport = "stdio"',
    'command = "uvx"',
    "[[mcp_servers]]",
    'name = "shiko-group-chat"',
    'transport = "stdio"',
  ].join("\n");
  const mcps = parseVibeTomlMcps(toml, "/tmp/config.toml");
  assert.equal(mcps.length, 1);
  assert.equal(mcps[0]?.name, "fetch_server");
});

test("vibe-cli dual-protocol config.toml loopback rejects double /v1 and plaintext disk keys", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vibe-gw-test-"));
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
  const fakeBin = join(root, "vibe-acp");
  await writeFile(
    fakeBin,
    `#!${process.execPath}
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serveAcp } from ${JSON.stringify(acpHelperUrl)};
const { on, prompt } = await serveAcp(${JSON.stringify(coreUrl)}, {
  version: "vibe-acp 1.3.0",
  help: "Run Mistral Vibe in ACP mode\\n",
});
on("new", () => ({ sessionId: "vibe-sess-1" }));
prompt(async () => {
  const raw = readFileSync(join(process.env.VIBE_HOME, "config.toml"), "utf8");
  if (raw.includes("sk-vibe-secret")) throw new Error("plaintext key leaked to config.toml");
  const base = /api_base = "([^"]+)"/.exec(raw)?.[1];
  const style = /api_style = "([^"]+)"/.exec(raw)?.[1];
  const suffix = style === "anthropic" ? "/v1/messages" : "/chat/completions";
  const res = await fetch(base + suffix, { method: "POST" });
  return style + ":" + res.status;
});
`,
    { mode: 0o755 },
  );
  await chmod(fakeBin, 0o755);

  const adapter = createVibeCliAdapter();
  const probed = await adapter.probe(fakeBin);
  assert.equal(probed.available, true);

  for (const [protocol, expectedPath] of [
    ["openai-chat", "/v1/chat/completions"],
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
      model: "devstral-2",
      environment: loc.environment,
      modelEndpoint: {
        protocol,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "sk-vibe-secret",
        defaultModelId: "devstral-2",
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
