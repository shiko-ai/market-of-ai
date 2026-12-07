import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export async function temporary(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "shiko-codex-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

export async function appServer(root: string, handler: string) {
  const entryPath = join(root, "codex.cjs");
  await writeFile(entryPath, `#!${process.execPath}
const fs = require("node:fs");
const { createInterface } = require("node:readline");
const replied = new Set();
const send = (message) => {
  if (message.id !== undefined) replied.add(message.id);
  console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
};
const reply = (request, result = {}) => send({ id: request.id, result });
const notify = (method, params) => send({ method, params });
const read = (handler) => createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") return reply(request);
  handler(request);
  if (request.method === "config/read" && request.id !== undefined && !replied.has(request.id)) {
    reply(request, { config: {} });
  }
});
${handler}
`, { mode: 0o755 });
  return entryPath;
}
