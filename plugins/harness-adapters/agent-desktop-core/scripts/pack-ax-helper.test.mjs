import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

test("the standard plugin package installs an executable, signed universal accessibility helper", { skip: process.platform !== "darwin" }, async t => {
  const workspace = process.cwd();
  const require = createRequire(join(workspace, "package.json"));
  const { x } = require("tar");
  const root = await mkdtemp(join(workspace, ".ax-release-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signingKey = join(root, "fixture.pem");
  const { privateKey } = generateKeyPairSync("ed25519");
  await writeFile(signingKey, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const result = await run(process.execPath, [
    join(workspace, "node_modules/@vortex-of-ai/ai-tide-core/scripts/pack-release.mjs"),
    "--out", join(root, "release"), "--key", signingKey,
  ], { cwd: workspace });
  const release = result.stdout.trim();
  const install = join(root, "installed");
  await mkdir(install);
  await x({ cwd: install, file: release, noChmod: true, strict: true });
  const binary = join(install, "dist", "shiko-ax-helper");
  assert.equal((await stat(binary)).mode & 0o777, 0o755);
  await run("/usr/bin/codesign", ["--verify", "--strict", binary]);
  const { stdout } = await run("xcrun", ["lipo", "-archs", binary]);
  const archs = stdout.trim().split(/\s+/);
  assert.ok(archs.includes("arm64") && archs.includes("x86_64"), `Unexpected architectures: ${stdout.trim()}`);
  const entry = join(install, "dist", "index.js");
  assert.equal((await stat(entry)).mode & 0o777, 0o644);
  const loaded = await import(pathToFileURL(entry).href);
  const createTrae = loaded.createTraeworkAdapter ?? loaded.createTraeworkCnAdapter;
  const createWorkbuddy = loaded.createWorkbuddyAdapter ?? loaded.createWorkbuddyAiAdapter;
  const genericFactory = Object.entries(loaded).find(
    ([name, value]) => /^create[A-Z].*Adapter$/.test(name) && typeof value === "function",
  )?.[1];
  const createAdapter = createTrae ?? createWorkbuddy ?? genericFactory;
  assert.equal(typeof createAdapter, "function");
  // The installed code locates its own binary. Treat the target as absent to avoid touching live apps.
  const execution = join(root, "verify-installed.mjs");
  await writeFile(execution, [
    'import * as plugin from ' + JSON.stringify(pathToFileURL(entry).href) + ';',
    'const generic = Object.entries(plugin).find(([k, v]) => /^create[A-Z].*Adapter$/.test(k) && typeof v === "function")?.[1];',
    'const factory = plugin.createTraeworkAdapter ?? plugin.createTraeworkCnAdapter ?? plugin.createWorkbuddyAdapter ?? plugin.createWorkbuddyAiAdapter ?? generic;',
    'const isTrae = Boolean(plugin.createTraeworkAdapter || plugin.createTraeworkCnAdapter);',
    'const adapter = isTrae ? factory(undefined, { findProcess: async () => 0 }) : factory();',
    'if (typeof adapter.configureGateway === "function") {',
    '  const result = await adapter.configureGateway({ phase: "probe", probeToken: "shiko-loopback-probe-" + "a".repeat(24), baseUrl: "http://127.0.0.1:18321/v1", modelId: "fixture" });',
    '  console.log(JSON.stringify(result));',
    '} else {',
    '  console.log(JSON.stringify({ stage: "desktop-only", kind: adapter.kind, targetId: adapter.targetId, dispatchOnly: adapter.capabilities?.dispatchOnly === true }));',
    '}',
  ].join("\n"));
  const probe = await run(process.execPath, [execution], { env: { ...process.env, HOME: root } });
  const parsed = JSON.parse(probe.stdout);
  if (createTrae || createWorkbuddy) {
    const expectedStage = createTrae ? "window" : "probe";
    assert.equal(parsed.stage, expectedStage);
  } else {
    assert.equal(parsed.stage, "desktop-only");
    assert.equal(parsed.kind, "desktop");
    assert.equal(parsed.dispatchOnly, true);
  }
});
