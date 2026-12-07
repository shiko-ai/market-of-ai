import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeResource } from "../../../vortex-of-ai/packages/ai-scroll-spec/dist/index.js";
import { applyHomeRepair, planHomeRepair } from "./repair-home.mjs";

test("local repair preserves an unbound DeepSeek Flash until a compatible gateway is selected", async t => {
  const root = await mkdtemp(join(tmpdir(), "agora-m1-repair-"));
  const home = join(root, "home");
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const id of ["claude-code-cli", "codex-cli", "antigravity-desktop"]) {
    await writeResource(home, "harness", id, { id, targetId: id, entryPath: process.execPath });
  }
  const id = "deepseek-flash";
  await writeResource(home, "identity", id, {
    harness: "claude-code-cli", model: "deepseek-v4.1-flash", systemPrompt: "Existing prompt",
  });
  const file = join(home, "identities", id + ".json");
  const before = await readFile(file, "utf8");
  const plan = await planHomeRepair(home);
  assert.equal(plan.identityPlan.find(row => row.id === id).action, "keep");
  await applyHomeRepair(home, plan, root);
  assert.equal(await readFile(file, "utf8"), before);

  const gateway = "authorized-messages";
  await assert.rejects(planHomeRepair(home, { deepseekGateway: gateway }), /gateway not found/);
  await writeResource(home, "gateway", gateway, {
    protocol: "openai-chat", upstreamUrl: "http://127.0.0.1:4317", authMode: "none",
  });
  await assert.rejects(planHomeRepair(home, { deepseekGateway: gateway }), /anthropic-messages/);
  await writeResource(home, "gateway", gateway, { protocol: "anthropic-messages" });
  const binding = await planHomeRepair(home, { deepseekGateway: gateway });
  assert.deepEqual(binding.changes.map(({ next }) => next), [{ ...JSON.parse(before), gateway }]);

  // Customized group template that removed flash must NOT get patrol re-enabled.
  const customDir = join(home, "templates", "groups");
  await mkdir(customDir, { recursive: true });
  await writeFile(join(customDir, "multi-line-fe-be-delivery-team.json"), JSON.stringify({
    specVersion: "1",
    updatedAt: "2026-11-30T00:00:00.000Z",
    name: "双人定制组",
    leadMemberId: "lead",
    rules: "custom",
    members: [
      { id: "lead", name: "Lead", role: "Lead", identity: "neon" },
      { id: "worker", name: "Worker", role: "Worker", identity: "sol" },
    ],
  }), { mode: 0o600 });
  const customPlan = await planHomeRepair(home);
  const customGroup = customPlan.groupPlan.find(row => row.id === "multi-line-fe-be-delivery-team");
  assert.equal(customGroup.action, "keep");
  assert.equal(customGroup.patrol, undefined);
});
