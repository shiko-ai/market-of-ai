import * as assert from "node:assert/strict";
import { test } from "node:test";
import { buildOpenCodeConfigContent } from "./launch.js";
import { prepareOpenCodeV2 } from "./v2/launch.js";

const mcp = [{ name: "shiko-group-chat", transport: "stdio" as const, command: process.execPath, args: ["/tmp/host.mjs"] }];

test("OpenCode v1 tool-free sessions disable every tool and do not mount MCP", () => {
  const content = buildOpenCodeConfigContent({ entryPath: process.execPath, cwd: process.cwd(), action: "new",
    omitTools: true, mcpServers: mcp }, {});
  assert.deepEqual(content?.tools, { "*": false });
  assert.equal(content?.mcp, undefined);
});

test("OpenCode v2 tool-free sessions disable every tool before MCP mounting", async () => {
  const plan = await prepareOpenCodeV2({ entryPath: process.execPath, cwd: process.cwd(), action: "new",
    omitTools: true, mcpServers: mcp });
  const content = JSON.parse(plan.env.OPENCODE_CONFIG_CONTENT ?? "{}");
  assert.deepEqual(content.tools, { "*": false });
  assert.equal(content.mcp, undefined);
});
