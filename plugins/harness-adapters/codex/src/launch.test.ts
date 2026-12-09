import { strict as assert } from "node:assert";
import { lstat, mkdir, readFile, readlink, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { CodexAdapter } from "./index.js";
import { mountAssessmentSkills } from "./launch.js";
import { appServer, temporary } from "./test/fixture.js";

test("Codex makes the sealed assessment skill readable without installing it to the login profile", async t => {
  const workspace = await realpath(await temporary(t));
  const directory = join(workspace, "sealed"), configDir = join(workspace, "profile");
  const skill = { name: "fixture", dirPath: directory, entryFile: join(directory, "SKILL.md") };
  await mkdir(directory);
  await writeFile(skill.entryFile, "sealed original\n");
  const options = { action: "new" as const, entryPath: join(workspace, "codex"), cwd: workspace,
    environment: { configDir }, assessmentWorkspace: true as const, skills: [skill] };
  const launch = await new CodexAdapter().prepareLaunch(options);
  assert.ok(launch.args.some(arg => arg.includes(JSON.stringify(directory) + '="read"')));
  await assert.rejects(lstat(join(configDir, "skills")), { code: "ENOENT" });
  const [link] = await mountAssessmentSkills(workspace, [skill]);
  assert.equal(await readlink(link), directory);
  assert.deepEqual(await mountAssessmentSkills(workspace, [{ ...skill, dirPath: configDir }]), []);
  assert.equal(await readlink(link), directory);
});

test("Codex sets thread permissions at start and resume while respecting the outer write boundary", async t => {
  const cwd = await temporary(t), launcher = join(cwd, "launcher"), observed = join(cwd, "permission.json");
  await writeFile(launcher, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  const entryPath = await appServer(cwd, `
read((msg) => {
  const args = process.argv.slice(2);
  if (msg.method === "config/read") return reply(msg, { config: args.includes('default_permissions="shiko-assessment"')
    ? { default_permissions: "shiko-assessment", features: { shell_tool: false, unified_exec: false } }
    : { sandbox_mode: "danger-full-access", approval_policy: "never" } });
  if (msg.method === "thread/read") return reply(msg, { thread: { id: msg.params.threadId, turns: [] } });
  if (msg.method === "thread/resume" && msg.params.threadId === "busy")
    return send({ id: msg.id, error: { code: -32600, message: "thread already has an active writer" } });
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ params: msg.params, args }));
    return reply(msg, { thread: { id: "thread", turns: [] } });
  }
  if (msg.method === "turn/start") {
    reply(msg, { turn: { id: "turn", status: "inProgress" } });
    notify("turn/completed", { threadId: "thread", turnId: "turn", turn: { id: "turn", status: "completed" } });
  }
});
`);
  const adapter = new CodexAdapter(), base = { entryPath, cwd };
  const outer = { SHIKO_SANDBOX_EXEC: launcher, SHIKO_SANDBOX_WRITE_BOUNDARY: "1" };
  for (const [permissionMode, action, env, restriction, sandbox, approval] of [
    ["read-only", "new", undefined, {}, "read-only", "never"],
    ["edits", "new", undefined, {}, "workspace-write", "on-request"],
    ["edits", "resume", undefined, {}, "workspace-write", "on-request"],
    ["full-access", "new", undefined, {}, "danger-full-access", "never"],
    ["edits", "resume", outer, {}, "danger-full-access", "on-request"],
    ["read-only", "resume", outer, {}, "danger-full-access", "never"],
    ["full-access", "new", outer, { assessmentWorkspace: true }, undefined, "never"],
    ["full-access", "new", outer, { omitTools: true }, undefined, "never"],
  ] as const) {
    const session = await adapter.openSession({ ...base, action, permissionMode, nativeSessionId: "thread",
      environment: { configDir: cwd, env }, ...restriction });
    try {
      if (action === "resume") await session.send("observe permissions");
      const { params, args } = JSON.parse(await readFile(observed, "utf8"));
      assert.deepEqual([params.sandbox, params.approvalPolicy], [sandbox, approval]);
      assert.equal(args.includes('sandbox_mode="danger-full-access"'), Boolean(env) && !Object.keys(restriction).length);
    } finally { await session.close(); }
  }
  for (const permissionMode of ["read-only", "edits", "full-access"] as const) {
    const session = await adapter.openSession({ ...base, action: "resume", nativeSessionId: "busy", permissionMode, environment: { configDir: cwd } });
    try { await assert.rejects(session.send("must stay local"), /cannot use the Codex Desktop queue/); }
    finally { await session.close(); }
  }
});
